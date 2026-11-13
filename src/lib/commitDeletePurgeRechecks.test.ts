import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

/**
 * A link planted at a path Commit, Delete or Purge proved before an `await` is
 * not written through.
 *
 * `commitPending` proves the run's slot in `slotState`, then awaits its reads
 * and `git add -A` before `git commit`. `deleteBranch` and `purgeBranch` prove
 * the repository root with `repoPathFor`, then await the registry, the slot's
 * status and `worktree remove` before `update-ref -d`, `branch -D` and the
 * config removal. Whatever can write the mount root or the store — a chat turn,
 * a run with isolation off on the mount root — can put a link at either path
 * meanwhile, and each write then went to the link's target. `sweepCheckouts`
 * proves each root once and then awaits a status read, the branch's settledness
 * and every other candidate's git before `worktree remove` and, after the loop,
 * a `worktree prune` per repository: the same window, driven in the last describe.
 *
 * Each case plants the link from a wrapped `spawn`, as the last git child
 * before the write exits or as the first of the write's own probe steps does,
 * since `git()` spawns those after the caller's ask. Real git and a real
 * database. Its own file because
 * `config.ts` reads the environment at load; `landResolverRechecks.test.ts` is
 * the same harness for Land, Deliver and a conflict resolution.
 */

for (const key of Object.keys(process.env)) {
  if (/^(GIT_|GH_|GITHUB_)/.test(key)) delete process.env[key];
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-commit-delete-purge-rechecks-")));
const ws = path.join(root, "ws");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(path.join(root, "claude", "projects"), { recursive: true });

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});
process.env.DATA_DIR = path.join(root, "data");
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.WORKSPACE_ROOT = ws;
process.env.WORKSPACE_ROOTS = "";
// Nothing here spawns an agent; a path that cannot run should anything try.
process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

// `require`, not `import`: imports are hoisted above the environment above.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);
const land = require("./land") as typeof import("./land");
const retention = require("./retention") as typeof import("./retention");
const orchestrator = require("./orchestrator") as typeof import("./orchestrator");
const dbMod = require("./db") as typeof import("./db");
const settings = require("./settings") as typeof import("./settings");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Where a link goes, what it points at, and where the real directory was moved
 * to. With `copy`, the target is a copy of the real directory taken as the link
 * is planted, so git through the link answers as the real one would; without
 * it, the target is a checkout that already exists.
 */
interface Plant {
  link: string;
  target: string;
  aside: string;
  copy: boolean;
}

function plant(p: Plant): void {
  if (p.copy) fs.cpSync(p.link, p.target, { recursive: true, verbatimSymlinks: true });
  fs.renameSync(p.link, p.aside);
  fs.symlinkSync(p.target, p.link);
}

const isPlanted = (p: Plant) => fs.lstatSync(p.link, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** What the current case plants, and the git child whose exit plants it. */
let watch: (Plant & { atExitOf: (args: string[], cwd: string) => boolean }) | null = null;
/** Every git child spawned in or naming the link or its target once the link was there. */
let through: string[] = [];

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  const args = (rest[0] ?? []) as string[];
  const cwd = String((rest[1] as { cwd?: string } | undefined)?.cwd ?? "");
  const w = watch;
  if (command === config.GIT_BIN && w && isPlanted(w)) {
    const reaches = [w.link, w.target].some(
      (p) => cwd === p || cwd.startsWith(`${p}${path.sep}`) || args.includes(p),
    );
    if (reaches) through.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
  }
  const child = realSpawn(command, ...rest);
  if (command === config.GIT_BIN && w && !isPlanted(w) && w.atExitOf(args, cwd)) {
    // Registered before `git()` attaches its own, so the link is there by the
    // time the call it belongs to returns.
    child.once("exit", () => plant(w));
  }
  return child;
};

after(() => {
  childProcess.spawn = realSpawn;
  (globalThis as { __ufDb?: { close(): void } }).__ufDb?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  settings.saveSettings({ landVerifyCommand: "", maxConcurrentRuns: 0 });
  watch = null;
  through = [];
});

