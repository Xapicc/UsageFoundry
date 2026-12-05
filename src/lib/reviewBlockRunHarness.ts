import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { assertEntered, type ShortenedSleep, shortenSleep } from "./timerHarness";

/**
 * What `reviewBlockRun.test.ts`, `reviewBlockGuards.test.ts` and
 * `reviewBlockVerifyFirst.test.ts` drive a review block on: a database, a
 * repository with finished branches and a stand-in for `claude`, built by the
 * `before` that importing this module registers in the importing file's process.
 * `reviewBlockRun.test.ts`' docblock says what that buys and why.
 *
 * One harness under three files because `node --test` runs a file's top-level
 * tests one after another and up to one file per core at once: as one file
 * these suites took 76 s, and the whole suite's 82 s was spent waiting on them
 * (measured 2026-12-04).
 */
export let workflows: typeof import("./workflows");
export let dbMod: typeof import("./db");
export let installBudget: typeof import("./installBudget");
export let orch: typeof import("./orchestrator");
export let landGate: typeof import("./landGate");
export let reviewMod: typeof import("./review");
export let root: string;
export let base: string;

/** How long the stub takes over a `SLOW-ONE` brief: long enough to halt inside. */
export const SLOW_REVIEW_MS = 3_000;

/** Written beside the stub, it ends every `HELD-ONE` review at its next look. */
export const HELD_RELEASE_FILE = "release-held";

/**
 * How long a `HELD-ONE` stub outlives a test process that never released it,
 * before it exits without an answer. Past every deadline of the case that holds
 * one (two `until`s of 20 s and a `settledWithin` of 30 s), so no run of that
 * case that is still going can meet it: the case decides when the review ends,
 * and this only keeps a killed run from leaving a stub polling for ever.
 */
const HELD_ORPHAN_MS = 120_000;

/**
 * What a snapshot read does for the case running now. Fields of one object
 * rather than two `let`s because the cases that set them are in other files,
 * and an imported binding cannot be assigned to.
 */
export const snapshotHooks: {
  /**
   * What the next snapshot read does once it returns, or null.
   *
   * Answers true when it acted, and stays armed until it does. A snapshot is the
   * one `await` both the review block's door and `startReview`'s own refusal
   * check make, so this is where an operator's Stop lands on a slow read.
   */
  during: (() => boolean) | null;

  /**
   * While set, every snapshot read waits for a second reader before it returns,
   * or `MEETING_MS`, whichever comes first.
   *
   * It holds two reviews that are in flight together at the same await, which is
   * the whole of what a review door's race needs: the case that sets it fails on
   * the pair arriving and not on the machine being busy. Where a door keeps the
   * second reader out until the first has left, the first waits alone for the
   * timeout and nothing else changes.
   */
  meeting: Array<() => void> | null;
} = { during: null, meeting: null };
let meetingTimer: NodeJS.Timeout | undefined;
const MEETING_MS = 100;

function meetAtSnapshot(): Promise<void> {
  return new Promise((resolve) => {
    const meeting = snapshotHooks.meeting;
    if (!meeting) return resolve();
    const release = () => {
      clearTimeout(meetingTimer);
      meetingTimer = undefined;
      meeting.splice(0).forEach((waiting) => waiting());
    };
    meeting.push(resolve);
    if (meeting.length >= 2) release();
    else meetingTimer ??= setTimeout(release, MEETING_MS);
  });
}

/**
 * The shortened review-block poll, `workflows.ts`'s `pause()`: its `entered`
 * counts how often a wait has gone round, which a case can wait on in place of a clock.
 */
export let reviewPoll: ShortenedSleep;
const pollSleeps: ShortenedSleep[] = [];

/**
 * Re-time the review block's poll for a case whose premise is that the poll is
 * still asleep when something lands (a halt just after a review ends), which a
 * 20 ms poll cannot promise. The counter carries on from where it was, so the
 * `after` check on it still sees every earlier entry.
 */
export function retuneReviewPoll(to: number): void {
  const carried = reviewPoll.entered;
  reviewPoll.restore();
  pollSleeps.splice(pollSleeps.indexOf(reviewPoll), 1);
  reviewPoll = shortenSleep({ ms: 2_000, calledBy: "pause" }, to);
  reviewPoll.entered = carried;
  pollSleeps.push(reviewPoll);
}

