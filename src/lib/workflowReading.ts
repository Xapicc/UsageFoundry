/**
 * Instance rows as the page and the boot read them.
 *
 * The member tally, the block rows, the one board reading and the status each
 * instance answers with: reads only. `workflows.ts` re-exports what its
 * callers use, not all of it: the two helpers it keeps for itself —
 * `parseSpecs`, `splitNotes` — are importable here, not from `workflows.ts`.
 */

import { db } from "./db";
import { type LoopBoardReadingDTO, type TaskPriorityDTO, type WorkflowNodeKind } from "./apiTypes";
import { listTasks, TASK_PRIORITIES } from "./tasks";
import {
  normalizeBoardCondition,
  normalizeWorkflowFolders,
  resolveBoardFolder,
  type LoopBoardCondition,
  type WorkflowKnowledge,
  type WorkflowNode,
} from "./workflowGraph";
import {
  type BlockStatus,
  type LoopBoardCounts,
  type RunSpec,
  type SetAside,
} from "./workflowSpec";
import { passMemberOf } from "./passIds";
import { type WorkflowInstanceStatus } from "./workflowHalt";


/** One block of an instance that is not a run. See `workflow_instance_blocks`. */
export interface WorkflowInstanceBlock {
  nodeId: string;
  nodeName: string;
  position: number;
  kind: WorkflowNodeKind;
  status: BlockStatus;
  /** When a gate was reached and began waiting for a person. Null on every other row. */
  heldAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** The turn's own spend. Never a run's, never a meter's. */
  costUSD: number;
  /**
   * True when a turn of this block ended without the CLI reporting a cost.
   * `costUSD` is then a floor over the turns that *did* report, and 0 means
   * nothing was measured rather than that nothing was spent.
   */
  costUnknown: boolean;
  tokens: number;
  /**
   * What it decided on: an orchestrator block's accepted specs, a loop's
   * passes. 0 is an answer, not "not yet". Not how many runs exist — see
   * `started`.
   */
  emitted: number;
  /**
   * How many runs name this block as the one that created them — for an
   * orchestrator block, how many of `emitted` became runs. Fewer is a decided
   * spec `createEmitted` could not create, and its note says why.
   */
  started: number;
  /**
   * Whether the turn ever called `emit_runs`. What separates the two ways a
   * block starts nothing: one decided there was nothing worth doing, the other
   * never got as far as deciding. Both read `emitted: 0`.
   */
  decided: boolean;
  /**
   * Tasks the deciding turn set aside, with the board's title read now: null
   * for a task that has since been deleted. A record; nothing was written to the board.
   */
  setAside: Array<{
    taskId: string;
    taskTitle: string | null;
    decision: SetAside["decision"];
    reason: string;
  }>;
  /** What the turn said it checked when it called the work complete, or null. */
  workComplete: string | null;
  /** `blockIsComplete`: no runs, and the turn said why. Ends a loop as finished. */
  complete: boolean;
  /** What the turn replied, verbatim. Null on a turn that failed or said nothing. */
  reply: string | null;
  /** This app's own record of the turn — a refusal, a denial. Never the model's. */
  notes: string[];
  /** Branches a merge block put onto their target. 0 on every other kind. */
  branchesLanded: number;
  /**
   * Branches a merge block did not land, including the ones the queue never
   * attempted because the checkout stopped that repository. Counted apart from
   * `branchesLanded` rather than subtracted, because "landed three of four" and
   * "landed three of three" are different facts and only one needs attention.
   */
  branchesFailed: number;
  /**
   * The pass a loop block was asked to end after, or null for no request and for
   * every other kind. Recorded by `setLoopStopAfter`, read by `advanceLoop`, and
   * left on the row after the loop ends as the record of why it did.
   */
  stopAfterPass: number | null;
  /** `failed` because a restart cut it off, and not picked up since. */
  restartClosed: boolean;
  error: string | null;
}

/** What an instance's members are doing, in the two counts a reading needs. */
export interface InstanceMemberTally {
  /** Runs still going, plus blocks still deciding or still waiting to. */
  live: number;
  /** Members written off because something in front of them satisfied nothing. */
  blocked: number;
}

