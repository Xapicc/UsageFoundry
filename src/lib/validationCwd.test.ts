import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import type { Task } from "./tasks";

/**
 * Where a completion check's validator is started.
 *
 * It was handed `runs.worktree_path` as stored, with no check at all, so the
 * billed child in plan mode read whatever stood at that path as the context for
 * judging this run's diff: a symbolic link planted at the slot by anything that
 * can write the store put its cwd wherever the link pointed, and a slot handed
 * to a later run put it in that run's checkout of another branch (board task
 * b0f8fb46). The diff itself is read from the repository, so the verdict's
 * input was right and everything around it was not, and nothing anywhere says
 * where a validator ran. `startAssist` is replaced for these cases to record
 * what it was handed and start nothing, since the cwd is decided before it.
 *
 * Its own file, with `DATA_DIR` named before the first require, for
 * `loopMergeOwnership.test.ts`'s reason.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-validation-cwd-")));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// `planUsage` looks for an OAuth token here, and a unit test must not send a
// request on the operator's own credential.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
// A path that cannot be executed rather than a real, billed CLI, should a
// change ever let a case reach a spawn.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

// `require`, not `import`: imports are hoisted above the environment above, and
// these modules read `WORKSPACE_ROOTS` and `DATA_DIR` once at load.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);
const { saveSettings } = require("./settings") as typeof import("./settings");
const tasks = require("./tasks") as typeof import("./tasks");
const validation = require("./validation") as typeof import("./validation");
const review = require("./review") as typeof import("./review");
const orchestrator = require("./orchestrator") as typeof import("./orchestrator");
const { db } = require("./db") as typeof import("./db");

saveSettings({ validateTaskCompletion: true, maxConcurrentRuns: 0 });

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const store = path.join(ws, ".uf-worktrees");

function fixtureGit(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/** A repository whose run branch carries one commit, so the check has a diff. */
function repoWithRunBranch(name: string) {
  const branch = `uf/${name}`;
  const repo = path.join(ws, name);
  fs.mkdirSync(repo, { recursive: true });
  fixtureGit(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "seed"]);
  const base = fixtureGit(repo, ["rev-parse", "main"]);
  fixtureGit(repo, ["checkout", "-q", "-b", branch]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  fixtureGit(repo, ["commit", "-q", "-am", "the task's change"]);
  fixtureGit(repo, ["checkout", "-q", "main"]);
  return { repo, branch, base };
}

