import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { runLoopsEnded } from "../../../lib/runLoopsEnded";

/**
 * `POST /api/runs` refuses a Claude run while the container's Claude Code is
 * signed out (audit L65).
 *
 * Before, a signed-out install admitted the run and its first cycle ended on
 * `Not logged in`, the operator's prompt written for nothing; on a first
 * install that is the whole experience. Both wrong answers are quiet: a
 * refusal on a stale "signed out" stops every run on an install that signed in
 * from a terminal, and a spawn on every press puts a CLI start and a connection
 * in front of each one. So the cases pin when the door asks the CLI at all.
 *
 * Its own file, with a stub `claude` whose `auth status` answer the test sets,
 * for `route.test.ts`'s reason: `config.ts` reads `CLAUDE_BIN` at module load.
 * `maxConcurrentRuns: 0` keeps an admitted run queued, so the stub is never
 * spawned as a work cycle.
 */

let root: string;
let state: string;
let calls: string;
let post: (body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
let runCount: () => number;
let readAuthStatus: typeof import("../../../lib/claudeAuth").readAuthStatus;

/** How many times the stub was asked for a status since the last reset. */
function statusReads(): number {
  return fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-runs-signed-out-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "project"), { recursive: true });
  state = path.join(root, "signed-in");
  calls = path.join(root, "status-calls");
  const stub = path.join(root, "claude-stub.js");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("auth") && args.includes("status")) {
  fs.appendFileSync(${JSON.stringify(calls)}, "status\\n");
  const loggedIn = fs.readFileSync(${JSON.stringify(state)}, "utf8").trim() === "in";
  process.stdout.write(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" }));
  process.exit(loggedIn ? 0 : 1);
}
process.exit(1);
`,
    { mode: 0o755 },
  );
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  // Pinned so nothing here reads the operator's own credential.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = workspace;
  process.env.WORKSPACE_ROOTS = `Scratch=${workspace}`;
  process.env.CLAUDE_BIN = stub;
  // A provider switch exempts the door (`signedOutRunRefusal`), and an agent's
  // own shell may carry one.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("CLAUDE_CODE_USE_")) delete process.env[name];
  }

  const config = await import("../../../lib/config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  assert.equal(config.CLAUDE_BIN, stub);
  const { saveSettings } = await import("../../../lib/settings");
  saveSettings({ planUsageFromApi: false, maxConcurrentRuns: 0 });
  const { db } = await import("../../../lib/db");
  ({ readAuthStatus } = await import("../../../lib/claudeAuth"));
  const { POST } = await import("./route");
  post = async (body) => {
    const res = await POST(
      new Request("http://localhost/api/runs", { method: "POST", body: JSON.stringify(body) }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  runCount = () => (db().prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
});

beforeEach(() => fs.rmSync(calls, { force: true }));

after(async () => {
  await runLoopsEnded();
  delete process.env.WORKSPACE_ROOTS;
  fs.rmSync(root, { recursive: true, force: true });
});

const body = { folder: "project", mountId: "scratch", prompt: "do the thing", budget: {} };

describe("POST /api/runs — a signed-out Claude Code", () => {
  it("admits without asking the CLI while no status has been read", async () => {
    fs.writeFileSync(state, "out");
    const before = runCount();
    const res = await post(body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(runCount(), before + 1);
    assert.equal(statusReads(), 0, "the door spawned a status read with nothing held");
  });

  it("refuses once a read has said signed out, after asking again, and starts no run", async () => {
    fs.writeFileSync(state, "out");
    const held = await readAuthStatus();
    assert.ok(held.ok && !held.value.loggedIn);
    const before = runCount();
    const res = await post(body);
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /signed out/);
    assert.match(String(res.body.error), /Settings → Claude account/);
    assert.equal(runCount(), before, "a refused run was written");
    assert.equal(statusReads(), 2, "the held answer was not checked again before refusing");
  });

  it("admits when the fresh read says signed in, though the held one said out", async () => {
    fs.writeFileSync(state, "out");
    await readAuthStatus();
    fs.writeFileSync(state, "in");
    const before = runCount();
    const res = await post(body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(runCount(), before + 1);
  });

  it("asks nothing once a read has said signed in", async () => {
    fs.writeFileSync(state, "in");
    await readAuthStatus();
    fs.rmSync(calls, { force: true });
    const res = await post(body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(statusReads(), 0);
  });
});
