import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, describe, it } from "node:test";

/**
 * A run whose loop could not write how the run ended, driven through the real
 * run loop with a database fault injected where the loop meets the row.
 *
 * `startRun`'s `finally` is the one writer of a run's ending, and two stretches
 * were outside it: `hydrateRunState`, which claims the row `running` before the
 * `try` exists, and `closeRun`, whose own status write can throw. Either one
 * throwing left the row `running` with no loop behind it — its folder held
 * against every other run in that subtree and a concurrency slot taken until
 * the next boot — while `promoteQueued`'s empty catch swallowed the rejection.
 * From outside that is a run that looks busy, which is why nothing pure can say
 * it: the faults are SQLite triggers on the real database, and what is read is
 * the row.
 *
 * Its own file for `parksAndRefunds.test.ts`'s reasons — `config.ts` fixes
 * `DATA_DIR` at module load, and `spawn` is replaced for the life of the
 * process — and not a case in `shutdown.test.ts`, whose shutdown stays begun
 * for every case after its first, and a shutdown is the one time a loop-less
 * row is deliberately left for the boot.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-loopless-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// `cycleDeadline.test.ts`'s rule: an ambient one puts a real OAuth token within
// reach of anything here that reads plan usage.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
// A path that does not exist, so a spawn the stub below fails to catch is a
// failed test rather than a billed one.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "run against the real database",
);

const { activeRuns, createRun, getRun, stopRun, sweepPaused } =
  require("./orchestrator") as typeof import("./orchestrator");
const { db } = require("./db") as typeof import("./db");

/** The loops this process is running, which a shutdown waits on. */
function runLoops(): Map<string, unknown> {
  return (globalThis as unknown as { __ufRunLoops: Map<string, unknown> }).__ufRunLoops;
}

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;
let spawned = 0;

// A child that stays alive until it is signalled, so a case decides when its
// cycle ends: by stopping the run.
childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  if (command !== config.CLAUDE_BIN) return realSpawn(command, ...rest);
  spawned += 1;
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    // No pid, so `signalTree` skips `process.kill(-pid)`, which in a test runner
    // could signal a real process group.
    pid: undefined as number | undefined,
    kill(sig: string) {
      setImmediate(() => {
        stdout.end();
        child.emit("exit", null, sig);
        child.emit("close", null, sig);
      });
      return true;
    },
  });
  return child;
};

/** The structured lines written to stderr while `body` runs. */
async function opsLines(body: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    try {
      lines.push(JSON.parse(String(args[0])) as Record<string, unknown>);
    } catch {
      realError(...args);
    }
  };
  try {
    await body();
  } finally {
    console.error = realError;
  }
  return lines;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function start(folder: string) {
  fs.mkdirSync(path.join(tmp, "workspace", folder), { recursive: true });
  return createRun({
    folder,
    mountId: null,
    prompt: "do the thing",
    budget: { maxIterations: 1 },
    origin: "form",
  });
}

/** Make the database refuse one kind of write, as a full or failing disk would. */
function refuse(name: string, when: string) {
  db().exec(
    `CREATE TRIGGER ${name} BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'disk I/O error (injected)'); END;`,
  );
}

afterEach(() => {
  for (const name of ["refuse_running_event", "refuse_stopped", "refuse_failed"]) {
    db().exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
});

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("a run whose loop could not write its ending", () => {
  it("is ended failed when its first event fails after the claim, and frees its folder", async () => {
    refuse(
      "refuse_running_event",
      "INSERT ON run_events WHEN NEW.kind = 'status' AND json_extract(NEW.payload, '$.status') = 'running'",
    );
    spawned = 0;
    let id = "";
    const lines = await opsLines(async () => {
      id = start("admission").id;
      await waitFor(() => getRun(id)?.status !== "running", "the row to leave running");
    });

    const row = getRun(id)!;
    assert.equal(row.status, "failed", "the row was left running with no loop behind it");
    assert.equal(row.ending_code, "error");
    assert.match(row.stop_reason ?? "", /could not be started: disk I\/O error \(injected\)/);
    assert.equal(spawned, 0, "no work cycle was spawned");
    assert.ok(!runLoops().has(id));
    assert.ok(
      !activeRuns().some((r) => r.id === id),
      "the run still holds its folder and a concurrency slot",
    );
    assert.ok(
      lines.some((l) => l.event === "run.loop_failed" && l.runId === id && l.phase === "admission"),
      `nothing on stdout named the run: ${JSON.stringify(lines)}`,
    );
  });

  it("is ended failed when its own ending cannot be written, keeping the reason it had", async () => {
    const run = start("close");
    await waitFor(() => spawned > 0 && getRun(run.id)?.active_started_at !== null, "the cycle to start");
    refuse("refuse_stopped", "UPDATE OF status ON runs WHEN OLD.status = 'running' AND NEW.status = 'stopped'");

    const lines = await opsLines(async () => {
      assert.equal(stopRun(run.id), "signalled");
      await waitFor(() => !runLoops().has(run.id), "the loop to end");
      await waitFor(() => getRun(run.id)?.status !== "running", "the row to leave running");
    });

    const row = getRun(run.id)!;
    assert.equal(row.status, "failed", "the row was left running with no loop behind it");
    assert.equal(row.ending_code, "error");
    assert.match(row.stop_reason ?? "", /Stopped by operator/, "the ending it was writing is lost");
    assert.match(row.stop_reason ?? "", /could not be recorded \(disk I\/O error \(injected\)\)/);
    assert.equal(row.active_started_at, null, "a failed run still claims a cycle in flight");
    assert.ok(!activeRuns().some((r) => r.id === run.id));
    assert.ok(
      lines.some((l) => l.event === "run.loop_failed" && l.runId === run.id && l.phase === "close"),
      `nothing on stdout named the run: ${JSON.stringify(lines)}`,
    );
  });

  it("is closed out by the sweeper when even the fallback cannot be written", async () => {
    const run = start("sweep");
    await waitFor(() => spawned > 0 && getRun(run.id)?.active_started_at !== null, "the cycle to start");
    refuse("refuse_stopped", "UPDATE OF status ON runs WHEN OLD.status = 'running' AND NEW.status = 'stopped'");
    refuse("refuse_failed", "UPDATE OF status ON runs WHEN OLD.status = 'running' AND NEW.status = 'failed'");

    const lines = await opsLines(async () => {
      stopRun(run.id);
      await waitFor(() => !runLoops().has(run.id), "the loop to end");
    });
    assert.equal(getRun(run.id)!.status, "running", "the premise: neither write landed");
    assert.ok(
      lines.some((l) => l.event === "run.loop_failed_unrecorded" && l.runId === run.id),
      `the failed fallback was not said: ${JSON.stringify(lines)}`,
    );

    // The disk recovers; the next tick ends the row it could not end before.
    db().exec("DROP TRIGGER refuse_failed");
    assert.equal(
      (db().prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'paused'").get() as { n: number }).n,
      0,
      "the premise: the sweep has no parked run to start",
    );
    await sweepPaused();

    const row = getRun(run.id)!;
    assert.equal(row.status, "failed", "the sweep left a loop-less row running");
    assert.match(row.stop_reason ?? "", /loop had ended without recording how the run ended/);
  });
});