export const MOUNT_DIR = "review-block-mount";
export const INSTANCE = "inst-review-1";
export const TASK = "task-hard-one";
export const DONE_TASK = "task-closed-by-bad";
export const OTHERS_TASK = "task-closed-by-other";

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
  }).trim();

export const repoRoot = () => path.join(root, MOUNT_DIR, "repo");

function branchWithCommit(branch: string, file: string): void {
  git(repoRoot(), "switch", "-q", "-c", branch);
  fs.writeFileSync(path.join(repoRoot(), file), `${file}\n`);
  git(repoRoot(), "add", file);
  git(repoRoot(), "commit", "-q", "-m", file);
  git(repoRoot(), "switch", "-q", "main");
}

/**
 * `promise`, or a failure naming `what` once `ms` have passed without it
 * settling.
 *
 * `startReviewBlock` waits on its reviews through `pause()`, an unref'd timer —
 * deliberately, so a poll never keeps a server that is shutting down alive —
 * and in the app the HTTP server is what holds the event loop open meanwhile.
 * Here nothing does once the stub reviewers have exited, so the loop drained
 * mid-poll with both reviews already written, and `node:test` cancelled the
 * case as "Promise resolution is still pending" every time it ran. This timer
 * is the ref'd handle standing in for the server, and it rejects rather than
 * only holding on, so a review row really stranded `running` fails here by name
 * instead of hanging the suite.
 */