/** A completed isolated run recorded at `slot`, holding a claimed task. */
function completedRunAt(name: string, repo: string, branch: string, base: string, slot: string) {
  const runId = `cwd-${name}`;
  db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, work_dir, isolation, repo_root, worktree_path,
                         worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'change a', 'completed', '{"maxIterations":1}', 1, 1, ?, ?, ?,
               'worktree', ?, ?, ?, ?, 'main')`,
    )
    .run(runId, repo, Date.now(), Date.now(), slot, repo, slot, branch, base);
  const parsed = tasks.normalizeTaskInput(
    { title: `change a.txt (${name})`, body: "change a.txt" },
    { origin: "operator", createdByRunId: null },
  );
  if (!parsed.ok) throw new Error(`fixture refused at the door: ${parsed.error}`);
  const created = tasks.createTask(parsed.value);
  if (!created.ok) throw new Error(`fixture refused by the store: ${created.error}`);
  const claimed = tasks.updateTask(created.task.id, { status: "claimed" }, { kind: "run", runId });
  if (!claimed.ok) throw new Error(`fixture claim refused: ${claimed.error}`);
  return { runId, task: claimed.task };
}

/** `complete_task` as a run calls it, and every cwd `startAssist` was handed. */
async function cwdsHandedOn(t: TestContext, runId: string, task: Task): Promise<string[]> {
  const handed: string[] = [];
  t.mock.method(review, "startAssist", (req: Parameters<typeof review.startAssist>[0]) => {
    handed.push(req.cwd);
    return { ok: false as const, reason: "not started by this test" };
  });
  await validation.completeTaskWithValidation(task.id, runId);
  return handed;
}

describe("the directory a completion check's validator is started in", () => {
  it("is not a link planted at the run's slot, even to a checkout of its own branch", async (t) => {
    const { repo, branch, base } = repoWithRunBranch("linked");
    const elsewhere = path.join(store, "linked-elsewhere");
    fixtureGit(repo, ["worktree", "add", "-q", elsewhere, branch]);
    const slot = path.join(store, "linked-slot");
    fs.symlinkSync(elsewhere, slot);
    const { runId, task } = completedRunAt("linked", repo, branch, base, slot);

    const handed = await cwdsHandedOn(t, runId, task);

    assert.deepEqual(handed, [repo], "the validator was not started in the repository");
  });

  it("is not a slot a later run has taken for another branch", async (t) => {
    const { repo, branch, base } = repoWithRunBranch("reused");
    fixtureGit(repo, ["branch", "uf/later-run", "main"]);
    const slot = path.join(store, "reused-slot");
    fixtureGit(repo, ["worktree", "add", "-q", slot, "uf/later-run"]);
    const { runId, task } = completedRunAt("reused", repo, branch, base, slot);

    const handed = await cwdsHandedOn(t, runId, task);

    assert.deepEqual(handed, [repo], "the validator was started in another run's checkout");
  });

  it("is the run's own slot while that still holds its branch", async (t) => {
    const { repo, branch, base } = repoWithRunBranch("own");
    const slot = path.join(store, "own-slot");
    fixtureGit(repo, ["worktree", "add", "-q", slot, branch]);
    const { runId, task } = completedRunAt("own", repo, branch, base, slot);

    const handed = await cwdsHandedOn(t, runId, task);

    assert.deepEqual(handed, [slot]);
  });
});

/**
 * The operator's own repository root and folder, which are not a slot.
 *
 * Both were proved inside the mount when the run was created, and `assistCwd`
 * then read them with `existsSync`, which follows a link: one planted at
 * either since (by a chat turn, or a run with isolation off on the mount root)
 * became the validator's cwd, and so what it may read (board task 962b02df).
 * The diff is read before the cwd and proves the repository root itself, so
 * the root is replaced in `assistRefusal`, the one call between the two; the
 * guard is that the replacement happened at all, since a diff that read
 * nothing never gets that far. The link's target is another repository inside
 * the mount, which passes the containment check and fails only the realpath's
 * equality with the stored path.
 */
describe("the directory a completion check's validator is started in, past the slot", () => {
  it("is not a link planted at the repository root once the run's slot is gone", async (t) => {
    const { repo, branch, base } = repoWithRunBranch("root-linked");
    const { repo: target } = repoWithRunBranch("root-linked-target");
    const slot = path.join(store, "root-linked-slot-removed");
    const { runId, task } = completedRunAt("root-linked", repo, branch, base, slot);
    let swapped = false;
    t.mock.method(review, "assistRefusal", async () => {
      fs.renameSync(repo, `${repo}-aside`);
      fs.symlinkSync(target, repo);
      swapped = true;
      return null;
    });

    const handed = await cwdsHandedOn(t, runId, task);

    assert.equal(swapped, true, "the repository was never replaced, so this proves nothing");
    assert.deepEqual(handed, [], "the validator was started through the link at the repository root");
  });

  it("is still the repository root once the run's slot is gone and nothing was planted", async (t) => {
    const { repo, branch, base } = repoWithRunBranch("root-plain");
    const slot = path.join(store, "root-plain-slot-removed");
    const { runId, task } = completedRunAt("root-plain", repo, branch, base, slot);

    const handed = await cwdsHandedOn(t, runId, task);

    assert.deepEqual(handed, [repo]);
  });

  it("is not a link planted at the folder of a run with isolation off, asked directly", async () => {
    // No door reaches this today — the check skips a shared folder
    // (`validationSkipReason`) and a review refuses a diff with no files, which
    // a folder's always is — so `assistCwd` is asked as they would ask it. Its
    // `own` is the folder, with no slot or branch to hold it to.
    const { repo } = repoWithRunBranch("off-linked");
    const { repo: target } = repoWithRunBranch("off-linked-target");
    const runId = "cwd-off-linked";
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root)
         VALUES (?, ?, 'change a', 'completed', '{"maxIterations":1}', 1, 1, ?, ?, 'none', ?)`,
      )
      .run(runId, repo, Date.now(), Date.now(), repo);
    const run = orchestrator.getRun(runId)!;
    assert.equal(await review.assistCwd(run, run.folder), repo, "the folder was refused before any link");
    fs.renameSync(repo, `${repo}-aside`);
    fs.symlinkSync(target, repo);

    assert.equal(await review.assistCwd(run, run.folder), null);
  });
});