/** A board condition read, or why this app could not read one. */
export type LoopBoardReading =
  | { ok: true; counts: LoopBoardCounts | null }
  | { ok: false; error: string };

/**
 * How many tasks the board holds for a loop's project, or null for no condition.
 *
 * **The folder is canonicalised through the board's own writer, and that is the
 * one thing here that fails silently.** `tasks.folder` holds the absolute path
 * `resolveTaskFolder` proved when the task was filed, and `listTasks` matches it
 * *exactly* — `normalizeTaskListQuery` deliberately does not re-resolve, because
 * the folder a reader filters on is the canonical one the board already handed
 * it. A node holds a path **within its mount**, so passing it straight through
 * would compare `repos/app` against `/workspace/repos/app`, count zero for ever,
 * and stop every loop on its first check with no error anywhere.
 *
 * `includeSubfolders` widens that exact match to a prefix, and the prefix
 * carries the separator — see `listTasks`, where the reason is written out.
 * Without it `…/UsageFoundryWeb` is counted for `…/UsageFoundry`.
 *
 * `total` once per named status rather than a page, and summed: the count is the
 * whole answer and the rows are never read, so a project with a thousand open
 * tasks still costs `COUNT(*)`s alone. The statuses are a closed pair that
 * cannot overlap, so summing them cannot double-count a row. **Every priority is
 * counted, not the ones the thresholds name**: the alternative is a reading that
 * can be missing a figure the decision needs, and a decision that can only skip
 * a threshold it has no number for is a loop that runs on past its own ending.
 *
 * A folder that will not resolve is an **error rather than a zero**, which is
 * the same choice `advanceLoop` already makes about a block that has left the
 * graph: zero is "the backlog is clear", the one answer that ends the loop, and
 * an absent mount is not a finished project.
 *
 * Exported for `loopBoardCount.test.ts` and for the validate route, on `land.ts`'s
 * grounds: the resolution above is the whole defect, it is invisible in a type
 * and it is two `advanceLoops` and a spawned run away from any door.
 */
export function loopBoardCount(node: WorkflowNode): LoopBoardReading {
  const condition = node.stopWhenTasks;
  if (!condition) return { ok: true, counts: null };
  return countBoardCondition(condition);
}

/** The same reading off a condition alone, for a draft that has no node yet. */
export function countBoardCondition(
  condition: LoopBoardCondition,
): LoopBoardReading {
  const resolved = resolveBoardFolder(condition);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const where = {
    mountId: resolved.mountId,
    folder: resolved.folder,
    includeSubfolders: condition.includeSubfolders,
    // Agent work only. An operator-only task is `open` and no run may claim
    // it, so no pass can bring it down: counted, a loop told to run until at
    // most N are open would run for ever — or to its pass cap, spending every
    // pass — once the operator's own lane held more than N.
    operatorOnly: false,
    // The count is the whole answer; the smallest page keeps the rows this
    // never reads off the wire.
    limit: 1,
  };

  let total = 0;
  const byPriority: Record<TaskPriorityDTO, number> = {
    urgent: 0,
    high: 0,
    normal: 0,
    low: 0,
  };
  for (const status of condition.statuses) {
    total += listTasks({ ...where, status }).total;
    for (const priority of TASK_PRIORITIES) {
      byPriority[priority] += listTasks({ ...where, status, priority }).total;
    }
  }
  return { ok: true, counts: { total, byPriority } };
}

/**
 * What each loop's board condition counts today, for the editor's picker.
 *
 * Read off the wire graph **a node at a time**, deliberately not through
 * `normalizeWorkflowInput`: a graph being drawn is invalid for most of the time
 * somebody is drawing one — a block with no task yet, a link not drawn — and a
 * figure that blanked until every *other* block was finished would be an absence
 * exactly where the number is the point. Each condition still goes through the
 * one normaliser that decides what a condition may be, so nothing here is a
 * second opinion about that.
 */
