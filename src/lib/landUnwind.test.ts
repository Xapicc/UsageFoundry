import assert from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { conflictedFiles, unwind } from "./land";
import { assertEntered, type ShortenedSleep, shortenSleep } from "./timerHarness";

/**
 * What a failed squash's undo does to the operator's own checkout.
 *
 * `unwind` followed a failed `git merge --squash` with `merge --abort`, which
 * fails because a squash never writes MERGE_HEAD, and then `reset --hard HEAD`.
 * git refuses a squash precisely *because* the checkout holds changes it would
 * overwrite, so that undo destroyed every uncommitted edit in the tree — the one
 * the squash would have overwritten and every unrelated one beside it — and the
 * land card said "rolled back". `landRun` now re-reads the checkout before the
 * merge, but that read and git's are two moments, and the squash's commit runs
 * the operator's hooks; this pins what the undo does when git still finds a
 * change.
 *
 * A real repository for `conflictedPaths.test.ts`' reason: the fault is in what
 * git does to a working tree, and a fixture that stated it would be stating the
 * very thing in question. Nothing here opens the database or spawns `claude`.
 */

let root: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });

/** The exit status of a git command expected to fail, which `execFileSync` throws on. */
const gitStatus = (cwd: string, ...args: string[]): number => {
  try {
    git(cwd, ...args);
    return 0;
  } catch (err) {
    return (err as { status: number }).status;
  }
};

/** The folder `unwind` is handed never moves, in every case but the last group's. */
const inPlace = () => false;

/** A folder that moves once `unwind` has asked `stays` times, and is then asked again. */
const movesAfter = (stays: number) => {
  let asked = 0;
  return () => ++asked > stays;
};

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;
let exitingMovesFolder: { matches: (args: string[]) => boolean; moved: boolean; then?: () => void } | null = null;
childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  if (retryWait && retryWait.entered > retryWait.fired) spawnedMidWait += 1;
  const child = realSpawn(command, ...rest);
  const watching = exitingMovesFolder;
  if (watching && !watching.moved && watching.matches((rest[0] ?? []) as string[])) {
    // Registered before `git()` attaches its own, so the folder has moved by
    // the time the call this child belongs to returns.
    child.once("exit", () => {
      watching.moved = true;
      watching.then?.();
    });
  }
  return child;
};

/**
 * A folder that moves once a git child `matches` has exited, as a link planted
 * by another process does. `unwind` asks before every child it spawns, the
 * probe's included, so which write is refused depends on which child came
 * before it, and no count of asks says that.
 */
function movesAfterChild(matches: (args: string[]) => boolean, then?: () => void): () => boolean {
  const watching = { matches, moved: false, then };
  exitingMovesFolder = watching;
  return () => watching.moved;
}

const read = (repo: string, file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const write = (repo: string, file: string, text: string) =>
  fs.writeFileSync(path.join(repo, file), text);

// The wait before `unwind` asks the abort again, a second in production. The
// cases that make it wait let the lock go when the first abort exits, so the
// retry finds it free however short the wait is.
let retryWait: ShortenedSleep;
let spawnedMidWait = 0;

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-unwind-")));
  retryWait = shortenSleep({ ms: [1_000, 2_000, 4_000], calledBy: "afterPassingRefusal" });
});

after(() => {
  retryWait.restore();
  childProcess.spawn = realSpawn;
  fs.rmSync(root, { recursive: true, force: true });
});
after(() => assertEntered(retryWait, "landResolve.ts's afterPassingRefusal (1, 2 and 4 s)"));
after(() => assert.equal(spawnedMidWait, 0, "an abort was spawned while the wait before it was still running"));

/**
 * A checkout on `main` and a branch `uf/run` that changes `shared.txt` and adds
 * `added.txt`. With `conflict`, `main` has since changed `shared.txt` too.
 */
function fixture(name: string, opts: { conflict?: boolean } = {}): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const file of ["shared.txt", "other.txt", "staged.txt"]) write(repo, file, "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");

  git(repo, "checkout", "-q", "-b", "uf/run");
  write(repo, "shared.txt", "branch\n");
  write(repo, "added.txt", "branch\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "run");
  git(repo, "checkout", "-q", "main");

  if (opts.conflict) {
    write(repo, "shared.txt", "main\n");
    git(repo, "commit", "-qam", "main moved");
  }
  return repo;
}