interface Scene {
  runId: string;
  repo: string;
  slot: string;
  branch: string;
}

/**
 * A finished isolated run with one commit on its branch in the slot
 * `allocateSlotPath` would give it, and the operator's checkout on `main`.
 */
function scene(name: string): Scene {
  const repo = path.join(ws, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "main");

  const branch = `uf/${name}`;
  const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
  git(repo, "worktree", "add", "-q", "-b", branch, slot);
  fs.writeFileSync(path.join(slot, "shared.txt"), "branch\n");
  git(slot, "commit", "-qam", "the run's work");

  const runId = `run-${name}`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, isolation, repo_root, work_dir,
                         worktree_path, worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'do the thing', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, ?, ?, 'main')`,
    )
    .run(runId, repo, Date.now(), Date.now(), repo, slot, slot, branch, base);
  return { runId, repo, slot, branch };
}

const tipOf = (cwd: string, branch: string) => git(cwd, "rev-parse", "--verify", `refs/heads/${branch}`);

/**
 * Another checkout of the same repository, inside the mount and outside the
 * store, on a branch of its own and with a change already staged in it: what a
 * link at the slot would hand `add -A` and `commit` instead of the run's slot.
 */
function otherCheckout(s: Scene): { dir: string; branch: string } {
  const dir = path.join(ws, `${path.basename(s.repo)}-other`);
  const branch = `${s.branch}-other`;
  git(s.repo, "worktree", "add", "-q", "-b", branch, dir);
  fs.writeFileSync(path.join(dir, "theirs.txt"), "not the run's\n");
  git(dir, "add", "theirs.txt");
  return { dir, branch };
}

/** A link at the run's slot, to another checkout. */
const atSlotTo = (s: Scene, other: string): Plant => ({
  link: s.slot,
  target: other,
  aside: path.join(ws, `${path.basename(s.slot)}-aside`),
  copy: false,
});

/** The last of `slotState`'s reads in the slot: its status and `MERGE_HEAD` reads run side by side. */
function slotStateReadsIn(slot: string): (args: string[], cwd: string) => boolean {
  let seen = 0;
  return (args, cwd) =>
    cwd === slot &&
    ((args.includes("status") && args.includes("-z")) || args.includes("MERGE_HEAD")) &&
    ++seen === 2;
}

describe("Commit re-proves the run's slot before staging and before committing", () => {
  it("stages and commits nothing through a link planted as slotState's last read exits", async () => {
    const s = scene("commit-at-read");
    fs.writeFileSync(path.join(s.slot, "pending.txt"), "the run's uncommitted work\n");
    const other = otherCheckout(s);
    const runTip = tipOf(s.repo, s.branch);
    const otherTip = tipOf(s.repo, other.branch);
    const p = atSlotTo(s, other.dir);
    watch = { ...p, atExitOf: slotStateReadsIn(s.slot) };

    const outcome = await land.commitPending(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer a directory in the checkout store/);
    assert.match(outcome.ok ? "" : outcome.reason, /nothing was staged or committed/);
    assert.deepEqual(through, []);
    assert.equal(tipOf(s.repo, other.branch), otherTip, "the far checkout's branch did not move");
    assert.equal(tipOf(s.repo, s.branch), runTip, "the run's branch did not move");
    assert.equal(git(other.dir, "diff", "--cached", "--name-only"), "theirs.txt");
  });

  it("commits nothing through a link planted as add -A exits, and says what is left staged", async () => {
    const s = scene("commit-at-add");
    fs.writeFileSync(path.join(s.slot, "pending.txt"), "the run's uncommitted work\n");
    const other = otherCheckout(s);
    const runTip = tipOf(s.repo, s.branch);
    const otherTip = tipOf(s.repo, other.branch);
    const p = atSlotTo(s, other.dir);
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.slot && args.includes("add") && args.includes("-A") };

    const outcome = await land.commitPending(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /stopped being a directory in the checkout store/);
    assert.match(outcome.ok ? "" : outcome.reason, /nothing was committed/);
    assert.match(outcome.ok ? "" : outcome.reason, /left staged/);
    assert.deepEqual(through, []);
    assert.equal(tipOf(s.repo, other.branch), otherTip, "the far checkout's branch did not move");
    assert.equal(tipOf(s.repo, s.branch), runTip, "the run's branch did not move");
    // Staged in the slot that was moved aside, and left so.
    assert.equal(git(p.aside, "diff", "--cached", "--name-only"), "pending.txt");
  });
});

describe("Commit asks before every child git spawns for a write, its probe steps included", () => {
  it("stages nothing through a link planted as add -A's first probe step exits", async () => {
    const s = scene("commit-add-probe");
    fs.writeFileSync(path.join(s.slot, "pending.txt"), "the run's uncommitted work\n");
    const other = otherCheckout(s);
    const runTip = tipOf(s.repo, s.branch);
    const otherTip = tipOf(s.repo, other.branch);
    const p = atSlotTo(s, other.dir);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, slotStateReadsIn(s.slot)) };

    const outcome = await land.commitPending(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer a directory in the checkout store/);
    assert.match(outcome.ok ? "" : outcome.reason, /nothing was staged or committed/);
    assert.deepEqual(through, []);
    assert.equal(tipOf(s.repo, other.branch), otherTip, "the far checkout's branch did not move");
    assert.equal(tipOf(s.repo, s.branch), runTip, "the run's branch did not move");
    assert.equal(git(other.dir, "diff", "--cached", "--name-only"), "theirs.txt");
    assert.equal(git(p.aside, "diff", "--cached", "--name-only"), "", "add -A ran in the slot moved aside");
  });

  it("commits nothing through a link planted as the commit's first probe step exits, and says what is left staged", async () => {
    const s = scene("commit-commit-probe");
    fs.writeFileSync(path.join(s.slot, "pending.txt"), "the run's uncommitted work\n");
    const other = otherCheckout(s);
    const runTip = tipOf(s.repo, s.branch);
    const otherTip = tipOf(s.repo, other.branch);
    const p = atSlotTo(s, other.dir);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.slot,
        (args, cwd) => cwd === s.slot && args.includes("add") && args.includes("-A"),
      ),
    };

    const outcome = await land.commitPending(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /stopped being a directory in the checkout store/);
    assert.match(outcome.ok ? "" : outcome.reason, /nothing was committed/);
    assert.match(outcome.ok ? "" : outcome.reason, /left staged/);
    assert.deepEqual(through, []);
    assert.equal(tipOf(s.repo, other.branch), otherTip, "the far checkout's branch did not move");
    assert.equal(tipOf(s.repo, s.branch), runTip, "the run's branch did not move");
    assert.equal(git(p.aside, "diff", "--cached", "--name-only"), "pending.txt");
  });
});

/** A link at the repository root, which is the operator's checkout here, to a copy of it. */
const atRepo = (s: Scene): Plant => ({
  link: s.repo,
  target: `${s.repo}-copy`,
  aside: `${s.repo}-aside`,
  copy: true,
});

const branchIn = (repo: string, branch: string) =>
  git(repo, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`) === `refs/heads/${branch}`;

