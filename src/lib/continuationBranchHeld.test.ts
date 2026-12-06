import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * A continuation refused at the door while its branch still stands checked out
 * in the checkout an active run holds.
 *
 * The fault is the other half of the 2026-12-06 RbbOverlays night (board task
 * `eba42c05`, alongside `4b562b60`'s walk fix): each predecessor was a fresh
 * run that finished on a slot, leaving its branch checked out there; a later
 * run was admitted to that slot while the predecessor was terminal and sat
 * queued for up to half an hour before `ensureWorktree` moved it off the
 * branch; and the predecessor's continuation was admitted into that window.
 * `inheritedSlot` declined because the slot was held, a fresh slot was
 * allocated, and `worktree add <fresh> <branch>` failed with git's "already
 * checked out" — deterministically, on every retry, an hour after the run was
 * queued. The admission now asks git's registry whether the branch still stands
 * there, and refuses by name when it does.
 *
 * The occupant is a row written straight to the database rather than a run:
 * the state under test is "an active row holds the predecessor's checkout",
 * and a real occupant would either be refused by the walk for the very slot
 * this file is about, or promote and run beside the assertion. `paused` is the
 * one active status nothing promotes or sweeps.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-cont-held-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

for (const key of Object.keys(process.env)) {
  if (/^GIT_/.test(key)) delete process.env[key];
}
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;

// A path that cannot be executed, so a run that got past the stub's spawn —
// which never happens, the stub intercepts before the path is reached — would
// fail rather than bill. `config` reads it at load, hence set before the
// require below.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

// The stub agent answers `DONE` at once, so a continuation that is admitted
// runs to `completed` and one that is refused never reaches this at all.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "run against the real database",
);

const { createRun, getRun } = require("./orchestrator") as typeof import("./orchestrator");
const { db } = require("./db") as typeof import("./db");

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  if (command !== config.CLAUDE_BIN) return realSpawn(command, ...rest);
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    pid: undefined as number | undefined,
    kill: () => true,
  });
  setImmediate(() => {
    stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-held" })}\n`);
    stdout.write(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE", total_cost_usd: 0, session_id: "sess-held" })}\n`,
    );
    stdout.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmp, { recursive: forceTrue(), force: true });
});

function forceTrue(): boolean {
  return true;
}

function fixtureGit(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function makeRepo(folder: string): void {
  const repo = path.join(tmp, "workspace", folder);
  fs.mkdirSync(repo, { recursive: true });
  fixtureGit(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "one\n");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "seed"]);
}

const isSettled = (id: string) => {
  const status = getRun(id)!.status;
  return status !== "queued" && status !== "running";
};

/** Real wall-clock polling on `setImmediate`, which no timer mocking is used here. */
async function until(what: string, ready: () => boolean, withinMs = 10_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(`${what} never happened`);
    await new Promise((r) => setImmediate(r));
  }
}

/** A finished run, waited out past its `handoff` event like `checkoutGitClock`'s. */
async function finishedRunIn(folder: string) {
  makeRepo(folder);
  const first = createRun({
    folder,
    mountId: null,
    prompt: "do it",
    budget: { maxIterations: 1 },
    origin: "form",
  }).id;
  await until(`run ${first}`, () => isSettled(first));
  const handoff = db().prepare("SELECT 1 FROM run_events WHERE run_id = ? AND kind = 'handoff'");
  await until(`run ${first}'s handoff`, () => handoff.get(first) !== undefined);
  const row = getRun(first)!;
  assert.equal(row.status, "completed", row.stop_reason ?? "");
  return { id: row.id, slot: row.worktree_path!, branch: row.worktree_branch! };
}

/**
 * An active row holding `slot`, written straight to the database: the state
 * under test is the holder, not how it got there. `paused` is in `activeRuns()`
 * and is neither promoted nor swept, so nothing acts on the row beside the
 * check under test.
 */
let occupantCount = 0;
function plantOccupant(slot: string): string {
  occupantCount += 1;
  const id = `00000000-0000-4000-8000-${String(occupantCount).padStart(12, "0")}`;
  db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at, worktree_path, isolation)
       VALUES (?, ?, ?, 'paused', '{}', 1, 0, ?, ?, 'worktree')`,
    )
    .run(id, "occupied-holder", "occupant", Date.now(), slot);
  return id;
}

const continueOf = (folder: string, predecessorId: string) =>
  createRun({
    folder,
    mountId: null,
    prompt: "carry on",
    budget: { maxIterations: 1 },
    origin: "form",
    dependsOn: [{ runId: predecessorId, edge: "on-success", continueBranch: true }],
  });

describe("a continuation whose branch still stands in an occupied checkout", () => {
  it("is refused at the door, naming the holder, the branch and the slot", async () => {
    const folder = "held-refused";
    const { id: firstId, slot, branch } = await finishedRunIn(folder);
    const occupant = plantOccupant(slot);

    let refusal = "";
    try {
      continueOf(folder, firstId);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    assert.notEqual(refusal, "", "the continuation was admitted into the window");
    assert.match(refusal, new RegExp(occupant.slice(0, 8)));
    assert.ok(refusal.includes(branch), `the branch is not named: ${refusal}`);
    assert.ok(refusal.includes(slot), `the slot is not named: ${refusal}`);
    const left = db()
      .prepare("SELECT COUNT(*) AS n FROM runs WHERE continues_run = ?")
      .get(firstId) as { n: number };
    assert.equal(left.n, 0, "a refused continuation should not leave a row behind");
  });

  it("is admitted once the occupant has moved the checkout off the branch, and completes on a fresh slot", async () => {
    const folder = "held-moved";
    const { id: firstId, slot, branch } = await finishedRunIn(folder);
    const occupant = plantOccupant(slot);
    // What the occupant's own `ensureWorktree` would have done: the slot moves
    // off the chain's branch, and the branch is free to be checked out again.
    fixtureGit(slot, ["checkout", "-q", "-b", "uf/moved-off"]);

    const second = continueOf(folder, firstId).id;
    const row = getRun(second)!;
    assert.equal(
      row.worktree_path,
      slot.replace(/-1$/, "-2"),
      "the continuation should be given the next free slot, not the occupied one",
    );
    assert.equal(row.worktree_branch, branch, "the continuation carries the chain's branch");
    await until(`run ${second}`, () => isSettled(second));
    assert.equal(getRun(second)!.status, "completed", getRun(second)!.stop_reason ?? "");
  });
});
