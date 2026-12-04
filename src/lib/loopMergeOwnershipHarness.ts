import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach } from "node:test";
import { assertEntered, shortenSleep, type ShortenedSleep } from "./timerHarness";

/**
 * What `loopMergeOwnership.test.ts` and `loopMergeTail.test.ts` drive a loop's
 * pass on: a database, a real repository and the real merge queue, built by the
 * `before` that importing this module registers in the importing file's
 * process. `loopMergeOwnership.test.ts`' docblock says why its branches carry a
 * commit.
 *
 * One harness under two files because `node --test` runs a file's top-level
 * tests one after another and up to one file per core at once: as one file
 * these took 34 s (measured 2026-12-04).
 */
export let workflows: typeof import("./workflows");
export let land: typeof import("./land");
export let dbMod: typeof import("./db");
export let root: string;
let mountId: string;
let mergePoll: ShortenedSleep;

/** The workspace directory's basename, which is also the mount's id. */
export const MOUNT_DIR = "ownership-mount";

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

/** The repository every member of every fixture works in, and lands into. */
export const repoRoot = () => path.join(root, MOUNT_DIR, "repo");

/**
 * Somewhere for the parked run to sit that is **not** the repository.
 *
 * `loopSection.test.ts` parks its holding run in the repository itself, which
 * costs it nothing because nothing there lands. Here it would: `landRun`
 * refuses to merge into a folder an active run is working in, and that refusal
 * is about the right thing for the wrong reason — the fixture's own scaffolding
 * rather than the rule under test.
 */
const holdFolder = () => path.join(root, MOUNT_DIR, "hold");

before(async () => {
  // `realpathSync`, which `resolveInMount` checks containment against — a mount
  // registered at an unresolved path refuses its own checkout, and on macOS
  // `os.tmpdir()` is a symlink.
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-loop-own-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, MOUNT_DIR);
  // Cleared, not overridden: `WORKSPACE_ROOTS` wins whenever it is set, so an
  // operator's own mounts inherited from the shell would be the ones these runs
  // were created against.
  process.env.WORKSPACE_ROOTS = "";
  // Nothing here should reach a spawn — the one resolution these tests ask for
  // is one they expect to be refused before the child. A `claude` that does not
  // exist makes a regression that gets that far a failed test rather than a
  // billed one.
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  fs.mkdirSync(holdFolder(), { recursive: true });
  fs.mkdirSync(repoRoot(), { recursive: true });
  git(repoRoot(), "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoRoot(), "a.txt"), "one\n");
  git(repoRoot(), "add", "-A");
  git(repoRoot(), "commit", "-q", "-m", "first");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  mountId = config.WORKSPACE_MOUNTS[0].id;
  assert.equal(mountId, MOUNT_DIR, "the temp workspace is the only mount");

  dbMod = await import("./db");
  land = await import("./land");
  workflows = await import("./workflows");
  // A merge block looks at its queue batch every two seconds, which is most of
  // what these cases spend; the looks are not what they assert.
  mergePoll = shortenSleep({ ms: 2_000, calledBy: "awaitBatch" });

  // One run at a time, so a member the loop creates is held at `queued` behind
  // the run each fixture parks. A released member would build a checkout and
  // spawn an agent against a `CLAUDE_BIN` that does not exist, and fail
  // asynchronously over the status this file just set.
  const settings = await import("./settings");
  settings.saveSettings({ maxConcurrentRuns: 1 });
});

after(() => {
  mergePoll.restore();
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});
after(() => assertEntered(mergePoll, "workflows.ts's awaitBatch (MERGE_POLL_MS, 2 s)"));

beforeEach(() => {
  for (const table of [
    "merge_queue",
    "workflow_instance_blocks",
    "workflow_instance_runs",
    "workflow_instances",
    "workflows",
    "run_deps",
    "runs",
  ]) {
    dbMod.db().prepare(`DELETE FROM ${table}`).run();
  }
  // Back to a clean checkout on the target, whatever the last test landed.
  git(repoRoot(), "checkout", "-q", "main");
});

/* ------------------------------------------------------------------ */
/* The instance, written the way the instantiation writes one          */
/* ------------------------------------------------------------------ */

type NodeBlob = Record<string, unknown>;

/** Every field a saved graph carries, so a fixture states only what it means. */
export function node(id: string, over: NodeBlob = {}): NodeBlob {
  return {
    id,
    name: id.toUpperCase(),
    kind: "run",
    templateId: null,
    mountId,
    folder: "repo",
    task: `${id} the thing`,
    promptOverride: null,
    agentId: null,
    fanOut: null,
    mergeStrategy: null,
    mergeAutoResolve: false,
    maxPasses: null,
    maxLoopCostUSD: null,
    stopWhenTasks: null,
    bodyNodeIds: [],
    ...over,
  };
}

export const mergeNode = (id: string, over: NodeBlob = {}) =>
  node(id, { kind: "merge", mergeStrategy: "merge", folder: "", ...over });

/** The section under test throughout: one run block, then a merge block. */
export const SECTION = {
  nodes: [node("a"), mergeNode("m")],
  edges: [
    { from: "L", to: "a", edge: "repeats" },
    { from: "a", to: "m", edge: "on-success" },
  ],
  body: ["a", "m"],
};

/**
 * A started instance holding one loop, named `Chip away`.
 *
 * The section's members get no rows of their own, which is what instantiation
 * does with them: their work happens once per pass under the loop's
 * `emitted_by`, so the loop's ledger row is their record until a pass opens one.
 */