/** The holding checkout's status read, which Delete makes without `-z` and Purge with it. */
const theStatusIn = (slot: string, z: boolean) => (args: string[], cwd: string) =>
  cwd === slot && args.includes("status") && args.includes("-z") === z;

const theRemovalIn = (repo: string) => (args: string[], cwd: string) =>
  cwd === repo && args.includes("worktree") && args.includes("remove");

/** A run whose branch has been merged into `main`, so Delete takes it and the sweep finds it settled. */
function landedScene(name: string): Scene {
  const s = scene(name);
  git(s.repo, "merge", "-q", "--no-ff", "-m", "land", s.branch);
  return s;
}

/**
 * The first probe step `git()` spawns in `cwd` once `after` has been spawned:
 * the read that opens the filter probe of the next content call there, and so
 * the first child between the caller's last ask and that call.
 */
function theFirstProbeStepIn(cwd: string, after: (args: string[], cwd: string) => boolean) {
  let armed = false;
  return (args: string[], at: string) => {
    if (!armed) {
      armed = after(args, at);
      return false;
    }
    return at === cwd && args.includes("--show-cdup");
  };
}

/**
 * A link at the run's slot to a directory outside the mount holding a copy of
 * the slot's `.git` file, which is all git asks of a registered checkout before
 * it removes one, and a file that is nobody's here (`deleteBranch.test.ts`'
 * `slotLinkedOut`, planted late).
 */