export function boardReadings(
  body: Record<string, unknown>,
  known: WorkflowKnowledge,
): LoopBoardReadingDTO[] {
  const graph = (body.graph ?? {}) as { nodes?: unknown };
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const readings: LoopBoardReadingDTO[] = [];
  // A condition that follows the chosen folder counts the first saved one —
  // what the normalizer stores for it — so the figure beside the picker is the
  // board a schedule would read. A list that does not normalize is none here;
  // the verdict beside these readings carries that list's own refusal.
  const listed = normalizeWorkflowFolders(body.folders, known);
  const firstSavedFolder = listed.ok ? (listed.value[0] ?? null) : null;

  for (const raw of nodes) {
    const node = (raw ?? {}) as Record<string, unknown>;
    if (node.kind !== "loop" || !node.stopWhenTasks) continue;
    const nodeId = String(node.id ?? "");
    const name = String(node.name ?? "").trim() || "This block";

    const condition = normalizeBoardCondition(
      node.stopWhenTasks,
      name,
      known,
      firstSavedFolder,
    );
    if (!condition.ok) {
      readings.push({ nodeId, counts: null, error: condition.error });
      continue;
    }
    if (!condition.value) continue;

    const reading = countBoardCondition(condition.value);
    readings.push(
      reading.ok
        ? { nodeId, counts: reading.counts, error: null }
        : { nodeId, counts: null, error: reading.error },
    );
  }
  return readings;
}

/**
 * Which of the six readings a stored row is, given what its members are doing.
 *
 * Pure and unit-tested for `haltPlan`'s reason: every way of being wrong here
 * typechecks, throws nothing and renders. A graph that finished an hour ago, one
 * whose tail was written off, and one with an agent working in it right now were
 * one word between them until this split, and that word is the whole of what an
 * operator reads to decide whether to wait, to look at a block, or to press Run
 * again.
 *
 * A halt outranks the members: an instance stopped with a member already written
 * off is `stopped`, because what ended it is the headline and the member says
 * the rest on its own row. An unrecognised stored value reads as an unhalted
 * one, the same forgiving default the graph blob gets — this is a record, and it
 * has to keep rendering.
 */
export function instanceStatus(
  stored: string,
  members: InstanceMemberTally,
): WorkflowInstanceStatus {
  if (stored === "failed") return "failed";
  if (stored === "stopping") return members.live > 0 ? "stopping" : "stopped";
  if (members.live > 0) return "started";
  return members.blocked > 0 ? "blocked" : "finished";
}

