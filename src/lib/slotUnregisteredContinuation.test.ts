import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * A continuation whose predecessor's checkout stands on disk while git no
 * longer registers it.
 *
 * The state a lost `.git/worktrees/<slot>` entry leaves (board task b31a568b):
 * the directory is whole, on the chain's branch, and its `.git` file names an
 * admin directory that is gone. A continuation prefers its predecessor's slot
 * whatever `allocateSlotPath` made of it, so `ensureWorktree` read the registry
 * it had just pruned, did not find the slot in it, and fell to
 * `worktree add <slot> <branch>` into a non-empty directory — git's bare
 * `fatal: '<path>' already exists`, on a run that had not reached a single work
 * cycle, whose send-back was then refused because the failed run "already
 * carries this branch on". Nothing here fails loudly: the run ends `failed` and
 * the directory is untouched either way.
 *
 * The refusal is asserted against the run's stop reason, which is how every
 * other `ensureWorktree` failure reaches the operator, and against the
 * directory being exactly as it was found — reading it, or emptying it, is the
 * safety call this refuses to make.
 *
 * `cutOffCheckout.test.ts`'s harness, for its reasons: `config.ts` fixes
 * `DATA_DIR` at load, `spawn` is replaced for the life of the process, and the
 * checkout states are constructed rather than raced. That file's state is a
 * `worktree add` cut short, which leaves its slot *registered*; this one is the
 * opposite, and lands on a different arm of `ensureWorktree`. The stub is the
 * agent, and it records where it was spawned.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-unregistered-slot-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// Pinned rather than left to fall back to CLAUDE_HOME: the pre-cycle guard
// reaches `planUsage()`, which sends a request when it finds an OAuth token.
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

const { createRun, getRun } = require("./orchestrator") as typeof import("./orchestrator");

const TRACKED_FILES = 20;