export function scene(
  opts: { maxPasses?: number; loopStatus?: string; section?: typeof SECTION } = {},
): string {
  const section = opts.section ?? SECTION;
  const now = Date.now();
  const instanceId = `inst-${now}-${Math.random().toString(36).slice(2)}`;
  const loop = node("L", {
    name: "Chip away",
    kind: "loop",
    folder: "",
    maxPasses: opts.maxPasses ?? 1,
    bodyNodeIds: section.body,
  });
  const graph = JSON.stringify({
    nodes: [loop, ...section.nodes],
    edges: section.edges.map((e) => ({ continueBranch: false, ...e })),
  });

  const db = dbMod.db();
  // The run that fills the one concurrency slot, so every member the instance
  // creates stays `queued` until the test settles it. See `maxConcurrentRuns`.
  db.prepare(
    `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                       created_at, started_at, work_dir)
     VALUES (?, ?, 'hold the slot', 'running', '{"maxIterations":1,"permissionMode":"acceptEdits"}',
             1, 0, ?, ?, NULL)`,
  ).run(`hold-${instanceId}`, holdFolder(), now, now);
  // The name is unique per scene because `workflows.name` is: one test builds
  // two instances, to ask what a *different* loop may do with this branch.
  const name = `Nightly ${instanceId}`;
  db.prepare(
    "INSERT INTO workflows (id, name, graph, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(`wf-${instanceId}`, name, graph, now, now);
  db.prepare(
    `INSERT INTO workflow_instances (id, workflow_id, workflow_name, graph, created_at, status)
     VALUES (?, ?, ?, ?, ?, 'started')`,
  ).run(instanceId, `wf-${instanceId}`, name, graph, now);
  db.prepare(
    "INSERT INTO workflow_instance_blocks (instance_id, node_id, node_name, position, kind, status)" +
      " VALUES (?, ?, ?, 0, 'loop', ?)",
  ).run(instanceId, "L", "Chip away", opts.loopStatus ?? "waiting");
  return instanceId;
}

/** The member rows of one instance, in creation order. */
export function membersOf(instanceId: string): Array<{ memberId: string; runId: string }> {
  return dbMod
    .db()
    .prepare(
      "SELECT node_id AS memberId, run_id AS runId FROM workflow_instance_runs" +
        " WHERE instance_id = ? ORDER BY position",
    )
    .all(instanceId) as Array<{ memberId: string; runId: string }>;
}

/**
 * One ledger row as the instance page reads it.
 *
 * `branchesLanded` and `branchesFailed` are correlated on `merge_batch_id`, and
 * this run moved when that column is written — before the queue rows exist
 * rather than after, so that a row drained in between is not refused for want
 * of a statement a microtask away. That is the page's own reading, so it is
 * asserted here rather than reasoned about.
 */
export function blockRow(
  instanceId: string,
  nodeId: string,
): { status: string; error: string | null; landed: number; failed: number } {
  const block = workflows.blocksOf(instanceId).find((b) => b.nodeId === nodeId);
  assert.ok(block, `no ledger row for ${nodeId}`);
  return {
    status: block.status,
    error: block.error,
    landed: block.branchesLanded,
    failed: block.branchesFailed,
  };
}

/**
 * Put a real commit on a branch of the repository, leaving `main` checked out.
 *
 * The one thing `loopSection.test.ts` deliberately does not do, and the reason
 * no test there could reach this defect: a branch sitting at its own base is
 * skipped by `branchVerdict` and never enters the merge queue.
 */
export function commitOnBranch(branch: string, file: string): string {
  const base = git(repoRoot(), "rev-parse", "main").trim();
  git(repoRoot(), "checkout", "-q", "-b", branch, "main");
  fs.writeFileSync(path.join(repoRoot(), file), `${file}\n`);
  // This file and nothing else. `add -A` would sweep up whatever else is in
  // the tree, which is exactly what the dirty-checkout case plants there.
  git(repoRoot(), "add", "--", file);
  git(repoRoot(), "commit", "-q", "-m", `work on ${branch}`);
  git(repoRoot(), "checkout", "-q", "main");
  return base;
}

/**
 * Settle every queued member as a completed run whose branch has a commit — or,
 * for a member `inFolder` names, as one that worked in the folder and has none.
 */
export function settleQueuedRuns(
  instanceId: string,
  inFolder: (memberId: string) => boolean = () => false,
  /** What an in-folder member's agent did to the folder before it finished. */
  leave: () => void = () => {},
): void {
  for (const row of membersOf(instanceId)) {
    const run = dbMod
      .db()
      .prepare("SELECT status FROM runs WHERE id = ?")
      .get(row.runId) as { status: string } | undefined;
    if (!run || run.status !== "queued") continue;
    if (inFolder(row.memberId)) {
      leave();
      dbMod
        .db()
        .prepare("UPDATE runs SET status='completed', iterations=1, finished_at=? WHERE id=?")
        .run(Date.now(), row.runId);
      continue;
    }
    const branch = `uf/${row.runId}`;
    const base = commitOnBranch(branch, `${row.runId}.txt`);
    dbMod
      .db()
      .prepare(
        `UPDATE runs SET status='completed', iterations=1, finished_at=?,
                         isolation='worktree', repo_root=?, worktree_branch=?,
                         worktree_base=?, worktree_base_branch='main'
          WHERE id=?`,
      )
      .run(Date.now(), repoRoot(), branch, base, row.runId);
  }
}

/** Whether git can see `branch` as already in `main`. */
export function isInMain(branch: string): boolean {
  try {
    git(repoRoot(), "merge-base", "--is-ancestor", branch, "main");
    return true;
  } catch {
    return false;
  }
}
