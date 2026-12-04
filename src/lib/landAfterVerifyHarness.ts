import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach } from "node:test";
import { ShortenedSleep, shortenSleep } from "./timerHarness";

/**
 * What `landAfterVerify.test.ts` and `landIndexLock.test.ts` drive `landRun`
 * on: a database, a repository, a run's own checkout and a probe standing in
 * for the verify command, built by the `before` that importing this module
 * registers in the importing file's process.
 *
 * One harness under two files because `node --test` runs a file's top-level
 * tests one after another and up to one file per core at once: as one file
 * these took 53 s (measured 2026-12-04).
 */
export let land: typeof import("./land");
export let dbMod: typeof import("./db");
export let settings: typeof import("./settings");
export let orchestrator: typeof import("./orchestrator");
export let root: string;
export let mountId: string;

export const MOUNT_DIR = "land-verify-mount";

export const git = (cwd: string, ...args: string[]) =>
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

/**
 * The verify command. What it does is the first argument: `edit` and `switch`
 * are a person at the operator's checkout, `wait` holds the check open until
 * the test says go, and `mark` only records that it ran.
 */
const PROBE = `
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [mode, dir] = process.argv.slice(2);
if (mode === "edit") {
  fs.writeFileSync(path.join(dir, "shared.txt"), "operator edit\\n");
  fs.writeFileSync(path.join(dir, "other.txt"), "operator unrelated\\n");
} else if (mode === "switch") {
  execFileSync("git", ["switch", "-q", "other"], { cwd: dir });
} else if (mode === "wait" || mode === "inspect") {
  fs.writeFileSync(path.join(dir, "started"), "");
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(path.join(dir, "go"))) {
    if (Date.now() > deadline) process.exit(3);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (mode === "inspect") {
    // The tree the command was left looking at once the test said go: whether a
    // merge is open in it, and what the run's file holds.
    let merging = "no";
    try {
      execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { stdio: "ignore" });
      merging = "yes";
    } catch {}
    fs.writeFileSync(
      path.join(dir, "seen"),
      JSON.stringify({ shared: fs.readFileSync("shared.txt", "utf8"), merging }),
    );
  }
} else if (mode === "mark") {
  fs.writeFileSync(path.join(dir, "ran"), "");
} else if (mode === "record") {
  // What the check saw: the branch the slot stood on and the file the run's
  // work changed, read from the command's own working directory.
  const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
  fs.writeFileSync(path.join(dir, "head"), head.trim());
  fs.writeFileSync(path.join(dir, "shared"), fs.readFileSync("shared.txt", "utf8"));
}
`;

export const probePath = () => path.join(root, "probe.js");

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-land-verify-")));
  // What this app commits — a land's squash or merge, a resolution's merge —
  // carries the operator's own identity and never one it names
  // (`missingIdentityLine`), so the suite supplies one rather than borrowing
  // the machine's, which may have none (audit L56).
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, MOUNT_DIR);
  process.env.WORKSPACE_ROOTS = "";
  // Nothing here should reach a spawn of `claude`; one that does fails rather
  // than bills.
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");
  fs.mkdirSync(path.join(root, MOUNT_DIR), { recursive: true });
  fs.writeFileSync(probePath(), PROBE);

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  mountId = config.WORKSPACE_MOUNTS[0].id;
  dbMod = await import("./db");
  land = await import("./land");
  settings = await import("./settings");
  orchestrator = await import("./orchestrator");
  // One run at a time, so a run created during a check stays `queued` behind
  // the one `parkRun` sits there — holding its slot, as allocation does,
  // without spawning anything.
  settings.saveSettings({ maxConcurrentRuns: 1 });
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  dbMod.db().prepare("DELETE FROM runs").run();
  settings.saveSettings({ landVerifyCommand: "", landVerifyCommandByRepo: {} });
});

let passingWait: ShortenedSleep | null = null;

// A retry that did not wait spawns its next git while the pause before it is
// still running; letting the lock go inside the pause would otherwise hide that.
const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;
let spawnedMidWait = 0;
childProcess.spawn = (...args: unknown[]) => {
  if (passingWait && passingWait.entered > passingWait.fired) spawnedMidWait += 1;
  return realSpawn(...args);
};

/**
 * Shortens the pause between a land's attempts at a held lock (`landResolve.ts`'s
 * `afterPassingRefusal`: one, two and four seconds) and runs `during` as each
 * begins, with the number of the attempt it follows. A case that lets the lock
 * go does it there, so the next attempt finds it gone with no timer to race.
 * Returns the numbers waited after. Taken out after every test, which also
 * fails a test that never reached the wait, since then nothing was shortened.
 */
export function skipPassingWaits(during?: (tries: number) => void): number[] {
  const waited: number[] = [];
  passingWait?.restore();
  passingWait = shortenSleep({
    ms: [1_000, 2_000, 4_000],
    calledBy: "afterPassingRefusal",
    onEnter: (ms) => {
      const tries = Math.log2(ms / 1_000) + 1;
      waited.push(tries);
      during?.(tries);
    },
  });
  return waited;
}

afterEach(() => {
  const stood = passingWait;
  passingWait = null;
  stood?.restore();
  const early = spawnedMidWait;
  spawnedMidWait = 0;
  if (stood) assert.ok(stood.entered > 0, "afterPassingRefusal's wait was never shortened: its name or lengths changed, or the land never reached it");
  assert.equal(early, 0, "a child was spawned while the wait before the next attempt was still running");
});

export interface Scene {
  runId: string;
  repo: string;
  slot: string;
  branch: string;
  /** `main` before anything was landed. */
  base: string;
  /** Where the verify command's `wait` and `mark` signal. */
  signals: string;
}

/**
 * A finished isolated run with one commit on its branch, checked out in a slot
 * where `allocateSlotPath` would look for one, and the operator's checkout on
 * `main`, clean. `other` is a second branch there for a person to switch to.
 * `gitignore` goes into the base commit as `.gitignore`.
 */
export function scene(name: string, opts: { gitignore?: string } = {}): Scene {
  const repo = path.join(root, MOUNT_DIR, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  fs.writeFileSync(path.join(repo, "other.txt"), "base\n");
  if (opts.gitignore) fs.writeFileSync(path.join(repo, ".gitignore"), opts.gitignore);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "branch", "other");
  const base = git(repo, "rev-parse", "main").trim();

  const branch = `uf/${name}`;
  const slot = path.join(
    orchestrator.worktreeStore(repo)!,
    `${orchestrator.repoSlug(repo)}-1`,
  );
  git(repo, "worktree", "add", "-q", "-b", branch, slot);
  fs.writeFileSync(path.join(slot, "shared.txt"), "branch\n");
  git(slot, "commit", "-qam", "the run's work");

  const runId = `run-${name}`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, isolation, repo_root, worktree_path,
                         worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'do the thing', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, ?, 'main')`,
    )
    .run(runId, repo, Date.now(), Date.now(), repo, slot, branch, base);

  const signals = path.join(root, "signals", name);
  fs.mkdirSync(signals, { recursive: true });
  return { runId, repo, slot, branch, base, signals };
}

export function landedAt(runId: string): number | null {
  const row = dbMod.db().prepare("SELECT landed_at FROM runs WHERE id = ?").get(runId) as {
    landed_at: number | null;
  };
  return row.landed_at;
}
