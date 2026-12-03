import { db } from "./db";
import { addTaskComment, MAX_TASK_COMMENT, type TaskComment } from "./taskComments";
import { getTask, updateTask, type Task, type TaskWriteResult } from "./tasks";

/**
 * A run putting back a task it cannot finish, with the reason on the task.
 *
 * Its own module because it is the one write that touches both tables: the
 * move is `updateTask`'s and the reason is a note, and `tasks.ts` must not
 * import `taskComments.ts` (the dependency runs one way, see that module's
 * header) while `taskComments.ts` must not call `updateTask` (a note moves
 * nothing). A function here depends on both and is depended on by the route.
 *
 * **One transaction, and that is the reason this is a function rather than two
 * calls in the route.** A release that opened the task and lost the reason is
 * the failure to avoid: the next run picks the task up with nothing saying what
 * was tried, and does it again. So the move and the note commit together or not
 * at all, and a note the store refuses rolls the move back.
 *
 * **No authority of its own.** Who may release is `taskTransitionRefusal`'s
 * `claimed → open`, asked through `updateTask` against the row's own
 * `claimed_by_run_id`; who may mark the task operator-only or needs-frontier
 * is `operatorOnlyRefusal` and `needsFrontierRefusal`, asked by the same call.
 * The one check here is that
 * the task is `claimed` at all, because `open → open` is not a move and that
 * rule allows it for anybody — without it any run could write a "released"
 * note on any open task.
 */

/**
 * What every release note opens with. `runGaveTasksBack` reads the thread by
 * it, so this prefix is the contract: a run-authored note that begins with it
 * is read as a release, and no other column marks one.
 */
export const RELEASE_NOTE_PREFIX = "Released";
const RELEASED = `${RELEASE_NOTE_PREFIX} — this run could not finish the task and put it back as open.`;
const RELEASED_FOR_OPERATOR =
  `${RELEASE_NOTE_PREFIX} and marked operator-only — this needs something no run in this container has.`;
const RELEASED_FOR_FRONTIER =
  `${RELEASE_NOTE_PREFIX} and marked needs-frontier — a local model could not finish this.`;

/**
 * Characters of a reason: whatever keeps the note it becomes inside
 * `MAX_TASK_COMMENT`, so a reason the tool accepted is never refused by the
 * comment store for a length the caller never typed. Measured against the
 * longest heading, since the reason is checked before the heading is chosen.
 */
export const MAX_RELEASE_REASON =
  MAX_TASK_COMMENT -
  Math.max(RELEASED_FOR_OPERATOR.length, RELEASED_FOR_FRONTIER.length) -
  2;

export interface ReleaseRequest {
  reason: string;
  operatorOnly: boolean;
  /** Absent is false: only a local run's `release_task` is offered the flag. */
  needsFrontier?: boolean;
}

/**
 * The heading a release note opens with. Operator-only wins when both are set:
 * it keeps every run off the task, so it is the one the next reader acts on.
 */
function releaseHeading(request: ReleaseRequest): string {
  if (request.operatorOnly) return RELEASED_FOR_OPERATOR;
  if (request.needsFrontier) return RELEASED_FOR_FRONTIER;
  return RELEASED;
}

/**
 * Whether the run was started for tasks, holds none of them now, and gave at
 * least one back itself.
 *
 * Read from the record rather than from what the agent said, for the reason
 * `stackWaitOf` is: the orchestrator ends a cycle on a token, and a run that
 * gave its only task back and said neither token was otherwise continued to
 * the cycle cap. "Holds none" is any `claimed_by_run_id` naming the run, a
 * completed-and-held task included, so a run that finished one task and
 * released another is not matched. The note must be the run's own, so an
 * operator's release of a task from the run does not count.
 *
 * Only notes written in the run's current segment count. A pick-up
 * (`reopenRun`) keeps the run id, its links and its notes but clears
 * `started_at` and stamps `reopened_at`, so a release from before it would
 * otherwise end the picked-up run at its first cycle that names no token. The
 * floor is the later of the two, which is the pick-up for a run waiting to
 * start again and the new start once it has one.
 */
