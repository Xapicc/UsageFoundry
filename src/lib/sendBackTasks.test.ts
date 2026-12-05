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

/**
 * The automatic half of Send back: a rejection settles, and the fix run starts
 * without a press while the branch has automatic rounds left, then stops for
 * the rounds kept for a person. `autoSendBack` is the wiring no unit test of
 * `autoSendBackSkip` sees: that it reaches the button's own `sendBack`, and
 * that it does not reach it once the automatic rounds are spent.
 */
describe("automatic send-back", () => {
  before(async () => {
    const settings = await import("./settings");
    settings.saveSettings({ maxConcurrentRuns: 0, localFixRounds: 3, localAutoFixRounds: 2 });
  });
  after(async () => {
    const settings = await import("./settings");
    settings.saveSettings({ maxConcurrentRuns: 0, localFixRounds: 3, localAutoFixRounds: null });
  });

  const fixRunOf = (runId: string) =>
    dbMod.db().prepare("SELECT id, origin FROM runs WHERE continues_run = ?").get(runId) as
      | { id: string; origin: string }
      | undefined;
  const logOf = (runId: string) =>
    (dbMod.db().prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log'").all(runId) as { payload: string }[])
      .map((r) => String((JSON.parse(r.payload) as { message?: string }).message ?? ""))
      .join("\n");
  const settle = async (until: () => boolean) => {
    const deadline = Date.now() + 3_000;
    while (!until() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  };

  it("starts the fix run on its own for a rejection with automatic rounds left", async () => {
    const review = rejectedBranch("auto-1");
    certifying.autoSendBack("auto-1", review);
    await settle(() => fixRunOf("auto-1") !== undefined);
    assert.equal(fixRunOf("auto-1")?.origin, "review-fix");
    assert.match(logOf("auto-1"), /Sent back automatically for fix round 1 of 3/);
  });

  it("keeps the round past the automatic ones for a press, and the press still works", async () => {
    insertRun("local-auto-2", "local", { createdAt: Date.now() - 30_000 });
    insertRun("auto-2a", "claude", { createdAt: Date.now() - 20_000 });
    insertRun("auto-2b", "claude", { origin: "review-fix", continuesRun: "auto-2a", createdAt: Date.now() - 10_000 });
    insertRun("auto-2c", "claude", { origin: "review-fix", continuesRun: "auto-2b" });
    const review = insertRejection("auto-2c", commitOnBranch("auto-2c.txt"));

    certifying.autoSendBack("auto-2c", review);
    await settle(() => /automatic fix rounds/.test(logOf("auto-2c")));
    assert.equal(fixRunOf("auto-2c"), undefined, "the third round was taken without a press");
    assert.match(logOf("auto-2c"), /had its 2 automatic fix rounds; 1 more can be sent back from the review card/);

    const pressed = await certifying.sendBack("auto-2c", review);
    assert.ok(pressed.ok, JSON.stringify(pressed));
  });

  it("sends back nothing for a review that did not reject", async () => {
    const review = rejectedBranch("auto-3");
    dbMod.db().prepare("UPDATE run_reviews SET verdict = 'approve' WHERE id = ?").run(review);
    certifying.autoSendBack("auto-3", review);
    // Nothing is waited *for* here: the skip for a review that did not reject is
    // `quiet` and has no await before its return, so `autoSendBack` has already
    // decided by the time it gives the caller back, and the correct path writes
    // nothing at all. The window is for the wrong one — a skip that did not fire
    // awaits `sendBack`, and the fix run's row lands some ticks after that — so
    // the absence can only be waited out, not awaited.
    //
    // 200 ms because of what that wrong path costs, not because of any timer: it
    // is one `git` child (`branchTip`, inside `sendBackOffer`) and then an insert
    // with nothing awaited from it to `createRun`, so no production timer is in
    // the wait. A single `git` child in this container is single-digit
    // milliseconds — 0.8 ms for a bare `git status`, timed by hand on 2026-12-05,
    // and 4.5 ms for a whole scene's `init`/`add`/`commit` in the pass that moved
    // scenes onto `seedScene` — so the window is tens of children wide. That is
    // the slack a loaded container needs to schedule a spawn and read its exit,
    // not a measured duration: shorter would be timing the machine, and there is
    // nothing to poll either way, since the assertion is that the row never
    // appears. It is the figure `assistCredentialSpawn.test.ts` gives for a write
    // landing a tick after the event that caused it.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fixRunOf("auto-3"), undefined);
  });
});

/**
 * What `GET /api/runs` reads to group fix rounds and fill its Review column,
 * for a page at a time.
 *
 * The decision is `localCertification.test.ts`'; this is the two queries under
 * it, each wrong without a sign: a chain walked only through links that are on
 * the page reads a third attempt as a first and files it under the wrong run,
 * and "the newest row" read without its kind is a conflict resolution's null
 * verdict drawn as the review's.
 */
describe("the runs list's reading of a page of runs", () => {
  function insertAssist(id: string, runId: string, kind: string, verdict: string | null, createdAt: number): void {
    dbMod
      .db()
      .prepare(
        `INSERT INTO run_reviews (id, run_id, kind, created_at, finished_at, status, verdict, head_sha)
         VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)`,
      )
      .run(id, runId, kind, createdAt, createdAt, verdict, mainTip);
  }

  const pageOf = (...ids: string[]) =>
    certifying.localReviewsOf(ids.map((id) => orchestrator.getRun(id)!));
  const chainsOf = (...ids: string[]) =>
    certifying.fixChainsOf(ids.map((id) => orchestrator.getRun(id)!));

  it("places a fix round under the run its chain began with, through links off the page, on any provider", () => {
    insertRun("first", "local", { createdAt: 1 });
    insertRun("fix-1", "local", { origin: "review-fix", continuesRun: "first", createdAt: 2 });
    insertRun("fix-2", "local", { origin: "review-fix", continuesRun: "fix-1", createdAt: 3 });
    insertRun("by-claude", "claude", { createdAt: 4 });
    insertRun("claude-fix", "claude", { origin: "review-fix", continuesRun: "by-claude", createdAt: 5 });

    const page = chainsOf("fix-2", "claude-fix", "first");
    assert.deepEqual(page.get("fix-2"), { rootId: "first", round: 2 });
    assert.deepEqual(page.get("claude-fix"), { rootId: "by-claude", round: 1 });
    assert.equal(page.has("first"), false);
  });

  it("keeps the original's id for rounds whose original is gone", () => {
    insertRun("orphan-1", "local", { origin: "review-fix", continuesRun: "deleted", createdAt: 1 });
    insertRun("orphan-2", "local", { origin: "review-fix", continuesRun: "orphan-1", createdAt: 2 });

    const page = chainsOf("orphan-2", "orphan-1");
    assert.deepEqual(page.get("orphan-2"), { rootId: "deleted", round: 2 });
    assert.deepEqual(page.get("orphan-1"), { rootId: "deleted", round: 1 });
  });

  it("reads each run's newest review, and never an assist of another kind", () => {
    insertRun("twice", "local");
    insertAssist("twice-1", "twice", "review", "approve", 1_000);
    insertAssist("twice-2", "twice", "review", "reject", 2_000);
    insertAssist("twice-3", "twice", "resolve", null, 3_000);
    insertRun("never", "local");

    const page = pageOf("twice", "never");
    assert.equal(page.get("twice")?.outcome, "rejected");
    assert.equal(page.get("never")?.outcome, "unreviewed");
  });
});