/** Every directory one work cycle was spawned in, in order. */
let spawned: string[] = [];

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  if (command !== config.CLAUDE_BIN) return realSpawn(command, ...rest);
  spawned.push((rest[1] as { cwd: string }).cwd);

  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    // No pid, so `signalTree` never reaches `process.kill(-pid)`.
    pid: undefined as number | undefined,
    kill: () => true,
  });
  // After `runIteration` has attached its listeners, which it does once
  // `spawn` has returned.
  setImmediate(() => {
    stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-orphan-slot" })}\n`);
    stdout.write(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE", total_cost_usd: 0, session_id: "sess-orphan-slot" })}\n`,
    );
    stdout.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};

after(() => {
  childProcess.spawn = realSpawn;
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

/** A repository with `TRACKED_FILES` committed files, in its own workspace folder. */
function makeRepo(folder: string): string {
  const repo = path.join(tmp, "workspace", folder);
  fs.mkdirSync(repo, { recursive: true });
  fixtureGit(repo, ["init", "-q", "-b", "main"]);
  for (let i = 0; i < TRACKED_FILES; i++) {
    fs.writeFileSync(path.join(repo, `file-${i}.txt`), `${i}\n`);
  }
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "seed"]);
  return repo;
}

function start(folder: string): string {
  spawned = [];
  return createRun({
    folder,
    mountId: null,
    prompt: "do it",
    budget: { maxIterations: 1 },
    origin: "form",
  }).id;
}

/** A run told to carry on `predecessor`'s branch. */
function continueOn(folder: string, predecessor: string): string {
  spawned = [];
  return createRun({
    folder,
    mountId: null,
    prompt: "carry on",
    budget: { maxIterations: 1 },
    origin: "form",
    dependsOn: [{ runId: predecessor, edge: "on-success", continueBranch: true }],
  }).id;
}

/** Wait for the run in flight to end, however it ends. */
async function settled(id: string): Promise<NonNullable<ReturnType<typeof getRun>>> {
  for (let i = 0; i < 1_000; i++) {
    const row = getRun(id)!;
    if (row.status !== "queued" && row.status !== "running") return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} never left running`);
}

interface Fixture {
  id: string;
  slot: string;
  branch: string;
  repo: string;
  admin: string;
}

/** A completed run in its own folder, with everything a hand-over needs. */
async function finished(folder: string): Promise<Fixture> {
  const repo = makeRepo(folder);
  const id = start(folder);
  const row = await settled(id);
  assert.equal(row.status, "completed", row.stop_reason ?? "");
  assert.equal(row.isolation, "worktree");
  const slot = row.worktree_path!;
  const admin = path.join(fixtureGit(repo, ["rev-parse", "--absolute-git-dir"]), "worktrees", path.basename(slot));
  assert.ok(fs.existsSync(admin), `git should register ${slot} at ${admin}`);
  return { id, slot, branch: row.worktree_branch!, repo, admin };
}

function listing(slot: string): string {
  return fs.readdirSync(slot).sort().join(",");
}

describe("a continuation onto a slot git no longer registers", () => {
  it("refuses before any git writes, naming the directory and the way out", async () => {
    const { id, slot, branch, repo, admin } = await finished("orphaned");
    const tip = fixtureGit(repo, ["rev-parse", `refs/heads/${branch}`]);
    // Nothing else goes: the checkout stays whole and its `.git` keeps naming
    // the admin directory that is now gone.
    fs.rmSync(admin, { recursive: true, force: true });
    assert.equal(fs.existsSync(admin), false, "git should no longer hold the slot as a checkout");
    assert.equal(fs.existsSync(path.join(slot, ".git")), true, "the fixture should leave the .git file");
    const held = fs.readdirSync(slot).length;
    const before = listing(slot);

    const next = continueOn("orphaned", id);
    const row = await settled(next);

    assert.equal(row.continues_run, id);
    assert.equal(row.worktree_path, slot, "the continuation should have taken the predecessor's checkout");
    assert.deepEqual(spawned, [], "an agent was spawned in the unregistered checkout");
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "error");

    const reason = row.stop_reason ?? "";
    // The directory, and the one move that unblocks the run.
    assert.ok(reason.includes(slot), `the reason should name the slot, got: ${reason}`);
    assert.match(reason, /move .*aside/i, `the reason should say to move it aside, got: ${reason}`);
    assert.match(reason, /reopen the run/i, `the reason should say to reopen the run, got: ${reason}`);
    // What git says on its own names a path and nothing else, and must not
    // reach the operator with this run's prefix in front of it.
    assert.ok(!reason.includes("Could not create a checkout"), `git's own sentence reached the operator: ${reason}`);
    assert.ok(!/already exists/.test(reason), `git's own sentence reached the operator: ${reason}`);
    // It says how much stands there rather than guessing what it is.
    assert.ok(reason.includes(`${held} entries`), `the reason should count what stands there, got: ${reason}`);
    // The sentence is built from clauses, and a doubled full stop is what that
    // costs when one of them carries its own.
    assert.ok(!reason.includes(".."), `the reason has a doubled full stop: ${reason}`);

    // The refusal is the whole of what happened: the tree is exactly as it was
    // found, the branch is untouched, and git's record was not rewritten to
    // match the directory.
    assert.equal(listing(slot), before, "the refusal changed what stands in the slot");
    assert.equal(fs.readFileSync(path.join(slot, "file-0.txt"), "utf8"), "0\n", "the refusal changed a file");
    // The branch is untouched, which is what "reopen the run" depends on. It is
    // read off the repository rather than the slot: with the registration gone
    // git cannot resolve a HEAD there, and that is the state under test.
    assert.equal(fixtureGit(repo, ["rev-parse", `refs/heads/${branch}`]), tip, "the branch moved");
    assert.equal(fs.existsSync(admin), false, "the refusal re-registered the slot");
  });

  it("says what to do when git still holds a registration it cannot read", async () => {
    // The other way the state arrives, and the one where moving the directory
    // aside is not the whole of the fix: the entry stands, but its `gitdir`
    // line carries the `gitdir: ` prefix rather than a bare path, so git reads
    // it as pointing at a path named `gitdir: …`, marks it prunable, and
    // considers the branch checked out there (measured, git 2.39.5). After the
    // move the next `worktree add` refuses with "'<branch>' is already checked
    // out at '<the path git read>'", which names nothing the operator can act
    // on — so the refusal has to point at the registration as well.
    const { id, slot, admin } = await finished("unreadable-registration");
    fs.writeFileSync(path.join(admin, "gitdir"), `gitdir: ${admin}\n`);
    assert.equal(fs.existsSync(slot), true, "the fixture should leave the checkout whole");

    const next = continueOn("unreadable-registration", id);
    const row = await settled(next);

    assert.equal(row.status, "failed");
    const reason = row.stop_reason ?? "";
    assert.ok(reason.includes(slot), `the reason should name the slot, got: ${reason}`);
    assert.match(reason, /move .*aside/i, `the reason should say to move it aside, got: ${reason}`);
    // The half that only this state needs, naming the repository to run it in.
    assert.match(
      reason,
      /git worktree list.*prunable.*git worktree prune/s,
      `the reason should send the operator to the registration, got: ${reason}`,
    );
    assert.deepEqual(spawned, [], "an agent was spawned in the unregistered checkout");
    assert.notEqual(listing(slot), "", "the refusal changed what stands in the slot");
    assert.ok(!reason.includes(".."), `the reason has a doubled full stop: ${reason}`);
  });

  it("hands the same checkout over while the registration stands", async () => {
    // The control: the only difference is that nothing was removed, so the case
    // above cannot be passing for "a continuation never starts".
    const { id, slot, branch } = await finished("handover-intact");

    const next = continueOn("handover-intact", id);
    const row = await settled(next);

    assert.equal(row.continues_run, id);
    assert.equal(row.worktree_path, slot);
    assert.equal(row.status, "completed", row.stop_reason ?? "");
    assert.deepEqual(spawned, [slot], "the hand-over should have spawned in the predecessor's checkout");
    assert.equal(fixtureGit(slot, ["rev-parse", "--abbrev-ref", "HEAD"]), branch);
  });

  it("still checks the branch out when the unregistered directory is empty", async () => {
    // The other control, on the condition the refusal is scoped to: git writes
    // into an existing empty directory without complaint (measured, git
    // 2.39.5), so an empty one must not stop the run.
    const { id, slot, branch, repo } = await finished("orphaned-empty");
    execFileSync("git", ["worktree", "remove", "--force", slot], { cwd: repo });
    fs.mkdirSync(slot, { recursive: true });
    assert.equal(listing(slot), "", "the fixture should leave the slot an empty directory");

    const next = continueOn("orphaned-empty", id);
    const row = await settled(next);

    assert.equal(row.continues_run, id);
    assert.equal(row.status, "completed", row.stop_reason ?? "");
    assert.deepEqual(spawned, [slot]);
    assert.equal(
      fs.readdirSync(slot).filter((name) => name.startsWith("file-")).length,
      TRACKED_FILES,
      "the continuation should have a full checkout of the branch",
    );
    assert.equal(fixtureGit(slot, ["rev-parse", "--abbrev-ref", "HEAD"]), branch);
  });
});