describe("unwind after a squash git refused", () => {
  it("leaves every edit in the checkout where it was", async () => {
    const repo = fixture("refused");
    // One the squash would overwrite, one it has nothing to do with, and one
    // staged — the last is the one `reset --merge` would also have taken, so it
    // is what makes "no undo at all" the answer rather than a gentler undo.
    write(repo, "shared.txt", "operator edit\n");
    write(repo, "other.txt", "operator unrelated\n");
    write(repo, "staged.txt", "operator staged\n");
    git(repo, "add", "staged.txt");

    assert.notEqual(gitStatus(repo, "merge", "--squash", "uf/run"), 0, "git let the squash through");
    const conflicts = await conflictedFiles(repo);
    assert.deepEqual(conflicts, [], "a refused squash is not a conflicted one");

    assert.equal(await unwind(repo, "squash", conflicts.length > 0, inPlace), "restored");

    assert.equal(read(repo, "shared.txt"), "operator edit\n");
    assert.equal(read(repo, "other.txt"), "operator unrelated\n");
    assert.equal(read(repo, "staged.txt"), "operator staged\n");
    assert.equal(git(repo, "diff", "--cached", "--name-only").trim(), "staged.txt");
    assert.equal(fs.existsSync(path.join(repo, "added.txt")), false);
  });
});

describe("unwind after a squash that wrote", () => {
  it("rolls a conflicted squash back and keeps an edit it did not touch", async () => {
    const repo = fixture("conflicted", { conflict: true });
    // Made between the land's last read and git's: the squash does not refuse
    // over a file it does not change, so this edit is in the tree it unwinds.
    write(repo, "other.txt", "operator unrelated\n");

    assert.notEqual(gitStatus(repo, "merge", "--squash", "uf/run"), 0);
    const conflicts = await conflictedFiles(repo);
    assert.deepEqual(conflicts, ["shared.txt"]);

    assert.equal(await unwind(repo, "squash", conflicts.length > 0, inPlace), "restored");

    assert.deepEqual(await conflictedFiles(repo), []);
    assert.equal(read(repo, "shared.txt"), "main\n");
    assert.equal(fs.existsSync(path.join(repo, "added.txt")), false);
    assert.equal(read(repo, "other.txt"), "operator unrelated\n");
    assert.equal(git(repo, "status", "--porcelain"), " M other.txt\n");
  });

  it("rolls back a squash whose commit was refused", async () => {
    const repo = fixture("uncommitted");
    assert.equal(gitStatus(repo, "merge", "--squash", "uf/run"), 0);
    assert.notEqual(git(repo, "status", "--porcelain"), "", "the squash staged nothing");

    assert.equal(await unwind(repo, "squash", true, inPlace), "restored");

    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(read(repo, "shared.txt"), "base\n");
  });

  it("says so rather than overwriting an edit tangled with what it staged", async () => {
    // A pre-commit hook rewriting a staged file, or a person editing one while
    // the hook runs: `reset --merge` cannot tell that edit from the squash's and
    // refuses, and the caller must then say the checkout was not restored.
    const repo = fixture("tangled");
    assert.equal(gitStatus(repo, "merge", "--squash", "uf/run"), 0);
    write(repo, "shared.txt", "branch\nand an edit on top\n");

    assert.equal(await unwind(repo, "squash", true, inPlace), "changed");

    assert.equal(read(repo, "shared.txt"), "branch\nand an edit on top\n");
  });
});

describe("unwind of a merge whose abort meets another git process", () => {
  it("asks again once the lock is let go, rather than leaving the checkout mid-merge", async () => {
    // A true merge leaves MERGE_HEAD, and the abort needs the index lock that
    // another process — a `git status` on the host — holds for a moment. Asked
    // once, the checkout was left mid-merge and the next land in the queue
    // walked into git's "You have not concluded your merge".
    const repo = fixture("abort-meets-lock", { conflict: true });
    assert.notEqual(gitStatus(repo, "merge", "--no-edit", "uf/run"), 0, "the merge did not conflict");
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    // Let go once the first abort has met it, so that only a retry can restore.
    movesAfterChild((args) => args.includes("--abort"), () => fs.rmSync(lock));

    assert.equal(await unwind(repo, "merge", true, inPlace), "restored");

    assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(read(repo, "shared.txt"), "main\n");
  });
});

