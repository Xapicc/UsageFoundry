import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

/**
 * Send back hands the board's tasks to the fix run it starts.
 *
 * The first send-back on this install started a fix run linked to no task
 * while the rejected run still held it, so the fix run could neither claim the
 * task nor close it, and ended `needs-review` having done the work. Nothing
 * threw. So this drives `sendBack` against a real repository and database and
 * asks the board afterwards — the claim happens inside `createRun`, which is
 * the wiring no unit test of `rejectedWorkReopen` sees.
 *
 * Runs are held in the queue (`maxConcurrentRuns: 0`), so no agent is spawned;
 * the fix run's start-time claim is then asked directly, which is the call
 * `startRun` makes first.
 *
 * Its own file with `DATA_DIR` named before the first import, for
 * `loopMergeOwnership.test.ts`' reason.
 */

let certifying: typeof import("./certifyingReview");
let dbMod: typeof import("./db");
let tasks: typeof import("./tasks");
let orchestrator: typeof import("./orchestrator");
let root: string;
let mainTip: string;

const MOUNT_DIR = "send-back-mount";
const BRANCH = "uf/repo-sendback-1a2b3c4d";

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
  }).trim();

const repoRoot = () => path.join(root, MOUNT_DIR, "repo");

function commitOnBranch(name: string): string {
  git(repoRoot(), "switch", "-q", BRANCH);
  fs.writeFileSync(path.join(repoRoot(), name), `${name}\n`);
  git(repoRoot(), "add", "-A");
  git(repoRoot(), "commit", "-q", "-m", name);
  const tip = git(repoRoot(), "rev-parse", "HEAD");
  git(repoRoot(), "switch", "-q", "main");
  return tip;
}

function insertRun(
  id: string,
  provider: string,
  opts: { origin?: string; continuesRun?: string; createdAt?: number } = {},
): void {
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
         created_at, isolation, worktree_branch, worktree_base, worktree_base_branch,
         repo_root, provider, origin, continues_run)
       VALUES (?, ?, 'Do the task.', 'completed', '{}', 1, 1, ?, 'worktree', ?, ?, 'main', ?, ?, ?, ?)`,
    )
    .run(
      id,
      repoRoot(),
      opts.createdAt ?? Date.now(),
      BRANCH,
      mainTip,
      repoRoot(),
      provider,
      opts.origin ?? "form",
      opts.continuesRun ?? null,
    );
}

function insertRejection(runId: string, headSha: string): string {
  const id = `rev-${runId}`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO run_reviews (id, run_id, kind, created_at, finished_at, status, model,
         text, verdict, head_sha)
       VALUES (?, ?, 'review', ?, ?, 'completed', NULL, '## Risks\nIt is wrong.\n\n## Verdict\nREJECT', 'reject', ?)`,
    )
    .run(id, runId, Date.now(), Date.now(), headSha);
  return id;
}

function linkTask(runId: string, taskId: string): void {
  dbMod
    .db()
    .prepare("INSERT INTO run_tasks (run_id, task_id, position, claim_asked) VALUES (?, ?, 0, 1)")
    .run(runId, taskId);
}

function newTask(title: string): string {
  const created = tasks.createTask({
    title,
    body: "brief",
    priority: "normal",
    origin: "operator",
    mountId: null,
    folder: null,
    createdByRunId: null,
    parentTaskId: null,
    operatorOnly: false,
  });
  assert.ok(created.ok, JSON.stringify(created));
  return created.task.id;
}

function claimFor(taskId: string, runId: string): void {
  const claimed = tasks.updateTask(taskId, { status: "claimed" }, { kind: "run", runId });
  assert.ok(claimed.ok, JSON.stringify(claimed));
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-send-back-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, MOUNT_DIR);
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  fs.mkdirSync(repoRoot(), { recursive: true });
  git(repoRoot(), "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoRoot(), "a.txt"), "one\n");
  git(repoRoot(), "add", "-A");
  git(repoRoot(), "commit", "-q", "-m", "first");
  mainTip = git(repoRoot(), "rev-parse", "HEAD");
  git(repoRoot(), "branch", BRANCH);

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  dbMod = await import("./db");
  tasks = await import("./tasks");
  orchestrator = await import("./orchestrator");
  certifying = await import("./certifyingReview");
  const settings = await import("./settings");
  settings.saveSettings({ maxConcurrentRuns: 0, localFixRounds: 3 });
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const table of ["run_reviews", "run_tasks", "run_deps", "task_comments", "tasks", "runs"]) {
    dbMod.db().prepare(`DELETE FROM ${table}`).run();
  }
});