function atSlotToOutside(s: Scene, name: string): Plant {
  const target = path.join(root, `outside-${name}`);
  fs.mkdirSync(target);
  fs.copyFileSync(path.join(s.slot, ".git"), path.join(target, ".git"));
  fs.writeFileSync(path.join(target, "precious.txt"), "not this app's\n");
  return { link: s.slot, target, aside: path.join(ws, `${path.basename(s.slot)}-aside`), copy: false };
}

describe("Delete and Purge re-prove the repository root before each write", () => {
  it("Delete removes and deletes nothing through a link planted as the checkout's status read exits", async () => {
    const s = landedScene("delete-at-status");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theStatusIn(s.slot, false) };

    const outcome = await land.deleteBranch(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(outcome.ok ? "" : outcome.reason, /Nothing was deleted\.$/);
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was not removed");
  });

  it("Delete deletes nothing through a link planted as the checkout's removal exits, and says it was removed", async () => {
    const s = landedScene("delete-at-remove");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theRemovalIn(s.repo) };

    const outcome = await land.deleteBranch(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(outcome.ok ? "" : outcome.reason, /had already been removed, and uf\/delete-at-remove was not deleted/);
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
  });

  it("Delete leaves the branch's config section through a link planted as the config read exits", async () => {
    const s = landedScene("delete-at-config");
    git(s.repo, "config", `branch.${s.branch}.merge`, `refs/heads/${s.branch}`);
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.repo && args.includes("--name-only") && args.includes("--list"),
    };

    const outcome = await land.deleteBranch(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, true);
    assert.match(outcome.ok ? outcome.message : "", /^Deleted uf\/delete-at-config and freed its checkout slot\./);
    assert.match(outcome.ok ? outcome.message : "", /left behind: .*no longer the folder it recorded/);
    assert.deepEqual(through, []);
    assert.equal(git(p.target, "config", "--local", "--get", `branch.${s.branch}.merge`), `refs/heads/${s.branch}`);
    assert.ok(!branchIn(p.aside, s.branch), "the real repository's branch was deleted before the link");
  });

  it("Purge removes and deletes nothing through a link planted as the checkout's status read exits", async () => {
    const s = scene("purge-at-status");
    fs.writeFileSync(path.join(s.slot, "pending.txt"), "uncommitted\n");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theStatusIn(s.slot, true) };

    const outcome = await land.purgeBranch(s.runId, s.branch);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(outcome.ok ? "" : outcome.reason, /Nothing was deleted\.$/);
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
    assert.ok(fs.existsSync(path.join(s.slot, "pending.txt")), "the checkout and its work were not removed");
  });

  it("Purge deletes nothing through a link planted as the checkout's removal exits, and says it was removed", async () => {
    const s = scene("purge-at-remove");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theRemovalIn(s.repo) };

    const outcome = await land.purgeBranch(s.runId, s.branch);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(outcome.ok ? "" : outcome.reason, /had already been removed, .* and uf\/purge-at-remove was not deleted/);
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
  });

  it("Purge empties nothing through a link planted at the slot as the removal's first probe step exits", async () => {
    const s = scene("purge-slot-at-probe");
    const p = atSlotToOutside(s, "purge-slot-at-probe");
    // `--force` makes the root the probe's only site, so nothing in the probe
    // looks at the slot again before git resolves it.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theStatusIn(s.slot, true)) };

    const outcome = await land.purgeBranch(s.runId, s.branch);

    assert.ok(isPlanted(p), "the link was planted");
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /is not a directory standing at that path/);
    assert.deepEqual(through, []);
    assert.ok(branchIn(s.repo, s.branch), "the branch was deleted");
  });

  it("Delete deletes nothing through a link planted at the root as the branch deletion's first probe step exits", async () => {
    const s = landedScene("delete-at-delete-probe");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theRemovalIn(s.repo)) };

    const outcome = await land.deleteBranch(s.runId);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /had already been removed, and uf\/delete-at-delete-probe was not deleted/,
    );
    // The probe's `config` read ran in the copy before the call was refused.
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
  });

  it("Purge deletes nothing through a link planted at the root as the branch deletion's first probe step exits", async () => {
    const s = scene("purge-at-delete-probe");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theRemovalIn(s.repo)) };

    const outcome = await land.purgeBranch(s.runId, s.branch);

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, /no longer the folder it recorded/);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /had already been removed, .* and uf\/purge-at-delete-probe was not deleted/,
    );
    assert.deepEqual(through, []);
    assert.ok(branchIn(p.target, s.branch), "the copy's branch still exists");
    assert.ok(branchIn(p.aside, s.branch), "the real repository's branch still exists");
  });
});