export function runGaveTasksBack(runId: string): boolean {
  const row = db()
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM run_tasks WHERE run_id = ?) AS linked,
         (SELECT COUNT(*) FROM tasks WHERE claimed_by_run_id = ?) AS held,
         (SELECT COUNT(*) FROM task_comments c
            JOIN run_tasks rt ON rt.task_id = c.task_id AND rt.run_id = ?
           WHERE c.author_run_id = ?
             AND substr(c.body, 1, ?) = ?
             AND c.created_at >= (SELECT MAX(COALESCE(reopened_at, 0), COALESCE(started_at, 0))
                                    FROM runs WHERE id = ?)) AS released`,
    )
    .get(runId, runId, runId, runId, RELEASE_NOTE_PREFIX.length, RELEASE_NOTE_PREFIX, runId) as {
    linked: number;
    held: number;
    released: number;
  };
  return row.linked > 0 && row.held === 0 && row.released > 0;
}

export type TaskReleaseResult =
  | { ok: true; task: Task; comment: TaskComment }
  | { ok: false; kind: "missing" | "refused"; error: string };

/** Thrown inside the transaction to roll the move back; never escapes this module. */
class NoteRefused extends Error {
  readonly result: TaskReleaseResult & { ok: false };
  constructor(result: TaskReleaseResult & { ok: false }) {
    super(result.error);
    this.result = result;
  }
}

/**
 * The reason, or why it cannot be one. Pure: the whole of the door's arithmetic.
 */
export function readReleaseReason(
  raw: string,
): { ok: true; reason: string } | { ok: false; error: string } {
  const reason = raw.trim();
  if (!reason) {
    return {
      ok: false,
      error:
        "release_task needs a reason: what you tried and what stopped you. It " +
        "is written on the task for the next run or the operator, and a " +
        "release with no reason sends them to try the same thing again.",
    };
  }
  if (reason.length > MAX_RELEASE_REASON) {
    return {
      ok: false,
      error:
        `A release reason is at most ${MAX_RELEASE_REASON} characters and this ` +
        `one is ${reason.length}. Say what blocked you; put anything longer in ` +
        "a task of its own with create_task.",
    };
  }
  return { ok: true, reason };
}

/**
 * Release `taskId` from `runId`, writing `reason` on it and, if asked, marking
 * it operator-only or needs-frontier — all of it or none of it.
 */
export function releaseTask(
  taskId: string,
  runId: string,
  request: ReleaseRequest,
): TaskReleaseResult {
  const reason = readReleaseReason(request.reason);
  if (!reason.ok) return { ok: false, kind: "refused", error: reason.error };

  const actor = { kind: "run", runId } as const;
  const note = `${releaseHeading(request)}\n\n${reason.reason}`;

  const release = db().transaction((): TaskReleaseResult => {
    const task = getTask(taskId);
    if (!task) return { ok: false, kind: "missing", error: "No such task." };
    // No title: this answers for whatever id it is handed, and the title of a
    // task the run does not hold is a read past what a run token is bounded to.
    // The MCP door refuses those first (`notHeldByRun`); this keeps the next
    // caller from reopening it.
    if (task.status === "open") {
      return {
        ok: false,
        kind: "refused",
        error:
          "This task is already open and held by no run, so there is nothing " +
          "to release. Only a task this run holds can be released.",
      };
    }

    const moved: TaskWriteResult = updateTask(
      taskId,
      {
        status: "open",
        ...(request.operatorOnly ? { operatorOnly: true } : {}),
        ...(request.needsFrontier ? { needsFrontier: true } : {}),
      },
      actor,
    );
    if (!moved.ok) return moved;

    const written = addTaskComment(taskId, { body: note }, actor);
    if (!written.ok) throw new NoteRefused(written);

    return { ok: true, task: moved.task, comment: written.comment };
  });

  try {
    return release();
  } catch (error) {
    if (error instanceof NoteRefused) return error.result;
    throw error;
  }
}