/**
 * A branch a local model wrote on, carried on and rejected under a Claude run
 * — the Claude run is the one sent back, so no local sign-in is needed, and
 * the branch is still one that needs certifying.
 */
function rejectedBranch(owner: string, opts: { origin?: string; continuesRun?: string } = {}) {
  insertRun(`local-${owner}`, "local", { createdAt: Date.now() - 10_000 });
  insertRun(owner, "claude", opts);
  const tip = commitOnBranch(`${owner}.txt`);
  return insertRejection(owner, tip);
}

describe("Send back and the board", () => {
  it("hands the task the rejected run held to the fix run, which claims it", async () => {
    const review = rejectedBranch("rejected-1");
    const task = newTask("Fix the widget");
    linkTask("rejected-1", task);
    claimFor(task, "rejected-1");

    const sent = await certifying.sendBack("rejected-1", review);
    assert.ok(sent.ok, JSON.stringify(sent));

    assert.equal(tasks.getTask(task)?.status, "open", "reopened before the fix run starts");
    assert.deepEqual(tasks.tasksLinkedToRun(sent.runId).map((t) => t.id), [task]);

    orchestrator.claimTasksForRun(sent.runId);
    assert.equal(tasks.getTask(task)?.claimedByRunId, sent.runId);
  });

  it("hands over a task the rejected run had closed as done", async () => {
    const review = rejectedBranch("rejected-2");
    const task = newTask("Closed too early");
    linkTask("rejected-2", task);
    claimFor(task, "rejected-2");
    assert.ok(tasks.updateTask(task, { status: "done" }, { kind: "run", runId: "rejected-2" }).ok);

    const sent = await certifying.sendBack("rejected-2", review);
    assert.ok(sent.ok, JSON.stringify(sent));
    orchestrator.claimTasksForRun(sent.runId);
    assert.equal(tasks.getTask(task)?.status, "claimed");
    assert.equal(tasks.getTask(task)?.claimedByRunId, sent.runId);
  });

  // The shape the first send-back left behind: a fix run linked to nothing,
  // ended, with the task still held by the run before it.
  it("finds the task through the chain when the run sent back holds no link", async () => {
    insertRun("origin-3", "local", { createdAt: Date.now() - 20_000 });
    const task = newTask("Held two links back");
    linkTask("origin-3", task);
    claimFor(task, "origin-3");
    insertRun("fix-3", "local", { origin: "review-fix", continuesRun: "origin-3" });
    const review = insertRejection("fix-3", commitOnBranch("fix-3.txt"));
    const signIn = await import("./localProvider");
    signIn.saveLocalSignIn({
      baseUrl: "http://127.0.0.1:9",
      token: null,
      model: "local-model",
      contextTokens: null,
      resolvesToolReferences: false,
    });

    const sent = await certifying.sendBack("fix-3", review);
    assert.ok(sent.ok, JSON.stringify(sent));
    orchestrator.claimTasksForRun(sent.runId);
    assert.equal(tasks.getTask(task)?.claimedByRunId, sent.runId);
  });

  it("leaves a task another run holds where it is, and says so on the task", async () => {
    const review = rejectedBranch("rejected-4");
    const task = newTask("Someone else's");
    linkTask("rejected-4", task);
    insertRun("elsewhere-4", "claude");
    claimFor(task, "elsewhere-4");

    const sent = await certifying.sendBack("rejected-4", review);
    assert.ok(sent.ok, JSON.stringify(sent));
    orchestrator.claimTasksForRun(sent.runId);
    assert.equal(tasks.getTask(task)?.claimedByRunId, "elsewhere-4");
    const notes = dbMod
      .db()
      .prepare("SELECT body FROM task_comments WHERE task_id = ?")
      .all(task) as { body: string }[];
    assert.match(notes.map((n) => n.body).join("\n"), /left claimed because another run holds it/);
  });
});