const DAY = 24 * 60 * 60 * 1000;

describe("The checkout sweep re-proves the repository root before it reads, removes and prunes", () => {
  /** A day past any horizon the settings below give a run that has just finished. */
  const sweptAt = () => Date.now() + 30 * DAY;
  let warnings: string[] = [];
  const realWarn = console.warn;

  beforeEach(() => {
    // Only the scenes below should be candidates: the cases above leave runs
    // whose slots are gone, linked or unsettled, and the sweep reads every one.
    dbMod.db().prepare("DELETE FROM runs").run();
    settings.saveSettings({ checkoutRetentionDays: 7 });
    warnings = [];
    console.warn = (...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    };
  });

  afterEach(() => {
    console.warn = realWarn;
  });

  const slotListedBy = (repo: string, slot: string) =>
    git(repo, "worktree", "list", "--porcelain").includes(`worktree ${slot}\n`);

  it("examines and removes nothing through a link planted as the slot's status read exits", async () => {
    const s = landedScene("sweep-at-status");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theStatusIn(s.slot, false) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 0);
    assert.deepEqual(through, []);
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was removed");
    assert.ok(slotListedBy(p.target, s.slot), "the copy's registry lost the checkout");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*was not examined/);
  });

  it("removes nothing through a link planted as the last of the branch's settledness reads exits", async () => {
    const s = landedScene("sweep-at-reads");
    const p = atRepo(s);
    // `rev-list --count target..branch` is the last read before the removal for a
    // branch that was not squash-landed.
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && args.includes("rev-list") };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 0);
    assert.deepEqual(through, []);
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was removed");
    assert.ok(slotListedBy(p.target, s.slot), "the copy's registry lost the checkout");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*was not removed/);
  });

  const theTipReadIn = (s: Scene) => (args: string[], cwd: string) =>
    cwd === s.repo && args.includes("rev-parse") && args.includes(`refs/heads/${s.branch}`);

  it("reads nothing further through a link planted as the branch's tip read exits", async () => {
    const s = landedScene("sweep-at-tip");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theTipReadIn(s) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 0);
    // The `rev-list --count main..<branch>` that follows ran in the copy before
    // the root was asked between the settledness reads.
    assert.deepEqual(through, []);
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was removed");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*was kept with its branch's reads unfinished/);
  });

  it("runs no squash's ancestry read through a link planted as the branch's tip read exits", async () => {
    const s = scene("sweep-at-squash");
    git(s.repo, "merge", "-q", "--squash", s.branch);
    git(s.repo, "commit", "-q", "-m", "squash");
    dbMod
      .db()
      .prepare(
        `UPDATE runs SET landed_at = ?, landed_into = 'main', landed_strategy = 'squash',
                         landed_tip = ?, landed_commit = ? WHERE id = ?`,
      )
      .run(Date.now(), tipOf(s.repo, s.branch), tipOf(s.repo, "main"), s.runId);
    const p = atRepo(s);
    watch = { ...p, atExitOf: theTipReadIn(s) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 0);
    // `isLandedTip`'s `merge-base --is-ancestor <squash> refs/heads/main` is the
    // read that follows, and only its own ask stands between it and the copy.
    assert.deepEqual(through, []);
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was removed");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*was kept with its branch's reads unfinished/);
  });

  it("prunes nothing through a link planted as the checkout's removal exits", async () => {
    const s = landedScene("sweep-at-remove");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theRemovalIn(s.repo) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 1, "the removal ran in the real repository, before the link");
    assert.deepEqual(through, []);
    assert.ok(!fs.existsSync(s.slot), "the checkout the run left was not removed");
    assert.ok(!slotListedBy(p.aside, s.slot), "skipping the prune left a stale registration in the real repository");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*registry was not pruned/);
  });

  it("asks again before each repository's prune, not once before the first", async () => {
    const first = landedScene("sweep-first");
    const second = landedScene("sweep-second");
    // The sweep takes candidates newest first and prunes in the order it removed.
    const stamp = dbMod.db().prepare("UPDATE runs SET created_at = ? WHERE id = ?");
    stamp.run(2_000, first.runId);
    stamp.run(1_000, second.runId);
    const p = atRepo(second);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === first.repo && args.includes("worktree") && args.includes("prune"),
    };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted while the first repository was pruned");
    assert.equal(swept.removed, 2);
    assert.deepEqual(through, []);
    assert.match(warnings.join("\n"), /sweep-second is no longer the folder it recorded.*registry was not pruned/);
  });

  const theLastReadIn = (s: Scene) => (args: string[], cwd: string) => cwd === s.repo && args.includes("rev-list");

  it("runs no probe step or removal through a link planted at the root as the removal's first probe step exits", async () => {
    const s = landedScene("sweep-at-remove-probe");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theLastReadIn(s)) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 0);
    // The probe's `config` read ran in the copy, and the refusal that followed
    // was the probe's own and said nothing.
    assert.deepEqual(through, []);
    assert.ok(fs.existsSync(path.join(s.slot, "shared.txt")), "the checkout was removed");
    assert.ok(slotListedBy(p.target, s.slot), "the copy's registry lost the checkout");
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*was not removed/);
  });

  it("runs no probe step or prune through a link planted at the root as the prune's first probe step exits", async () => {
    const s = landedScene("sweep-at-prune-probe");
    const p = atRepo(s);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theRemovalIn(s.repo)) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.equal(swept.removed, 1, "the removal ran in the real repository, before the link");
    assert.deepEqual(through, []);
    assert.match(warnings.join("\n"), /no longer the folder it recorded.*registry was not pruned/);
  });

  it("hands git no link planted at the slot as the removal's first probe step exits", async () => {
    const s = landedScene("sweep-slot-at-probe");
    const p = atSlotToOutside(s, "sweep-slot-at-probe");
    // The slot is the probe's second site, and its location is first read when
    // the probe reaches it, which is after this plant.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theLastReadIn(s)) };

    const swept = await retention.sweepCheckouts(sweptAt());

    assert.ok(isPlanted(p), "the link was planted");
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(swept.removed, 0);
    assert.deepEqual(through, []);
    assert.ok(slotListedBy(s.repo, s.slot), "the checkout's registration was removed");
  });
});