/** Every non-run block of one instance, in the order the graph declared them. */
export function blocksOf(instanceId: string): WorkflowInstanceBlock[] {
  const rows = db()
    .prepare(
      `SELECT node_id AS nodeId, node_name AS nodeName, position, kind, status,
              held_at AS heldAt,
              started_at AS startedAt, finished_at AS finishedAt,
              cost_usd AS costUSD, cost_unreported AS unreported,
              tokens, emitted_specs AS specs, plan_notes AS planNotes, error,
              merge_batch_id AS batchId, reply, notes,
              stop_after_pass AS stopAfterPass,
              (restart_closed = 1 AND status = 'failed') AS restartClosed,
              -- Read back off the queue's own rows rather than counted into the
              -- block as it went: those rows carry git's answer for each branch,
              -- and a copy on the block would be a second thing to keep in step
              -- with a worker that re-decides every item at its own turn.
              (SELECT COUNT(*) FROM merge_queue q
                WHERE q.batch_id = b.merge_batch_id AND q.status = 'landed')
                AS branchesLanded,
              -- Neither count takes a branch already on its target by its
              -- turn, which is the block's skip (see queuedBranchOutcome) and
              -- is counted nowhere, like one skipped before it was queued.
              (SELECT COUNT(*) FROM merge_queue q
                WHERE q.batch_id = b.merge_batch_id
                  AND q.status NOT IN ('landed', 'already-landed'))
                AS branchesFailed,
              -- The mapping rows rather than the runs they point at: a run
              -- deleted since was still started, and "started fewer than it
              -- decided on" must mean a spec that never became a run.
              (SELECT COUNT(*) FROM workflow_instance_runs w
                WHERE w.instance_id = b.instance_id AND w.emitted_by = b.node_id)
                AS started
         FROM workflow_instance_blocks b
        WHERE instance_id = ? ORDER BY position`,
    )
    .all(instanceId) as Array<
    Omit<
      WorkflowInstanceBlock,
      | "emitted"
      | "decided"
      | "notes"
      | "costUnknown"
      | "restartClosed"
      | "setAside"
      | "workComplete"
      | "complete"
    > & {
      specs: string | null;
      planNotes: string | null;
      batchId: string | null;
      notes: string | null;
      unreported: number;
      restartClosed: number;
    }
  >;
  // A loop block emits nothing — it repeats — so its count is the **passes** it
  // has taken, read once for the whole instance rather than per row. Counted
  // distinct rather than as rows, because a loop that repeats a *section* makes
  // one pass out of several members: `COUNT(*)` would report a three-pass loop
  // over a two-block body as six, which is the block's own cap stated in a unit
  // it was never set in. The orchestrator block's count stays the *specs* it
  // accepted: a spec whose `createRun` was refused is still something it
  // decided on, and `createEmitted` records that failure separately.
  //
  // Read off the **member ids of both tables** rather than off `emitted_by`,
  // and the difference is a whole kind of section: a pass of a section with no
  // run block in it — one deciding turn and the merge behind it — leaves no row
  // whose `emitted_by` is the loop at all, because its members are ledger rows
  // and the runs its orchestrator member decided on name that member. Counted
  // that way the loop reports 0 passes for ever, having taken several.
  // `passMemberOf` is the one parser, as it is in `loopPasses`.
  const passKeys = new Map<string, Set<string>>();
  const countMember = (memberId: string) => {
    const member = passMemberOf(memberId);
    if (!member) return;
    const seen = passKeys.get(member.loopNodeId) ?? new Set<string>();
    seen.add(String(member.pass));
    passKeys.set(member.loopNodeId, seen);
  };
  for (const row of db()
    .prepare(
      "SELECT node_id AS memberId FROM workflow_instance_runs WHERE instance_id = ?" +
        " UNION SELECT node_id AS memberId FROM workflow_instance_blocks WHERE instance_id = ?",
    )
    .all(instanceId, instanceId) as Array<{ memberId: string }>) {
    countMember(row.memberId);
  }
  const passes = new Map(
    [...passKeys].map(([nodeId, seen]) => [nodeId, seen.size] as const),
  );

  const titles = taskTitles(
    rows.flatMap((row) => parsePlanNotes(row.planNotes)?.setAside.map((a) => a.taskId) ?? []),
  );

  return rows.map(({ specs, planNotes, batchId, notes, unreported, restartClosed, ...row }) => ({
    ...row,
    setAside: (parsePlanNotes(planNotes)?.setAside ?? []).map((aside) => ({
      ...aside,
      taskTitle: titles.get(aside.taskId) ?? null,
    })),
    workComplete: parsePlanNotes(planNotes)?.workComplete ?? null,
    complete: blockIsComplete({ status: row.status, emitted_specs: specs, plan_notes: planNotes }),
    costUnknown: unreported > 0,
    restartClosed: restartClosed === 1,
    emitted:
      row.kind === "loop"
        ? (passes.get(row.nodeId) ?? 0)
        : parseSpecs(specs).length,
    // The column itself, not its contents: `[]` is a turn that called the tool
    // and named nothing, which is a decision, and null is a turn that never
    // reached one.
    decided: specs !== null,
    notes: splitNotes(notes),
    // A block with no batch has no branches either way, and the correlated
    // counts above answer 0 for it — but only because `merge_batch_id` is null
    // and nothing matches. Stated rather than relied on.
    branchesLanded: batchId ? row.branchesLanded : 0,
    branchesFailed: batchId ? row.branchesFailed : 0,
  }));
}

/**
 * The decision a deciding turn left beside its runs, as stored in
 * `workflow_instance_blocks.plan_notes`. Null for an absent or unreadable
 * column, like `parseSpecs`: this is a record and has to keep rendering.
 */
