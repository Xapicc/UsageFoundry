import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import type { RunRow } from "./orchestrator";

/**
 * Covers a symbolic link planted at an isolated run's repository root after the
 * run was admitted, and only that.
 *
 * `runs.repo_root` is proved inside the mount once, at creation, and whatever
 * can write the mount root can put a link there since: a chat turn, or a run
 * with isolation off on the mount root. The per-spawn check proves `workDir`,
 * which for an isolated run is a real slot under the store, so it never saw
 * one. Through it, `ensureWorktree` ran `worktree add` in the repository the
 * link pointed at and seeded the checkout from there, and the cycle's write set
 * named that repository's `.git` (board task 5421c597).
 *
 * Its own file for `slotLeafLink.test.ts`' reasons — a real repository inside a
 * real mount, `spawn` and `spawnSync` wrapped module-wide, `DATA_DIR` set before
 * anything is required — and one more: the `claude` child is answered here, as
 * `checkoutGitClock.test.ts` answers it, so that a cycle's argv, and the write
 * set on it, can be read and a second cycle reached.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-repo-root-link-")));
const ws = path.join(tmp, "ws");
fs.mkdirSync(path.join(ws, ".uf-worktrees"), { recursive: true });
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

// An agent's shell carries git overrides that would reach every git below.
for (const key of Object.keys(process.env)) {
  if (/^GIT_/.test(key)) delete process.env[key];
}
process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// `planUsage` looks for an OAuth token here, and a unit test must not send a
// request on the operator's own credential.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
// Answered by the wrapper below and never executed.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

// `require`, not `import`: imports are hoisted above the environment above, and
// these modules read `WORKSPACE_ROOTS` and `DATA_DIR` once at load.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);

const { createRun, getRun, promoteQueued } = require("./orchestrator") as typeof import("./orchestrator");
const { saveSettings } = require("./settings") as typeof import("./settings");
const { db } = require("./db") as typeof import("./db");

/** Every git child this process spawned, with the directory it was spawned in. */
const gitCalls: { cwd: string; args: string[] }[] = [];
/** The argv of every work cycle spawned, in order. */
const cycles: string[][] = [];
/** Called as each cycle is spawned, with its 1-based number. */
let onCycle: (cycle: number) => void = () => {};

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;
const realSpawnSync = childProcess.spawnSync as (...args: unknown[]) => unknown;
function recordGit(command: unknown, rest: unknown[]): void {
  if (command !== config.GIT_BIN) return;
  gitCalls.push({ cwd: (rest[1] as { cwd: string }).cwd, args: rest[0] as string[] });
}
childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  recordGit(command, rest);
  if (command !== config.CLAUDE_BIN) return realSpawn(command, ...rest);
  cycles.push(rest[0] as string[]);
  onCycle(cycles.length);
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    pid: undefined as number | undefined,
    kill: () => true,
  });
  setImmediate(() => {
    stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-link" })}\n`);
    // Not `DONE`, so a run with a second cycle in its budget goes on to it.
    stdout.write(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Still working.", total_cost_usd: 0, session_id: "sess-link" })}\n`,
    );
    stdout.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};
childProcess.spawnSync = (command: unknown, ...rest: unknown[]) => {
  recordGit(command, rest);
  return realSpawnSync(command, ...rest);
};

after(() => {
  childProcess.spawn = realSpawn;
  childProcess.spawnSync = realSpawnSync;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** git for the fixture, with an identity of its own so a commit cannot refuse. */
function fixtureGit(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function makeRepo(name: string): string {
  const repo = path.join(ws, name);
  fs.mkdirSync(repo);
  fixtureGit(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "seed"]);
  return repo;
}

/** Moves `repo` aside and leaves a link to `target` at its path. */
function replaceWithLink(repo: string, target: string): void {
  fs.renameSync(repo, `${repo}-moved`);
  fs.symlinkSync(target, repo);
}

function admit(folder: string, maxIterations: number): RunRow {
  return createRun({
    folder,
    prompt: "work in a checkout of your own",
    budget: { maxIterations },
    origin: "form",
  });
}

/** The checkouts git has registered for `repo`, its own included. */
function registeredCheckouts(repo: string): string[] {
  return fixtureGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

/**
 * The entries of each cycle's write set that resolve into `target`. Empty on an
 * install with no managed sandbox, whose cycles carry no write set at all; the
 * cycle count beside each use is what binds there.
 */
function writeSetsReaching(argvs: string[][], target: string): string[] {
  const real = fs.realpathSync(target);
  return argvs.flatMap((args) => {
    const at = args.indexOf("--settings");
    if (at === -1) return [];
    const overlay = JSON.parse(args[at + 1]) as { sandbox?: { filesystem?: { allowWrite?: string[] } } };
    return (overlay.sandbox?.filesystem?.allowWrite ?? []).filter((entry) => {
      let resolved: string;
      try {
        resolved = fs.realpathSync(entry);
      } catch {
        return false;
      }
      return resolved === real || resolved.startsWith(`${real}${path.sep}`);
    });
  });
}

/** Starts `run` alone: every other row is deleted, so nothing else runs git beside it. */
async function startAlone(run: RunRow): Promise<RunRow> {
  db().prepare("DELETE FROM runs WHERE id != ?").run(run.id);
  saveSettings({ maxConcurrentRuns: 4 });
  try {
    promoteQueued();
    for (let i = 0; i < 3_000; i++) {
      const row = getRun(run.id)!;
      if (row.status !== "queued" && row.status !== "running") return row;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`run ${run.id} never left running`);
  } finally {
    saveSettings({ maxConcurrentRuns: 0 });
  }
}

describe("a link planted at an isolated run's repository root", () => {
  // Admission only, until a case starts its run on purpose.
  saveSettings({ maxConcurrentRuns: 0 });

  it("refuses the segment before a checkout is added from the link's target", async () => {
    const repo = makeRepo("linked-at-start");
    const clone = path.join(ws, "linked-at-start-clone");
    fixtureGit(ws, ["clone", "-q", repo, clone]);
    const run = admit("linked-at-start", 1);
    assert.equal(run.isolation, "worktree");
    assert.equal(run.repo_root, repo, "the fixture expects the folder to be the repository root");
    // Planted while the run waits for a concurrency slot, past every question
    // admission asked. The clone has the run's base commit, so `worktree add`
    // succeeds there.
    replaceWithLink(repo, clone);
    gitCalls.length = 0;
    cycles.length = 0;

    const row = await startAlone(run);

    assert.deepEqual(registeredCheckouts(clone), [clone], "a checkout was added from the clone");
    assert.deepEqual(
      gitCalls.filter((call) => call.cwd === repo).map((call) => call.args.join(" ")),
      [],
      "git ran in the repository root through the link",
    );
    assert.deepEqual(
      writeSetsReaching(cycles, path.join(clone, ".git")),
      [],
      "a cycle's write set reached the clone's .git",
    );
    assert.equal(cycles.length, 0, "a cycle was spawned for a run whose repository root is a link");
    assert.equal(row.status, "failed");
    assert.equal(row.stop_reason, `Repository root changed underneath the run: ${repo}`);
  });

  it("refuses the next cycle when the link is planted while one works", async () => {
    const repo = makeRepo("linked-mid-run");
    const copy = path.join(ws, "linked-mid-run-copy");
    const run = admit("linked-mid-run", 2);
    assert.equal(run.repo_root, repo, "the fixture expects the folder to be the repository root");
    cycles.length = 0;
    // A copy rather than a clone, taken once the run's checkout is registered,
    // so the checkout's `.git` file still resolves through the link and nothing
    // between the cycles fails on a slot git can no longer read.
    onCycle = (cycle) => {
      if (cycle !== 1) return;
      execFileSync("cp", ["-a", repo, copy]);
      replaceWithLink(repo, copy);
    };

    try {
      const row = await startAlone(run);

      assert.equal(cycles.length, 1, "a second cycle was spawned with the repository root a link");
      assert.equal(row.status, "failed");
      assert.equal(row.stop_reason, `Repository root changed underneath the run: ${repo}`);
    } finally {
      onCycle = () => {};
    }
  });
});
