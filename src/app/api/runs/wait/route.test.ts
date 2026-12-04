import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * The wait an operator session is woken by.
 *
 * Every way it can be wrong is silence. A wait that misses its run's ending
 * never returns, and the session it was meant to wake looks exactly like one
 * whose run is still going. One that returns on a pause wakes a session that has
 * nothing to do. A capability that opens a second wait is a credential left
 * working in a transcript. A listener left on the bus by a dropped connection
 * is invisible, because the bus has `setMaxListeners(0)`.
 *
 * The environment has to be configured before the modules load: `config.ts`
 * reads DATA_DIR once at import.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-wait-")));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(tmp, "data");

// `require`, not `import`: imports are hoisted above the environment setup.
const { db } = require("../../../../lib/db") as typeof import("../../../../lib/db");
const { emitRunEvent, TERMINAL_STATUSES } =
  require("../../../../lib/orchestrator") as typeof import("../../../../lib/orchestrator");
const { bus } = require("../../../../lib/runEvents") as typeof import("../../../../lib/runEvents");
const { RUN_WAIT_HEADER, RUN_WAIT_REDEEM_MS, endsTheWait, mintRunWait } =
  require("../../../../lib/runWait") as typeof import("../../../../lib/runWait");
const { GET } = require("./route") as typeof import("./route");
const { POST: watch } = require("../watch/route") as typeof import("../watch/route");

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let seq = 0;

function newRun(status: string): string {
  const id = `run-${++seq}`;
  db()
    .prepare(
      "INSERT INTO runs (id, folder, prompt, status, budget, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, ws, "task", status, "{}", Date.now());
  return id;
}

/** A status change the way the run loop makes one: the row first, then the event. */
function setStatus(runId: string, status: string) {
  db().prepare("UPDATE runs SET status = ? WHERE id = ?").run(status, runId);
  emitRunEvent({ runId, ts: Date.now(), kind: "status", payload: { status } });
}

function open(capability: string | null, signal?: AbortSignal) {
  const headers: Record<string, string> = {};
  if (capability !== null) headers[RUN_WAIT_HEADER] = capability;
  return GET(new Request("http://localhost/api/runs/wait", { headers, signal }));
}

const NOTHING_YET = Symbol("nothing yet");

/** The read, or NOTHING_YET if it has not resolved within a beat. */
function within<T>(read: Promise<T>, ms = 50): Promise<T | typeof NOTHING_YET> {
  return Promise.race([read, new Promise<typeof NOTHING_YET>((r) => setTimeout(() => r(NOTHING_YET), ms))]);
}

async function bodyOf(res: Response) {
  assert.equal(res.status, 200);
  return JSON.parse(await res.text());
}

describe("GET /api/runs/wait", () => {
  it("answers at once when a run has already stopped, naming which are still working", async () => {
    const working = newRun("running");
    const done = newRun("completed");
    const { capability } = mintRunWait([working, done], Date.now());
    assert.deepEqual(await bodyOf(await open(capability)), {
      finished: [{ runId: done, status: "completed" }],
      stillWorking: [{ runId: working, status: "running" }],
    });
  });

  it("holds while the run works and through a pause, and answers when it stops", async () => {
    const runId = newRun("running");
    const { capability } = mintRunWait([runId], Date.now());
    const res = await open(capability);
    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const first = reader.read();

    assert.equal(await within(first), NOTHING_YET, "the wait answered while the run was running");
    setStatus(runId, "paused");
    assert.equal(await within(first), NOTHING_YET, "a pause ended the wait, and the sweeper resumes those");
    setStatus(runId, "needs-review");

    const chunk = await first;
    assert.equal(chunk.done, false);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(chunk.value)), {
      finished: [{ runId, status: "needs-review" }],
      stillWorking: [],
    });
    assert.equal((await reader.read()).done, true, "the wait did not end after answering");
    assert.equal(bus.listenerCount(runId), 0, "an answered wait left its listener on the bus");
  });

  it("ends on every terminal status and the stack park, and on nothing a run leaves by itself", () => {
    for (const status of [...TERMINAL_STATUSES, "waiting-for-stack" as const]) {
      assert.equal(endsTheWait(status), true, status);
    }
    for (const status of ["waiting", "queued", "running", "paused"] as const) {
      assert.equal(endsTheWait(status), false, status);
    }
  });

  it("opens one wait per capability, and none for an unknown or expired one", async () => {
    const runId = newRun("failed");
    const { capability } = mintRunWait([runId], Date.now());
    assert.equal((await open(capability)).status, 200);
    assert.equal((await open(capability)).status, 401, "a spent capability opened a second wait");
    assert.equal((await open("not-a-capability")).status, 401);
    assert.equal((await open(null)).status, 401);

    const stale = mintRunWait([runId], Date.now() - RUN_WAIT_REDEEM_MS - 1);
    assert.equal((await open(stale.capability)).status, 401, "a capability past its window opened a wait");
  });

  it("leaves no listener on the bus when the client goes away first", async () => {
    const runId = newRun("running");
    const { capability } = mintRunWait([runId], Date.now());
    const abort = new AbortController();
    const res = await open(capability, abort.signal);
    assert.equal(res.status, 200);
    assert.equal(bus.listenerCount(runId), 1);
    abort.abort();
    assert.equal(bus.listenerCount(runId), 0, "a dropped wait left its listener on the bus");
  });
});

describe("POST /api/runs/watch", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    watch(
      new Request("http://0.0.0.0:3000/api/runs/watch", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );

  it("answers with a command that dials the address the caller used, and whose capability opens the wait", async () => {
    const runId = newRun("completed");
    const res = await post({ runIds: [runId, runId] }, { host: "127.0.0.1:3999" });
    const body = await bodyOf(res);
    // The bind address in `req.url` is one a shell on the host cannot dial.
    assert.match(body.command, /'http:\/\/127\.0\.0\.1:3999\/api\/runs\/wait'$/);
    const capability = /'x-uf-run-wait: ([A-Za-z0-9_-]+)'/.exec(body.command)?.[1];
    assert.ok(capability, body.command);
    assert.deepEqual(body.finished, [{ runId, status: "completed" }], "the same id named twice was read twice");
    assert.deepEqual((await bodyOf(await open(capability))).finished, [{ runId, status: "completed" }]);
  });

  it("refuses a run that does not exist, by id, and a list that is not one", async () => {
    const res = await post({ runIds: ["no-such-run"] });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /no-such-run/);
    assert.equal((await post({ runIds: "run-1" })).status, 400);
    assert.equal((await post({ runIds: [] })).status, 400);
  });
});