export interface PlanNotes {
  setAside: SetAside[];
  workComplete: string | null;
}

export function parsePlanNotes(raw: string | null): PlanNotes | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PlanNotes> | null;
    if (parsed === null || typeof parsed !== "object") return null;
    return {
      setAside: Array.isArray(parsed.setAside) ? parsed.setAside : [],
      workComplete: typeof parsed.workComplete === "string" ? parsed.workComplete : null,
    };
  } catch {
    return null;
  }
}

/** The two columns a block's decision lives in, which every reader of it asks about. */
export interface BlockDecisionColumns {
  emitted_specs: string | null;
  plan_notes: string | null;
}

/**
 * Whether the turn had decided: it named at least one run, or it recorded tasks
 * set aside or the work complete. The one predicate every reader uses — a turn
 * that recorded and then died is settled `emitted`, not retried and not failed.
 */
export function blockDecided(row: BlockDecisionColumns): boolean {
  return parseSpecs(row.emitted_specs).length > 0 || row.plan_notes !== null;
}

/**
 * The turn started nothing and said why: the block settled `emitted` with no runs, and it gave `workComplete` or
 * set at least one task aside. A plain empty emission is not this.
 */
export function blockIsComplete(row: BlockDecisionColumns & { status: string }): boolean {
  // A row that failed after recording (the restart sweep closes a `thinking`
  // block `failed` and leaves its columns) was not a planner that finished: the
  // loop must end failed so the block can be retried.
  if (row.status !== "emitted") return false;
  if (row.emitted_specs === null || parseSpecs(row.emitted_specs).length > 0) return false;
  const notes = parsePlanNotes(row.plan_notes);
  return notes !== null && (notes.workComplete !== null || notes.setAside.length > 0);
}

/** Board titles for these task ids in one query; an id missing from the result is a deleted task. */
function taskTitles(ids: readonly string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db()
    .prepare(`SELECT id, title FROM tasks WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ id: string; title: string }>;
  return new Map(rows.map((row) => [row.id, row.title]));
}

/**
 * The files and done condition each emitted run was started with, keyed by the
 * run's member id (`${blockNodeId}#${spec.id}`, which `createEmitted` writes).
 * A run whose spec named neither has no entry.
 */
export function emittedSlices(instanceId: string): Map<string, { files: string[]; done: string }> {
  const rows = db()
    .prepare(
      "SELECT node_id AS nodeId, emitted_specs AS specs FROM workflow_instance_blocks" +
        " WHERE instance_id = ? AND emitted_specs IS NOT NULL",
    )
    .all(instanceId) as Array<{ nodeId: string; specs: string }>;
  const slices = new Map<string, { files: string[]; done: string }>();
  for (const row of rows) {
    for (const spec of parseSpecs(row.specs)) {
      if (spec.files === undefined && spec.done === undefined) continue;
      slices.set(`${row.nodeId}#${spec.id}`, { files: spec.files ?? [], done: spec.done ?? "" });
    }
  }
  return slices;
}

/**
 * The slice the run was started with, or null for a run with neither files nor
 * a done condition and for a run no workflow member started. Through the
 * membership row, since a run's member id is what `emittedSlices` is keyed on.
 */
export function sliceOfRun(instanceId: string, runId: string): { files: string[]; done: string } | null {
  const member = db()
    .prepare("SELECT node_id AS nodeId FROM workflow_instance_runs WHERE instance_id = ? AND run_id = ?")
    .get(instanceId, runId) as { nodeId: string } | undefined;
  return member ? (emittedSlices(instanceId).get(member.nodeId) ?? null) : null;
}

/** Stored notes as lines. One per fact, in the order they happened. */
export function splitNotes(raw: string | null): string[] {
  return raw ? raw.split("\n").filter((line) => line.trim() !== "") : [];
}

/** Stored specs as a list. Unreadable and absent both read as "emitted none". */
export function parseSpecs(raw: string | null): RunSpec[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RunSpec[]) : [];
  } catch {
    return [];
  }
}