describe("unwind after a fast-forward git wrote and could not record", () => {
  /**
   * Another process holding `main`'s ref lock: git writes the branch's tree
   * into the index and the working tree, then refuses to move `main`, leaving
   * no MERGE_HEAD for `merge --abort` to work from.
   */
  function refusedAtTheRef(name: string): string {
    const repo = fixture(name);
    fs.writeFileSync(path.join(repo, ".git", "refs", "heads", "main.lock"), "");
    assert.notEqual(gitStatus(repo, "merge", "--no-edit", "uf/run"), 0, "git moved main");
    assert.notEqual(git(repo, "status", "--porcelain"), "", "the fast-forward wrote nothing");
    return repo;
  }

  it("takes it back out while the lock is still held", async () => {
    const repo = refusedAtTheRef("ff-ref-lock");

    assert.equal(await unwind(repo, "merge", false, inPlace), "restored");

    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(read(repo, "shared.txt"), "base\n");
    assert.equal(fs.existsSync(path.join(repo, "added.txt")), false);
  });

  it("says so rather than overwriting an edit tangled with what it wrote", async () => {
    const repo = refusedAtTheRef("ff-ref-lock-tangled");
    write(repo, "shared.txt", "branch\nand an edit on top\n");

    assert.equal(await unwind(repo, "merge", false, inPlace), "changed");

    assert.equal(read(repo, "shared.txt"), "branch\nand an edit on top\n");
  });
});

describe("unwind through a folder that moved", () => {
  // Through a link planted at the folder, each undo discards the target's own
  // staged or merged state, so none of them may run once the folder has moved
  // (board task `277a6e88`).
  it("does not reset a squash that wrote", async () => {
    const repo = fixture("moved-squash");
    assert.equal(gitStatus(repo, "merge", "--squash", "uf/run"), 0);
    const staged = git(repo, "status", "--porcelain");

    assert.equal(await unwind(repo, "squash", true, movesAfter(0)), "moved");

    assert.equal(git(repo, "status", "--porcelain"), staged, "the squash was reset");
  });

  it("does not abort a merge", async () => {
    const repo = fixture("moved-merge", { conflict: true });
    assert.notEqual(gitStatus(repo, "merge", "--no-edit", "uf/run"), 0, "the merge did not conflict");

    assert.equal(await unwind(repo, "merge", true, movesAfter(0)), "moved");

    assert.ok(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), "the merge was aborted");
  });

  it("does not abort a merge on the retry after another process's lock", async () => {
    const repo = fixture("moved-merge-retry", { conflict: true });
    assert.notEqual(gitStatus(repo, "merge", "--no-edit", "uf/run"), 0, "the merge did not conflict");
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    // Moved once the first abort has exited having met the lock, which is let
    // go at the same moment, so a retry that ran would abort.
    const moved = movesAfterChild((args) => args.includes("--abort"), () => fs.rmSync(lock));
    assert.equal(await unwind(repo, "merge", true, moved), "moved");

    assert.ok(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), "the merge was aborted");
  });

  it("does not take back a fast-forward git wrote", async () => {
    const repo = fixture("moved-ff");
    fs.writeFileSync(path.join(repo, ".git", "refs", "heads", "main.lock"), "");
    assert.notEqual(gitStatus(repo, "merge", "--no-edit", "uf/run"), 0, "git moved main");
    const written = git(repo, "status", "--porcelain");
    assert.notEqual(written, "", "the fast-forward wrote nothing");

    // In place for the abort, which finds no merge, and moved by the undo.
    const moved = movesAfterChild((args) => args.includes("--abort"));
    assert.equal(await unwind(repo, "merge", false, moved), "moved");

    assert.equal(git(repo, "status", "--porcelain"), written, "the fast-forward was taken back out");
  });
});