export function settledWithin<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} had not settled after ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function writeStub(dir: string): string {
  const stub = path.join(dir, "claude-reviewer-stub.js");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
const RELEASE_FILE = "${HELD_RELEASE_FILE}";
const args = process.argv.slice(2);
// A review's prompt is on stdin: see AssistRequest.promptOnStdin.
const prompt = args.includes("--") ? args[args.indexOf("--") + 1] : require("node:fs").readFileSync(0, "utf8");
// What each reviewer was shown, for the cases that assert on the brief.
require("node:fs").appendFileSync(require("node:path").join(__dirname, "prompts.jsonl"), JSON.stringify(prompt) + "\\n");
const verdict = prompt.includes("APPROVE-ME") ? "APPROVE" : "REJECT";
const asksForVerdict = prompt.includes("## Verdict");
const result = "## Summary\\nRead it.\\n\\n## Look at this first\\nsrc\\n\\n## Risks\\nnone\\n" +
  (asksForVerdict ? "\\n## Verdict\\n" + verdict + "\\n" : "");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
const report = () => process.stdout.write(JSON.stringify({
  type: "result", subtype: "success", is_error: false, result,
  total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 },
}) + "\\n");
if (!prompt.includes("HELD-ONE")) setTimeout(report, prompt.includes("SLOW-ONE") ? ${SLOW_REVIEW_MS} : 0);
else {
  // No clock of its own: it ends when the case writes the release file, so the
  // case that waits for a review to end decides when that is.
  const started = Date.now();
  const poll = setInterval(() => {
    if (require("node:fs").existsSync(require("node:path").join(__dirname, RELEASE_FILE))) {
      clearInterval(poll);
      report();
    } else if (Date.now() - started > ${HELD_ORPHAN_MS}) process.exit(1);
  }, 20);
}
`,
    { mode: 0o755 },
  );
  return stub;
}

before(async () => {
  // The poll these cases wait out is 2 s in the app (`MERGE_POLL_MS`). Most
  // cases here end on one or more of them and assert nothing about the length;
  // a few never reach it (a status verdict, a limit already spent), and the one
  // whose premise is the real length puts it back with `retuneReviewPoll`.
  pollSleeps.push((reviewPoll = shortenSleep({ ms: 2_000, calledBy: "pause" })));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-review-block-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, MOUNT_DIR);
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = writeStub(root);

  fs.mkdirSync(repoRoot(), { recursive: true });
  git(repoRoot(), "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoRoot(), "a.txt"), "one\n");
  git(repoRoot(), "add", "-A");
  git(repoRoot(), "commit", "-q", "-m", "first");
  base = git(repoRoot(), "rev-parse", "HEAD");
  branchWithCommit("uf/repo-good", "good.txt");
  branchWithCommit("uf/repo-bad", "bad.txt");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  dbMod = await import("./db");
  workflows = await import("./workflows");
  installBudget = await import("./installBudget");
  orch = await import("./orchestrator");
  landGate = await import("./landGate");
  reviewMod = await import("./review");
  const settings = await import("./settings");
  // No network here, and a fix run is held in the queue rather than spawned:
  // what the cases below ask is whether one is *created*. A concurrency cap of
  // none rather than the hold on new work, which a review block reads too and
  // would keep these reviews from running at all.
  settings.saveSettings({ planUsageFromApi: false, maxConcurrentRuns: 0 });

  // Replaced on the module object, `scheduleFire.test.ts`' way: `review.ts`
  // and `workflows.ts` both call it through that object under the test
  // build's CommonJS emit.
  const realSnapshot = orch.currentSnapshot;
  (orch as { currentSnapshot: unknown }).currentSnapshot = async () => {
    const snapshot = await realSnapshot();
    if (snapshotHooks.during?.()) snapshotHooks.during = null;
    await meetAtSnapshot();
    return snapshot;
  };
  const db = dbMod.db();

  const insertRun = db.prepare(
    `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
       created_at, isolation, worktree_branch, worktree_base, worktree_base_branch,
       repo_root, provider)
     VALUES (?, ?, ?, 'completed', '{}', 1, 1, ?, 'worktree', ?, ?, 'main', ?, 'local')`,
  );
  insertRun.run("run-good", repoRoot(), "Do it. APPROVE-ME", Date.now(), "uf/repo-good", base, repoRoot());
  insertRun.run("run-bad", repoRoot(), "Do it badly.", Date.now(), "uf/repo-bad", base, repoRoot());

  // One task the rejected run still holds, one it closed as done, and one
  // another run closed: the first two come back open, the third is left.
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id,
       completed_by_run_id, closed_at, created_at, updated_at)
     VALUES (?, ?, 'brief', ?, 'normal', 'operator', ?, ?, ?, 0, 0)`,
  );
  insertTask.run(TASK, "The hard one", "claimed", "run-bad", null, null);
  insertTask.run(DONE_TASK, "The one it closed", "done", null, "run-bad", 1);
  insertTask.run(OTHERS_TASK, "Someone else's", "done", null, "run-other", 1);
  const link = db.prepare("INSERT INTO run_tasks (run_id, task_id, position) VALUES ('run-bad', ?, ?)");
  link.run(TASK, 0);
  link.run(DONE_TASK, 1);
  link.run(OTHERS_TASK, 2);

  const node = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id === "r" ? "Review" : "Land",
    kind,
    templateId: null,
    mountId: "",
    folder: "",
    task: "",
    promptOverride: null,
    agentId: null,
    fanOut: null,
    mergeStrategy: kind === "merge" ? "merge" : null,
    mergeAutoResolve: false,
    maxPasses: null,
    maxLoopCostUSD: null,
    stopWhenTasks: null,
    bodyNodeIds: [],
    provider: null,
    fixRounds: kind === "review" ? 0 : null,
    ...extra,
  });
  const graph = JSON.stringify({
    nodes: [node("r", "review"), node("m", "merge")],
    edges: [{ from: "r", to: "m", edge: "on-success", continueBranch: false }],
  });
  db.prepare(
    "INSERT INTO workflows (id, name, graph, created_at, updated_at) VALUES ('wf-1', 'Reviewed', ?, 0, 0)",
  ).run(graph);
  db.prepare(
    `INSERT INTO workflow_instances (id, workflow_id, workflow_name, graph, created_at, status)
     VALUES (?, 'wf-1', 'Reviewed', ?, 0, 'started')`,
  ).run(INSTANCE, graph);
  db.prepare(
    `INSERT INTO workflow_instance_blocks (instance_id, node_id, node_name, position, kind, status)
     VALUES (?, 'r', 'Review', 0, 'review', 'thinking')`,
  ).run(INSTANCE);
});

after(() => {
  for (const sleep of pollSleeps.splice(0)) sleep.restore();
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});
after(() => assertEntered(reviewPoll, "workflows.ts's pause() (MERGE_POLL_MS, 2 s)"));

/* ------------------------------------------------------------------ */
/* A review block under a halt and under its instance's limit           */
/* ------------------------------------------------------------------ */

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls on a ref'd timer, which is also what keeps the loop alive meanwhile. */
export async function until(what: string, test: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/**
 * A press of Run whose one block is a review block already claimed `thinking`,
 * and the finished runs it is handed — fresh ones per case, because a run with
 * a review running refuses a second.
 */
export function reviewScene(
  instanceId: string,
  opts: {
    fixRounds?: number;
    verdictSource?: { kind: string; command?: string };
    budget?: Record<string, number>;
    /** A second review block, `r2`, claimed `thinking` beside `r` in the same instance. */
    secondBlock?: boolean;
    runs: Array<{
      id: string;
      prompt: string;
      branch: string;
      spent?: number;
      member?: boolean;
      status?: string;
      model?: string;
      /** The run's own checkout, `worktree_path`. None unless given. */
      slot?: string;
      /** `claude` unless given. */
      provider?: string;
    }>;
  },
): void {
  const db = dbMod.db();
  const node = (id: string, kind: string) => ({
    id,
    name: kind === "review" ? "Review" : "Land",
    kind,
    templateId: null,
    mountId: "",
    folder: "",
    task: "",
    promptOverride: null,
    agentId: null,
    fanOut: null,
    mergeStrategy: kind === "merge" ? "merge" : null,
    mergeAutoResolve: false,
    maxPasses: null,
    maxLoopCostUSD: null,
    stopWhenTasks: null,
    bodyNodeIds: [],
    provider: null,
    fixRounds: kind === "review" ? (opts.fixRounds ?? 0) : null,
    verdictSource: kind === "review" ? (opts.verdictSource ?? null) : null,
  });
  const second = opts.secondBlock ? [node("r2", "review")] : [];
  const graph = JSON.stringify({
    nodes: [node("r", "review"), ...second, node("m", "merge")],
    edges: [
      { from: "r", to: "m", edge: "on-success", continueBranch: false },
      ...second.map(() => ({ from: "r2", to: "m", edge: "on-success", continueBranch: false })),
    ],
  });
  const budget = opts.budget ? JSON.stringify(opts.budget) : null;
  db.prepare(
    "INSERT INTO workflows (id, name, graph, created_at, updated_at) VALUES (?, ?, ?, 0, 0)",
  ).run(`wf-${instanceId}`, `Reviewed ${instanceId}`, graph);
  db.prepare(
    `INSERT INTO workflow_instances
       (id, workflow_id, workflow_name, graph, created_at, status, instance_budget)
     VALUES (?, ?, ?, ?, 0, 'started', ?)`,
  ).run(instanceId, `wf-${instanceId}`, `Reviewed ${instanceId}`, graph, budget);
  db.prepare(
    `INSERT INTO workflow_instance_blocks
       (instance_id, node_id, node_name, position, kind, status, started_at)
     VALUES (?, 'r', 'Review', 0, 'review', 'thinking', ?)`,
  ).run(instanceId, Date.now());
  if (opts.secondBlock) {
    db.prepare(
      `INSERT INTO workflow_instance_blocks
         (instance_id, node_id, node_name, position, kind, status, started_at)
       VALUES (?, 'r2', 'Review', 1, 'review', 'thinking', ?)`,
    ).run(instanceId, Date.now());
  }

  const insertRun = db.prepare(
    `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
       created_at, isolation, worktree_branch, worktree_base, worktree_base_branch,
       repo_root, provider, spent_usd, model, worktree_path)
     VALUES (?, ?, ?, ?, '{"maxIterations":1}', 1, 1, ?, 'worktree', ?, ?, 'main', ?,
             ?, ?, ?, ?)`,
  );
  const insertMember = db.prepare(
    `INSERT INTO workflow_instance_runs (instance_id, node_id, node_name, position, run_id)
     VALUES (?, ?, 'Worker', ?, ?)`,
  );
  opts.runs.forEach((run, i) => {
    insertRun.run(
      run.id,
      repoRoot(),
      run.prompt,
      run.status ?? "completed",
      Date.now(),
      run.branch,
      base,
      repoRoot(),
      run.provider ?? "claude",
      run.spent ?? 0,
      run.model ?? null,
      run.slot ?? null,
    );
    if (run.member) insertMember.run(instanceId, `w${i}`, i + 1, run.id);
  });
}

export function reviewsOf(runId: string): Array<{
  status: string;
  cost_usd: number;
  created_at: number;
  finished_at: number | null;
}> {
  return dbMod
    .db()
    .prepare("SELECT status, cost_usd, created_at, finished_at FROM run_reviews WHERE run_id=?")
    .all(runId) as Array<{ status: string; cost_usd: number; created_at: number; finished_at: number | null }>;
}

export const reviewRunning = (runId: string) => reviewsOf(runId).some((r) => r.status === "running");
