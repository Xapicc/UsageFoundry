import path from "node:path";
import {
  createTask,
  currentTaskKnowledge,
  getTask,
  listTasks,
  normalizeTaskInput,
  readTaskLinks,
  resolveTaskFolder,
  taskIdShapeRefusal,
  taskListItemDTO,
  runLinksForTasks,
  taskRefusal,
  tasksForRun,
  taskVisibleToRun,
  TASK_ORIGINS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Task,
  type TaskActor,
  type TaskOrigin,
  type TaskPriority,
  tasksLinkedToRun,
  type TaskStatus,
} from "../tasks";
import {
  addTaskComment,
  listTaskComments,
  MAX_TOOL_TASK_COMMENTS,
  type TaskComment,
} from "../taskComments";
import { addTaskDep, depsForTask, depsForTasks } from "../taskDeps";
import { releaseTask } from "../taskRelease";
import { completeTaskWithValidation } from "../validation";
import { describeFolder, emitRunEvent, getRun } from "../orchestrator";
import { mountById } from "../config";
import { type TaskDepRefDTO } from "../apiTypes";
import { readReceipts } from "../stacks";
import {
  checkStackDraft,
  normalizeStackRequest,
  recordStackRequest,
} from "../stackRequests";
import { appendMessage } from "../chat";
import { nonStringArg, text } from "./common";

/**
 * The board as its three callers see it: the filtered page a chat or a block
 * reads, the whole doors on one task, the writes each may make, and the board
 * as a work cycle sees it.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

/**
 * The longest `list_my_tasks` or `list_tasks` search honoured, the run list's
 * own bound.
 *
 * Clipped rather than refused: a shorter needle matches a superset of what the
 * whole one would, so the clip can only show a caller more candidates, never
 * hide the task it was looking for.
 */
const MAX_TASK_QUERY = 200;

/**
 * Record what the chat wants to know, and tell it plainly that it is done.
 *
 * The tool result is the second place — after the description — where "this
 * turn is over" has to be unmissable, and it is the one the model reads
 * *after* deciding to call. It says what was recorded, that no answer is
 * coming here, and what to do instead, because a receipt that only confirms
 * the write reads as a step in a sequence rather than as the end of one.
 *
 * Nothing is appended to the thread. `save_template` does, because a template
 * write leaves nothing behind for the operator to act on; a question leaves a
 * row of its own that the chat payload carries, and the answer message quotes
 * the question back — so it survives even the replay a lost session falls back
 * to, without a system message saying twice what the row already says.
 */
/**
 * The board, filtered and paginated, for either subject.
 *
 * `listTasks`' own page cap is what bounds this rather than a number of this
 * route's own — the board's cap is written once beside its DTO, and a second
 * one here would be a tool answering with a different amount than the page for
 * the same query. What this adds is a *narrower row than the page draws*: the
 * clipped body and the fields a model needs to pick one, and none of the
 * timestamps, folder splits or three run-id records that only a board renders.
 * The reason is the turn rather than the wire — a full board of a hundred rows
 * with every column is a tool result the size of the conversation asking for it.
 *
 * Narrowed at the boundary, `list_folders`' rule: every value here arrives off a
 * model's tool call, so a `status` holding a number must be refused rather than
 * become a filter that silently matches nothing. `listTasks` takes closed
 * vocabularies and an unparseable one is dropped by it — which is the one thing
 * a filter may not do quietly, so each is checked by name first.
 */
export function listTasksTool(args: Record<string, unknown>) {
  for (const [field, allowed] of [
    ["status", TASK_STATUSES],
    ["origin", TASK_ORIGINS],
    ["priority", TASK_PRIORITIES],
  ] as const) {
    const raw = args[field];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
      return text(
        `${field} must be one of ${allowed.join(", ")}; got ${JSON.stringify(raw)}. ` +
          "Leave it out for the whole board.",
        true,
      );
    }
  }

  const notString = nonStringArg(args, "mountId", "folder", "query");
  if (notString) return notString;
  const mountId = String(args.mountId ?? "").trim() || null;
  const folder = String(args.folder ?? "").trim() || null;
  const query = String(args.query ?? "").trim().slice(0, MAX_TASK_QUERY) || null;
  // Said rather than silently ignored: `listTasks` narrows on the pair, so a
  // folder without its mount filters nothing and a model that sent one would
  // read a whole board back as "everything in that folder".
  if (folder && !mountId) {
    return text(
      "folder needs mountId beside it — a folder path alone does not say " +
        "which mount it is on and narrows nothing. Call list_folders for both.",
      true,
    );
  }
  const matched = mountId && folder ? taskListFolder(mountId, folder) : null;
  if (matched && !matched.ok) return text(matched.error, true);

  // Checked by name for the closed sets' reason above: `listTasks` reads
  // anything but a boolean as "both", and a model that sent "true" would read
  // the whole board back as the operator's lane.
  const operatorOnly = args.operatorOnly ?? null;
  if (operatorOnly !== null && typeof operatorOnly !== "boolean") {
    return text(
      `operatorOnly must be true or false; got ${JSON.stringify(operatorOnly)}. ` +
        "Leave it out for both.",
      true,
    );
  }

  const page = listTasks({
    status: (args.status as TaskStatus | undefined) ?? null,
    origin: (args.origin as TaskOrigin | undefined) ?? null,
    priority: (args.priority as TaskPriority | undefined) ?? null,
    mountId,
    folder: matched?.folder ?? null,
    operatorOnly,
    query,
    offset: Number(args.offset) || 0,
  });

  // One pair of queries for the whole page rather than one per row, the board
  // route's reason: this is a page of up to `MAX_TASK_PAGE` rows and the per-row
  // read it replaces is an N+1 inside one tool call.
  const deps = depsForTasks(page.tasks.map((t) => t.id));

  return text(
    JSON.stringify(
      {
        tasks: page.tasks.map((t) => {
          // Projected off the board's own list DTO rather than off the row, so
          // the clip a model reads is the clip the operator reads — one rule,
          // in `taskListItemDTO`, rather than a second copy of it here that
          // could disagree about where a brief is cut.
          const row = taskListItemDTO(t, undefined, undefined, deps.get(t.id));
          return {
            taskId: row.id,
            title: row.title,
            // A clip and not the brief. `get_task` returns the whole of it and
            // the description says so, because a model that works from this
            // field writes a run against two hundred characters and an
            // ellipsis — the same failure the board's own editor guards.
            bodyPreview: row.body,
            // Said rather than left to be spotted from the ellipsis, the rule
            // `list_folders` follows for a repo it did not look at: a model
            // that cannot tell a clipped brief from a short one writes a run
            // against the clip.
            bodyClipped: row.body.length < t.body.length,
            status: row.status,
            priority: row.priority,
            origin: row.origin,
            mountId: row.mountId,
            folder: row.folder,
            // Which run holds it, because proposing a second run for a task an
            // agent is already working is the expensive mistake this board's
            // own doc names: two agents, one brief, one folder, nothing saying
            // so.
            claimedByRunId: row.claimedByRunId,
            // The other holder a claim can name, for the same reason: a model
            // reading a null run id on a claimed row would take it for a claim
            // nobody is working, and `propose_run` refuses a run for it.
            claimedByOperator: row.claimedByOperator,
            // Beside the status rather than instead of it: an operator-only
            // task is `open`, and a model reading "open" alone proposes a run
            // `propose_run` then refuses.
            operatorOnly: row.operatorOnly,
            // Beside it for the same reason: a needs-frontier task is `open`,
            // and a block whose runs go to the local model would emit one that
            // `emit_runs` then refuses.
            needsFrontier: row.needsFrontier,
            // On the row and not only in `get_task`, because age is a thing a
            // block is told to rank by: without it, "prefer the tasks open
            // longest" read one `get_task` per row, which on 2026-10-17 was 156
            // calls and 22 minutes of a deciding turn over a 116-task board.
            createdAt: new Date(t.createdAt).toISOString(),
            // Two numbers rather than the neighbours themselves, which is the
            // whole of what a *list* can afford: the ids are in `get_task`, and
            // a page carrying two ref lists per row is the payload the board's
            // own cap exists to bound. `blockedByCount` counts every unfinished
            // dependency rather than the ones that fitted a cap, so a zero here
            // is a task with nothing in front of it and not a task whose
            // blockers were clipped.
            //
            // Neither number holds anything back. A task with a non-zero
            // `blockedByCount` can be claimed, started and closed exactly as one
            // with a zero can — this says what somebody wrote down about the
            // order, not what the app will allow.
            blockedByCount: row.deps.blockedByCount,
            blocksCount: row.deps.dependentCount,
          };
        }),
        // The three figures the existing list tools answer with, for their
        // reason: a page that did not say what it left out reads as the whole
        // board, and a model then reports a backlog it only saw the top of.
        offset: page.offset,
        returned: page.tasks.length,
        totalMatching: page.total,
        // Echoed for `list_my_tasks`' reason: a small total with nothing saying
        // a search ran reads as a board that is nearly empty.
        ...(query ? { query } : {}),
        // The path the rows were compared against, because the folder a model
        // sent is not it: a zero beside the path that was actually matched is
        // one a model can check, where a zero beside its own words is not.
        ...(matched
          ? { matchedFolder: matched.folder, matchedFolderNote: matched.note ?? undefined }
          : {}),
      },
      null,
      1,
    ),
  );
}

/**
 * The folder `list_tasks` narrows on, in the shape the board stored it.
 *
 * `tasks.folder` holds the canonical absolute path `resolveTaskFolder` returned
 * when the task was filed, and `listTasks` matches it exactly — but the schema
 * asks for the path *within* the mount, which is what `list_folders` and
 * `get_task`'s refs hand a model. Passed straight through, `UsageFoundry` is
 * compared against `/workspace/UsageFoundry` and every project reads back as an
 * empty backlog: a chat tells the operator the work is done and a block emits
 * nothing. `countBoardCondition` records the same failure for loop blocks and
 * fixes it the same way, through the board's own resolver rather than a second
 * one, so both sides of the comparison went through one door — a mount reached
 * through a symlink is stored by its real path, and only the resolver knows it.
 * An absolute folder, the shape `list_tasks`' own rows carry, resolves too.
 *
 * The lexical join is the fallback rather than the rule because a read must not
 * stop answering while a mount is briefly unavailable, and a folder deleted
 * since its tasks were filed still has tasks. What it cannot do is join a
 * relative folder to a mount this app has no root for, and that is refused
 * rather than answered: zero is "the backlog is clear", which is the one thing
 * an unknown must never read as.
 */
function taskListFolder(
  mountId: string,
  folder: string,
): { ok: true; folder: string; note: string | null } | { ok: false; error: string } {
  const resolved = resolveTaskFolder(mountId, folder);
  if (resolved.ok && resolved.folder) return { ok: true, folder: resolved.folder, note: null };
  const why = (resolved.ok ? `"${folder}" did not resolve` : resolved.error).replace(/\.$/, "");

  const mount = mountById(mountId);
  if (!mount && !path.isAbsolute(folder)) {
    return {
      ok: false,
      error:
        `${why}. A folder within a mount can only be matched once the mount ` +
        "is known. Call list_folders for both, or send the absolute folder a " +
        "list_tasks row carries.",
    };
  }
  const joined = mount ? path.resolve(mount.path, folder) : path.resolve(folder);
  return {
    ok: true,
    folder: joined,
    note:
      `${why}. Matched against ${joined} as written, without checking it on ` +
      "disk, so a task filed while the path resolved elsewhere is not counted.",
  };
}

/**
 * One task, whole — the brief unclipped, and the runs started for it.
 *
 * Refused by name where the id is not there, `taskRefusal`'s wording, so a
 * model that mistyped an id is told which tool has the right ones rather than
 * being handed an empty object it reads as an empty task.
 */
export function getTaskTool(args: Record<string, unknown>) {
  const notString = nonStringArg(args, "taskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  const malformed = malformedTaskId("chat", { taskId });
  if (malformed) return malformed;
  const task = getTask(taskId);
  if (!task) {
    // `taskRefusal`'s wording rather than one of this route's, so an id that is
    // not there reads the same here as it does when a proposal or an emission
    // names it. The board is read again on the miss path only. The id is the
    // point of this call, so "leave it out" is not offered.
    return text(
      taskRefusal(taskId, currentTaskKnowledge(), { mayOmit: false }) ?? "",
      true,
    );
  }

  const links = runLinksForTasks([task.id]).get(task.id);
  return text(
    JSON.stringify(
      {
        ...wholeBrief(task),
        origin: task.origin,
        mountId: task.mountId,
        folder: task.folder,
        parentTaskId: task.parentTaskId,
        createdByRunId: task.createdByRunId,
        claimedByRunId: task.claimedByRunId,
        claimedByOperator: task.claimedByOperator,
        completedByRunId: task.completedByRunId,
        // Runs started *for* this task, which is the link `taskIds` on a
        // proposal or an emission writes. Reported so a model can see the work
        // has been tried before proposing it again — and capped and counted
        // separately for the reason the diff names its omissions.
        runsStartedForIt: links?.runIds ?? [],
        runsStartedForItTotal: links?.runCount ?? 0,
        ...taskNeighbourhood(task.id),
        createdAt: new Date(task.createdAt).toISOString(),
        updatedAt: new Date(task.updatedAt).toISOString(),
      },
      null,
      1,
    ),
  );
}

/**
 * One task whole, for a work cycle: `get_task`'s answer narrowed to the rows
 * `list_my_tasks` names.
 *
 * **The scope is `taskVisibleToRun`'s and the run id is the token's.** A task
 * this run holds, in any status, or one open in the folder the run's own row
 * names — and a run with no folder gets only what it holds, for the reason
 * `tasksForRun` gives an empty `openInFolder` rather than the board. No
 * argument names a run, `complete_task`'s rule: one that did would be a work
 * cycle able to read every brief on the board by guessing an id.
 *
 * What it leaves out of `get_task`'s answer is the part that is about the rest
 * of the board — which runs were started for the task and which filed or closed
 * it are other runs' ids, and the placement is the folder this run is in.
 */
export function getMyTask(args: Record<string, unknown>, runId: string) {
  const notString = nonStringArg(args, "taskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  if (!taskId) {
    return text(
      "get_my_task needs the taskId of a task this run holds or one open in " +
        "its folder. list_my_tasks returns them under held and openInFolder.",
      true,
    );
  }

  const malformed = malformedTaskId("run", { taskId });
  if (malformed) return malformed;

  const task = taskVisibleToRun(runId, runFolder(runId).folder, taskId);
  if (!task) {
    // One sentence for another folder's task, another run's, a closed one and
    // an id on no row at all, and never `taskRefusal`'s "not on the board":
    // telling those apart is what would let a run probe the rest of the board
    // for which ids exist. It still names what the run *can* read, so a
    // mistyped id is a call to `list_my_tasks` rather than a dead end.
    return text(
      `get_my_task cannot read "${taskId}": it reads a task this run holds, ` +
        "or one open in the folder this run is working in, and nothing else on " +
        "the board. list_my_tasks shows the ids you can read, under held and " +
        "openInFolder.",
      true,
    );
  }

  return text(
    JSON.stringify(
      {
        ...wholeBrief(task),
        // Which half of `list_my_tasks` this came from, said rather than left
        // to be inferred from the status: only one half is closeable, and a
        // brief read whole reads like the task this run was given.
        held: task.claimedByRunId === runId,
        ...taskNeighbourhood(task.id),
        updatedAt: new Date(task.updatedAt).toISOString(),
      },
      null,
      1,
    ),
  );
}

/**
 * The brief, its thread and where it stands — what both whole-task doors return.
 *
 * One function under `get_task` and `get_my_task` rather than a copy in each, so
 * the two cannot come to disagree about what "whole" means: a door that
 * returned the body and not the notes would be a brief with the operator's
 * answers to it missing.
 */
function wholeBrief(task: Task) {
  const thread = listTaskComments(task.id, MAX_TOOL_TASK_COMMENTS);
  return {
    taskId: task.id,
    title: task.title,
    body: task.body,
    // The thread, because this is the unclipped door and a note the operator
    // wrote on a task is part of what the task asks for. Oldest first with the
    // oldest dropped when it does not fit — `listTaskComments` carries why that
    // end and not the other.
    comments: thread.comments.map(toolComment),
    commentsShown: thread.comments.length,
    commentsTotal: thread.total,
    status: task.status,
    operatorOnly: task.operatorOnly,
    needsFrontier: task.needsFrontier,
    priority: task.priority,
  };
}

/**
 * A task's dependencies both ways, as both whole-task doors carry them.
 *
 * The unclipped door for the neighbourhood as much as for the brief: `list_tasks`
 * carries two counts and this carries the tasks themselves, with the project each
 * one is in, because an edge may cross projects and "which repository is this
 * waiting on" is not answerable from an id.
 */
function taskNeighbourhood(taskId: string) {
  const neighbourhood = depsForTask(taskId);
  return {
    // `blockedByCount` is counted over every edge rather than over `dependsOn`,
    // which is capped — a model reading a ten-long list beside a count of twelve
    // is being told the list is short, and one reading a count derived from the
    // list would be told a task is ready when it is not.
    dependsOn: neighbourhood.dependsOn.map(toolTaskRef),
    dependsOnShown: neighbourhood.dependsOn.length,
    dependsOnTotal: neighbourhood.dependsOnCount,
    blockedByCount: neighbourhood.blockedByCount,
    blocks: neighbourhood.dependents.map(toolTaskRef),
    blocksShown: neighbourhood.dependents.length,
    blocksTotal: neighbourhood.dependentCount,
    // The sentence the shape cannot carry, `list_my_tasks`' note one tool
    // along: two arrays of task ids read as a queue unless something says
    // they are not.
    dependencyNote:
      "Dependencies are advisory. Nothing here holds a task back: one with " +
      "unfinished dependencies can still be claimed, started and closed.",
  };
}

/**
 * One note as a tool result carries it.
 *
 * `author` rather than a run id, because that pairing is the whole of what the
 * column records and a model handed a bare id would attribute a note to whoever
 * it guessed. The body is **whole** and not clipped, which is the one place this
 * departs from `bodyPreview` beside it. `get_my_task` would now return the rest
 * of a clipped note, but a note is the part of a task that changes between
 * cycles — the operator answering something the run asked — and `list_my_tasks`
 * is what a run re-reads before it acts. A clip there is an answer the run has
 * to notice is short and go and fetch, and the one it does not notice is an
 * instruction it acts on half of.
 */
/**
 * The other end of a dependency as a tool result carries it.
 *
 * The status is here because the blocked reading is derived from it and a model
 * handed ids alone would have to call `get_task` per neighbour to find out what
 * it is waiting on. The project is here because an edge may cross projects, and
 * a dependency in another repository is the case where "which one" decides
 * whether the model can do anything about it at all.
 */
function toolTaskRef(ref: TaskDepRefDTO) {
  return {
    taskId: ref.id,
    title: ref.title,
    status: ref.status,
    mountId: ref.mountId,
    folder: ref.relPath,
  };
}

function toolComment(comment: TaskComment) {
  return {
    author: comment.author,
    authorRunId: comment.authorRunId,
    body: comment.body,
    at: new Date(comment.createdAt).toISOString(),
  };
}

/**
 * A task id that cannot be one, refused for its shape — or null when every id
 * given is shaped like one.
 *
 * **Asked before any lookup, in every board tool that takes an id, and it says
 * nothing about the board.** The commonest way a caller reaches a task refusal is
 * an id cut to its first eight characters, copied out of a brief that
 * abbreviated it; looked up as written that is on no row, and the sentence a
 * lookup gives for that — "not yours", "not on the board" — names the wrong
 * cause and sends the caller to re-read a list whose ids were never the
 * problem. A sentence about an id's length is the same for every id of that
 * length on every install, so a work cycle can be given it without the one-
 * sentence rule for "not yours" and "not there" being weakened.
 *
 * The pointer at the end is the tool the *subject has*: a run has no
 * `list_tasks`, and a refusal naming a tool the gate then refuses is a dead end
 * of this app's own making.
 */
function malformedTaskId(subject: "run" | "chat", ids: Record<string, string>) {
  for (const [field, value] of Object.entries(ids)) {
    const problem = taskIdShapeRefusal(value);
    if (!problem) continue;
    return text(
      `${field}: ${problem} ` +
        (subject === "run"
          ? "Copy the full id from list_my_tasks, under held or openInFolder."
          : "Copy the full id from list_tasks or get_task."),
      true,
    );
  }
  return null;
}

/**
 * Write a note on a task, as whichever subject is asking.
 *
 * **The author is the subject's and never the call's**, which is this tool's
 * whole authorisation and the reason both callers go through one function: two
 * handlers would be two places an actor is assembled, and the one that got it
 * wrong would produce a thread saying the operator wrote what a model did.
 * `normalizeTaskCommentInput` refuses an `author` off the wire by name for the
 * same reason.
 *
 * **It moves nothing**, and nothing here may make it: no `updateTask`, and in
 * particular no touch of `tasks.updated_at`, which the board sorts on — a note
 * that reordered the board would read as a move on every surface drawing it.
 * `taskTransitionRefusal` stays the whole of the board's authority model and
 * this is not a second answer to it.
 *
 * A task that is not there is refused in `taskRefusal`'s wording for a chat, so
 * a mistyped id reads the same as it does at `get_task`, at a proposal and at an
 * emission. A work cycle never gets that far: `commentOnTaskForRun` refuses it
 * first, and the sentence it falls back to here is that function's own rather
 * than `taskRefusal`'s, which names a tool a run does not have.
 */
function commentOnTask(
  args: Record<string, unknown>,
  actor: TaskActor,
  chatId?: string,
) {
  const taskId = String(args.taskId ?? "").trim();
  const written = addTaskComment(taskId, args, actor);

  if (!written.ok) {
    if (written.kind === "missing") {
      return actor.kind === "run"
        ? runCommentRefusal(taskId)
        : text(
            taskRefusal(taskId, currentTaskKnowledge(), { mayOmit: false }) ?? "",
            true,
          );
    }
    return text(written.error, true);
  }

  const task = getTask(taskId);
  if (chatId) {
    // On the thread, `create_task`'s rule: the operator's transcript is where
    // anything the chat wrote outside the conversation has to appear, or a task
    // that grew a note has no trace on the page that grew it.
    appendMessage(
      chatId,
      "system",
      `The chat wrote a note on the task “${task?.title ?? taskId}”. Nothing ` +
        "about the task itself changed.",
    );
  }

  return text(
    `Written on “${task?.title ?? taskId}”. The note is permanent and cannot ` +
      "be edited or deleted. Nothing about the task changed — it has the same " +
      "status, the same priority and the same owner it had before.",
  );
}

/**
 * Write a note on a task, as a chat: the id's shape, then `commentOnTask`.
 *
 * Not narrowed to a scope — a chat reads the whole board through `get_task`
 * with an operator at the keyboard, and writes on what it reads.
 */
export function commentOnTaskForChat(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "taskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  const malformed = malformedTaskId("chat", { taskId });
  if (malformed) return malformed;
  return commentOnTask(args, { kind: "chat" }, chatId);
}

/**
 * The one sentence a work cycle gets for a note it may not write.
 *
 * "Not yours" and "not there" read the same, `get_my_task`'s rule for its
 * reason, so this cannot be used to probe the board for which ids exist; and
 * it names `list_my_tasks`, the tool a run has, as where the writable ids are.
 */
function runCommentRefusal(taskId: string) {
  return text(
    `comment_on_task cannot write on "${taskId}": a run writes notes on a ` +
      "task it holds, or one open in the folder it is working in, and nothing " +
      "else on the board, because a note is permanent and signed by this run " +
      "and another run's task or another project's is not this run's work. " +
      "list_my_tasks shows the ids you can write on, under held and " +
      "openInFolder.",
    true,
  );
}

/**
 * Write a note on a task, as a work cycle: `commentOnTask` behind
 * `get_my_task`'s scope.
 *
 * **A run writes where it may read, and nowhere else.** The scope is
 * `taskVisibleToRun` — a task this run holds, or one open in its own folder —
 * and the run id is the token's. Checking only that the task existed let a run
 * sign a permanent note on any task on the board, and an id is no barrier: every
 * run can read its siblings' transcripts, where the ids are. A note on a task
 * another run holds reaches that run whole through its own `list_my_tasks`, so
 * the wider rule was one run able to put instructions in front of another, from
 * work nobody pointed at it; a note on another project's task is a sentence about
 * work this run is not doing. Sharing `get_my_task`'s predicate means "can read"
 * and "can write on" cannot drift apart.
 *
 * "Not yours" and "not there" are one sentence, `get_my_task`'s rule, so this
 * cannot be used to probe the board for which ids exist — which is also why a
 * missing id never reaches `taskRefusal`, whose wording tells the two apart. An
 * id that is not shaped like one is refused first, for its shape: that says
 * nothing about the board.
 */
export function commentOnTaskForRun(args: Record<string, unknown>, runId: string) {
  const notString = nonStringArg(args, "taskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  const malformed = malformedTaskId("run", { taskId });
  if (malformed) return malformed;
  if (!taskVisibleToRun(runId, runFolder(runId).folder, taskId)) {
    return runCommentRefusal(taskId);
  }
  return commentOnTask(args, { kind: "run", runId });
}

/**
 * The one sentence a work cycle gets for an edge it may not draw.
 *
 * Names neither id and says nothing of whether either exists, because the run
 * sent two and an answer that singled one out is the probe: "this one is not
 * there" and "this one is not yours" would be told apart by anyone who tried
 * each in turn. `list_my_tasks`, the tool a run has, is where usable ids are.
 */
const RUN_DEPENDENCY_REFUSAL =
  "add_task_dependency cannot record that: a run draws an edge only between " +
  "two tasks it may read — each one it holds, or open in the folder it is " +
  "working in — and nothing else on the board. list_my_tasks shows the ids " +
  "you can use, under held and openInFolder. Nothing was recorded.";

/**
 * Record that one task waits for another, as a work cycle: `recordTaskDependency`
 * behind `get_my_task`'s scope on **both** ids.
 *
 * The edge gates nothing, which is why this door was once only "both ids
 * exist" — and that left a run token able to draw an edge between any two tasks
 * on the board, in any folder, tasks other runs hold included, with ids that are
 * no secret (every run can read its siblings' transcripts). An edge reaches the
 * run that holds the task it waits on: `list_my_tasks` shows `waitingFor` with
 * the other end's id, title and status on `held`. So a run is held to what it
 * may read, `commentOnTaskForRun`'s rule and `taskVisibleToRun`'s predicate, and
 * is refused in one sentence that does not say which id failed or whether either
 * exists. A chat is not narrowed: `addTaskDependencyForChat`.
 *
 * The loop refusal names the tasks in the loop it found, and a loop can run
 * through tasks this run may not read, so `describe` names only the ones it can
 * and calls the rest what they are — a title in that sentence would be a read
 * of exactly what the scope above refuses.
 */
export function addTaskDependencyForRun(args: Record<string, unknown>, runId: string) {
  const notString = nonStringArg(args, "taskId", "dependsOnTaskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  const dependsOn = String(args.dependsOnTaskId ?? "").trim();
  const malformed = malformedTaskId("run", { taskId, dependsOnTaskId: dependsOn });
  if (malformed) return malformed;

  const folder = runFolder(runId).folder;
  if (!taskVisibleToRun(runId, folder, taskId) || !taskVisibleToRun(runId, folder, dependsOn)) {
    return text(RUN_DEPENDENCY_REFUSAL, true);
  }

  return recordTaskDependency(taskId, dependsOn, {
    kind: "run",
    describe: (id) => {
      const task = taskVisibleToRun(runId, folder, id);
      return task ? `“${task.title}”` : "a task this run may not read";
    },
  });
}

/** Record that one task waits for another, as a chat: the ids' shape, then the write. */
export function addTaskDependencyForChat(args: Record<string, unknown>, chatId?: string | null) {
  const notString = nonStringArg(args, "taskId", "dependsOnTaskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  const dependsOn = String(args.dependsOnTaskId ?? "").trim();
  const malformed = malformedTaskId("chat", { taskId, dependsOnTaskId: dependsOn });
  if (malformed) return malformed;
  return recordTaskDependency(taskId, dependsOn, { kind: "chat", chatId });
}

/**
 * Record that one task waits for another, once the door in front of it has
 * decided the caller may.
 *
 * **It gates nothing, and the reply says so every time.** That sentence is not
 * politeness: the failure this tool can produce is a model drawing an edge and
 * then behaving as though something were now blocked — stopping work on a task
 * it holds, or reporting to the operator that a run cannot start. Nothing in
 * this app reads the table when a run starts, when a task is claimed or when one
 * is closed, so a reply that merely confirmed the write would leave the model's
 * own reading of what it had just done unanswered.
 *
 * One function for both subjects, where `commentOnTask` needs the actor: an edge
 * records no author, so there is nothing here that differs by who is asking and
 * a second writer would be a second place the loop refusal has to live.
 *
 * A chat's missing id is refused in `taskRefusal`'s wording, without its "leave
 * it out" — both ids are the point of the call — so a mistyped id reads the same
 * as it does at `get_task`. Which of the two is missing is answered first,
 * because "no such task" about the wrong end of the pair sends a model
 * re-reading the list it took the right one from. A run is never told which: it
 * does not reach this branch, and if it ever did the sentence is its own.
 */
function recordTaskDependency(
  taskId: string,
  dependsOn: string,
  who:
    | { kind: "chat"; chatId?: string | null }
    | { kind: "run"; describe: (id: string) => string },
) {
  const written = addTaskDep(
    taskId,
    dependsOn,
    who.kind === "run" ? who.describe : undefined,
  );
  if (!written.ok) {
    if (written.kind === "missing") {
      if (who.kind === "run") return text(RUN_DEPENDENCY_REFUSAL, true);
      return text(
        taskRefusal(getTask(taskId) ? dependsOn : taskId, currentTaskKnowledge(), {
          mayOmit: false,
        }) ?? written.error,
        true,
      );
    }
    return text(written.error, true);
  }

  const waiter = getTask(taskId);
  const blocker = getTask(dependsOn);
  const pair = `“${waiter?.title ?? taskId}” waits for “${blocker?.title ?? dependsOn}”`;

  if (who.kind === "chat" && who.chatId) {
    // On the thread, `commentOnTask`'s rule: the operator's transcript is where
    // anything the chat did outside the conversation has to appear, or a board
    // that grew an edge has no trace on the page that grew it.
    appendMessage(
      who.chatId,
      "system",
      `The chat recorded that ${pair}. Nothing about either task changed, and ` +
        "nothing is held back by it.",
    );
  }

  return text(
    (written.created
      ? `Recorded: ${pair}.`
      : `Already recorded: ${pair}. Nothing was written.`) +
      " This changes nothing about either task: the same statuses, the same " +
      "owners, and the one that waits can still be claimed, worked and " +
      "completed exactly as before. It is shown on the board so a person can " +
      "see the ordering. Only the operator can remove it.",
  );
}

/**
 * File a task on the operator's board.
 *
 * **The one write on this surface that is not a proposal**, and what makes it
 * defensible is the same property the two proposal tools have: it starts
 * nothing. A row in `tasks` claims no folder, consumes no concurrency slot,
 * spawns nothing and is invisible to every guard — so there is nothing here for
 * an approval step to hold back, and asking for one would only teach an operator
 * to click through a dialog that never mattered.
 *
 * It files as `open` and can reach no other status. That is enforced twice and
 * neither is decoration: there is no `status` on the schema, and
 * `normalizeTaskInput` refuses one **by name** if a model sends it regardless —
 * the same door the operator's own POST goes through. Which actor may move a
 * task to which status is `taskTransitionRefusal`, and this route deliberately
 * is not a second answer to it: a chat turn that could write `done` would be a
 * model closing the operator's work on its own say-so, from a surface whose
 * whole design is that a person decides whether anything happens.
 */
export function createTaskTool(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "parentTaskId");
  if (notString) return notString;
  // Ahead of `createTask`'s "No such task to file this under", which would name
  // the wrong cause for an id cut to its first eight characters.
  const named = String(args.parentTaskId ?? "").trim();
  const malformed = named ? malformedTaskId("chat", { parentTaskId: named }) : null;
  if (malformed) return malformed;

  const parsed = normalizeTaskInput(args, {
    // Stated here rather than read off the body, `OPERATOR`'s rule on the
    // task routes: a field that could name a different origin would be a model
    // filing work as though the operator had written it down themselves.
    origin: "chat",
    // Null because a chat turn is not a run. `createdByRunId` records the run
    // that filed a task and there is none here — the chat is a conversation,
    // and `chatId` is not a run id however much a column would take it.
    createdByRunId: null,
  });
  if (!parsed.ok) return text(parsed.error, true);

  const created = createTask(parsed.value);
  // A parent id that is not on the board arrives here, not above: only the
  // write knows whether the row it would be filed under exists. Said back
  // rather than dropped, `agentRefusal`'s rule.
  if (!created.ok) return text(created.error, true);
  const task = created.task;
  // On the thread, for `save_template`'s reason: the operator's transcript is
  // where anything the chat wrote outside the conversation has to appear, or a
  // board that grew a row has no trace on the page that grew it.
  appendMessage(
    chatId,
    "system",
    `The chat filed a task on the board: “${task.title}”. It is open and ` +
      (task.operatorOnly
        ? "marked operator-only, so no run will claim it."
        : "nothing is running for it."),
  );
  // Two different next steps, because naming an operator-only task in taskIds
  // is refused: a reply that offered `propose_run` for one would send the model
  // straight into that refusal.
  return text(
    `Filed “${task.title}” (id ${task.id}) on the board as open. ` +
      (task.operatorOnly
        ? "It is marked operator-only: no run will claim it and propose_run " +
          "refuses it in taskIds, so it waits for the operator, and only they " +
          "can clear the mark. "
        : "Nothing is running for it and nothing will until somebody starts " +
          "it — name this id in taskIds on a propose_run to link a run to it. ") +
      "You cannot close it; that is the operator's press or the run that does " +
      "the work.",
  );
}

/* ------------------------------------------------------------------ */
/* The board, as one work cycle sees it                                */
/* ------------------------------------------------------------------ */

/**
 * Where a run is working: the folder it reads the board for, and the pair it may
 * file a task against.
 *
 * `runs.folder` and not `runs.work_dir`: an isolated run works in a checkout
 * under `.uf-worktrees` that exists for the length of the run, and a task filed
 * against it would name a directory nobody can find afterwards. The folder is
 * the project, which is what a backlog is about.
 *
 * **The read's folder and the write's pair are separate answers, and collapsing
 * them is a bug.** `folder` is a string compared against `tasks.folder`, which
 * needs no mount; `filing` is the `mount_id`/`folder` pair `normalizeTaskInput`
 * proves, and that door refuses **half a pair** by design. `describeFolder`
 * returns a null `mountId` for a path under no configured mount — a mount the
 * operator renamed or removed while a run was in flight, which is a thing that
 * happens — so passing its `mountId` through beside a non-null folder would
 * refuse every `create_task` that run made, for a reason the model can do
 * nothing about and over a field it never named. An unplaced task is still a
 * task and the brief is the part that matters, so filing drops **both** when the
 * mount cannot be identified while the read keeps the folder.
 *
 * All three are null when the run is gone — a run deleted mid-cycle — and
 * callers treat that as "no folder" rather than throwing: a token whose run row
 * has vanished is still a token that must not reach another run's work, and
 * every rule keyed on the run id is unaffected by this.
 */
function runFolder(runId: string): {
  folder: string | null;
  filing: { mountId: string; folder: string } | null;
} {
  const run = getRun(runId);
  if (!run?.folder) return { folder: null, filing: null };
  const mountId = describeFolder(run.folder).mountId;
  return {
    folder: run.folder,
    filing: mountId ? { mountId, folder: run.folder } : null,
  };
}

/**
 * What this run holds and what is open beside it.
 *
 * Deliberately two lists rather than one board: `held` is what this run may
 * complete, `openInFolder` is what it should read before filing. Naming them
 * apart in the payload is what stops a model completing something it merely saw
 * — the ids are in the same shape, and a single flat list is an invitation.
 *
 * A `query` narrows `openInFolder` alone, and is echoed back when one was
 * applied: `openInFolderTotal` then counts matches rather than the folder, and
 * a model reading a total of 2 with nothing saying it searched would take the
 * backlog for nearly empty.
 */
export function listMyTasks(args: Record<string, unknown>, runId: string) {
  const notString = nonStringArg(args, "query");
  if (notString) return notString;
  const { folder } = runFolder(runId);
  const query = String(args.query ?? "").trim().slice(0, MAX_TASK_QUERY) || null;
  const mine = tasksForRun(runId, folder, query);
  // One pair of queries for the held rows, not one per row: unlike the threads
  // below, this read answers for a whole set at a time and there is no reason
  // to pay the N+1 the board's own listing refuses. `openInFolder` is
  // deliberately not in it — see the note beside `held`.
  const deps = depsForTasks(mine.held.map((t) => t.id));
  const flagged = [...mine.held, ...mine.openInFolder].some((t) => t.needsFrontier);

  return text(
    JSON.stringify(
      {
        // `taskListItemDTO`'s clip, for its reason: one rule about where a brief
        // is cut, read by the operator's board and by this tool alike.
        held: mine.held.map((t) => {
          const row = taskListItemDTO(t);
          // The thread on `held` and deliberately not on `openInFolder`: a note
          // is what the operator said about the task *this run is doing*, and
          // it is the only way one reaches a cycle — the appended system prompt
          // is frozen against the cached prefix and cannot carry a thread that
          // changes between cycles. Notes on a task the run may not act on
          // would be tokens spent on somebody else's conversation.
          //
          // One query per held row rather than one for the set. `held` is
          // capped at `MAX_RUN_TASKS` and this is a tool call rather than a
          // ten-second poll, so the N+1 the board's own listing refuses is
          // bounded here at twenty reads nothing repeats.
          const thread = listTaskComments(t.id, MAX_TOOL_TASK_COMMENTS);
          const neighbourhood = deps.get(t.id);
          return {
            taskId: row.id,
            title: row.title,
            bodyPreview: row.body,
            bodyClipped: row.body.length < t.body.length,
            status: row.status,
            priority: row.priority,
            // Only when set, on both halves: the result is paid for by the token
            // on every call, and the note below says what its absence means. A
            // held task carries it when the operator marked it after the claim
            // was written — the claim stands, and the run should know whose
            // work the operator thinks it is.
            ...(t.operatorOnly ? { operatorOnly: true } : {}),
            ...(t.needsFrontier ? { needsFrontier: true } : {}),
            comments: thread.comments.map(toolComment),
            commentsShown: thread.comments.length,
            commentsTotal: thread.total,
            // What this task is recorded as waiting for, on `held` and
            // deliberately not on `openInFolder` — the thread's split one field
            // up, for its reason: this is context for the work this run is
            // doing, where an ordering on a task it may only read about is
            // tokens spent on somebody else's board.
            //
            // It is **not** a reason to stop. Nothing here holds the task back
            // and the note below says so: a run that read "waiting for" as
            // "blocked" would leave the work it was started for undone and
            // report that it could not proceed, which is the one expensive
            // misreading this field can produce.
            waitingFor: (neighbourhood?.dependsOn ?? []).map(toolTaskRef),
            waitingForUnfinished: neighbourhood?.blockedByCount ?? 0,
            waitingForTotal: neighbourhood?.dependsOnCount ?? 0,
          };
        }),
        openInFolder: mine.openInFolder.map((t) => {
          const row = taskListItemDTO(t);
          return {
            taskId: row.id,
            title: row.title,
            bodyPreview: row.body,
            bodyClipped: row.body.length < t.body.length,
            priority: row.priority,
            // Marked rather than left out: this half is what a run reads so it
            // does not file a duplicate, and an operator-only task is still a
            // task somebody already wrote down.
            ...(t.operatorOnly ? { operatorOnly: true } : {}),
            ...(t.needsFrontier ? { needsFrontier: true } : {}),
          };
        }),
        // Said rather than left to be inferred from a list that stops, the rule
        // every other list tool here follows: a run shown twenty of sixty files
        // the duplicate it read the list to avoid.
        openInFolderShown: mine.openInFolder.length,
        openInFolderTotal: mine.openInFolderTotal,
        ...(query ? { query } : {}),
        folder,
        // The sentence the shape cannot carry. A model reading two arrays of
        // ids will reach for the nearest one, and only one of them is closeable.
        note:
          "complete_task and release_task work on held only. If you cannot " +
          "finish a held task, release it with the reason rather than leaving " +
          "it held. Nothing here can close, claim or drop anything in " +
          "openInFolder — comment_on_task if one of those needs a note, or " +
          "create_task if it is work of its own. A task marked operatorOnly " +
          "needs something no run in this container has and waits for the " +
          "operator; unmarked tasks are work a run can take. waitingFor " +
          "is a record of ordering and holds nothing back: carry on with the " +
          "task you were given even if something it waits for is unfinished, " +
          "and say in your reply if that turns out to be why you could not. " +
          "bodyPreview is clipped wherever bodyClipped is true: get_my_task " +
          "returns the whole brief of any task here, with its notes." +
          // Only when a row carries the flag, for the flag's own reason above:
          // this sentence is paid for on every call that shows it.
          (flagged
            ? " A task marked needsFrontier is beyond a local model: no local " +
              "run is started on it, and a Claude run still can be."
            : ""),
      },
      null,
      1,
    ),
  );
}

/**
 * The refusal `complete_task` and `release_task` give for a task this run does
 * not hold — or null to go on: for the run's own task, in any status, and for
 * the two cases the move already answers without a title, an id on no row and a
 * task another run or the operator has claimed, whose refusal names the holder.
 *
 * **It can refuse and never permit.** The authority is still
 * `taskTransitionRefusal`, asked by `updateTask` against the row's own
 * `claimed_by_run_id`, and nothing here lets through a move it refuses. What
 * this changes is what a run is *told* about a task that is not its own. That
 * rule lets `from === to` through for every actor, so `complete_task` on a task
 * another run had closed answered "Marked … done. It is recorded as completed
 * by this run" with the row unchanged, which the run then reported to the
 * operator; and `releaseTask` refused an open task with a sentence quoting its
 * title. Both answered for any id on the board, in any project, which made two
 * writes bounded to what this run holds into a read of titles wider than
 * `get_my_task`'s (`docs/agent/security.md`). So the sentence names no title,
 * and the check is at this door rather than in the rule, where `from === to`
 * stays a no-op for every other caller.
 */
function notHeldByRun(tool: "complete_task" | "release_task", taskId: string, runId: string) {
  const task = getTask(taskId);
  if (!task || task.claimedByRunId === runId || task.status === "claimed") return null;
  const verb = tool === "complete_task" ? "complete" : "release";
  return text(
    `${tool} cannot ${verb} "${taskId}": this run does not hold it, and a run ` +
      `may ${verb} only a task claimed in its own name. list_my_tasks shows the ` +
      "tasks this run holds, under held. Nothing was changed.",
    true,
  );
}

/**
 * Close a task this run holds, or start the check that decides whether it may
 * be closed.
 *
 * **The run id is the token's, never the call's**, which is the whole of the
 * authorisation here and the one line in this file not to change without reading
 * `docs/agent/security.md`: a work cycle that could complete a task it does not
 * hold could close the whole board.
 *
 * **The authority is unchanged and that is deliberate.** `updateTask` with this
 * run as the actor is still the only door, so `taskTransitionRefusal` is still
 * the whole of the board’s authority model: a validation can *delay* a close
 * this run could have made and can never make one it could not, and
 * `notHeldByRun` only words a refusal. The refusals below are the same, in the
 * same words, whether or not the check is on.
 *
 * **What the model is told when the check starts is a fact and not a
 * promise.** It is not told that a verdict will re-open anything, and it is not
 * told to wait: it is told the task is not closed yet, and what to do about a
 * reading it disagrees with. A tool result that said "this will be confirmed
 * shortly" would have the model call `list_my_tasks` in a loop to find out.
 */
export async function completeTaskForRun(args: Record<string, unknown>, runId: string) {
  const notString = nonStringArg(args, "taskId");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  if (!taskId) {
    return text(
      "complete_task needs the taskId of a task this run holds. list_my_tasks " +
        "returns them under held.",
      true,
    );
  }

  const malformed = malformedTaskId("run", { taskId });
  if (malformed) return malformed;
  const notHeld = notHeldByRun("complete_task", taskId, runId);
  if (notHeld) return notHeld;

  // Answered from the row, because the close below restates `done` as
  // `taskTransitionRefusal`'s allowed no-op and would then report a close this
  // call never made. Past `notHeldByRun` the run holds the task, but the
  // operator may have closed it from the board — which leaves the run column
  // set — and the run repeats what it is told here to them.
  const before = getTask(taskId);
  if (before?.status === "done") {
    return text(
      before.completedByRunId === runId
        ? `“${before.title}” is already done, and it is recorded as completed by ` +
            "this run. Nothing was changed."
        : `“${before.title}” is already done: the operator closed it, not this ` +
            "run. Nothing was changed.",
    );
  }

  const outcome = await completeTaskWithValidation(taskId, runId);

  if (outcome.kind === "refused") {
    // `missing` and `refused` are told apart by `tasks.ts` and both are the
    // model's own error to read: an id that is not there is a mistyped id, and a
    // refusal names the run that actually holds the task.
    return text(outcome.error, true);
  }

  if (outcome.kind === "checking" || outcome.kind === "queued") {
    const reading =
      outcome.kind === "checking"
        ? "What this run has committed to its branch is being read against what " +
          "the task asks for"
        : `${outcome.ahead === 0 ? "It is next in line" : `${outcome.ahead === 1 ? "One check is" : `${outcome.ahead} checks are`} ahead of it, one at a time`}; ` +
          "then what this run has committed to its branch is read against what " +
          "the task asks for";
    return text(
      `“${outcome.task.title}” is **not closed yet**. ${reading}, and the task ` +
        "closes by itself if that reading finds everything there.\n\n" +
        "Two things follow. Anything you have changed but not committed is not " +
        "on the branch and cannot be seen, so commit it now if it is part of " +
        "the work. And if the reading comes back saying something is missing, " +
        "you will be told what, and the task stays yours — you do not need to " +
        "call this tool again to find out.",
    );
  }

  return text(
    `Marked “${outcome.task.title}” done. It is recorded as completed by this run. ` +
      (outcome.note
        ? `It was closed without being checked, because ${outcome.note}. `
        : "") +
      "If it turns out not to be finished, say so in your reply — you cannot " +
      "re-open it, and only the operator can.",
  );
}

/**
 * Give back a task this run holds, with the reason on it.
 *
 * `completeTaskForRun`'s rule and for its reason: the run id is the token's and
 * no argument names one. Past `notHeldByRun`, which refuses a task this run
 * does not hold without naming it, every refusal is `tasks.ts`' sentence rather
 * than one written here — `releaseTask` asks `updateTask`, which asks
 * `taskTransitionRefusal` and `operatorOnlyRefusal`, and this adds nothing to
 * either. The move and the note are one transaction in `taskRelease.ts`.
 */
export function releaseTaskForRun(args: Record<string, unknown>, runId: string) {
  // `reason` too, or a wrapped one is read as none and told it needs one.
  const notString = nonStringArg(args, "taskId", "reason");
  if (notString) return notString;
  const taskId = String(args.taskId ?? "").trim();
  if (!taskId) {
    return text(
      "release_task needs the taskId of a task this run holds. list_my_tasks " +
        "returns them under held.",
      true,
    );
  }
  const malformed = malformedTaskId("run", { taskId });
  if (malformed) return malformed;
  const notHeld = notHeldByRun("release_task", taskId, runId);
  if (notHeld) return notHeld;

  // Refused rather than coerced, `listTasksTool`'s reason: "false" is truthy,
  // and a coercion would hand the task to the operator when the model said not
  // to.
  const operatorOnly = args.operatorOnly ?? false;
  const needsFrontier = args.needsFrontier ?? false;
  for (const [field, value] of [
    ["operatorOnly", operatorOnly],
    ["needsFrontier", needsFrontier],
  ] as const) {
    if (typeof value !== "boolean") {
      return text(
        `${field} must be true or false; got ${JSON.stringify(value)}. ` +
          "Nothing was released.",
        true,
      );
    }
  }

  const released = releaseTask(taskId, runId, {
    reason: typeof args.reason === "string" ? args.reason : "",
    operatorOnly: operatorOnly === true,
    needsFrontier: needsFrontier === true,
  });
  if (!released.ok) {
    return text(
      released.kind === "missing"
        ? `No task with id ${taskId}. list_my_tasks returns the ones this run holds.`
        : `${released.error} Nothing was released.`,
      true,
    );
  }

  return text(
    `Released “${released.task.title}”: it is open again and held by no run, ` +
      "and your reason is on it as a note from this run. " +
      (released.task.operatorOnly
        ? "It is marked operator-only, so no run will claim it until the " +
          "operator clears that. "
        : released.task.needsFrontier
          ? "It is marked needs-frontier, so no local run is started on it " +
            "until the operator clears that; the Claude run started for it " +
            "reads your note first. "
          : "The next run started for it reads your note first. ") +
      "You no longer hold it and cannot complete it. Say in your reply that " +
      "you released it and why.",
  );
}

/**
 * File a task a run found while doing something else.
 *
 * Three of the four fields that place it are taken from the token rather than
 * from the call, and none of them is on the schema: the origin, the run that
 * filed it, and the folder. The fourth, `parentTaskId`, defaults to the first
 * task this run was started for — the trail back to what was being done when
 * the thing was noticed, which is the whole reason the column exists. A run
 * working several can name which one; the first is the default because it is the
 * one the caller put first.
 *
 * The parent is dropped rather than refused when the task it names is gone. A
 * run whose brief the operator deleted mid-flight would otherwise have every
 * `create_task` refused by `createTask`'s dangling-parent check, which is the
 * one path where the thing worth keeping — the new brief — is lost to the state
 * of a row it is only annotated with. That is for an id shaped like one: a
 * malformed parent is refused first, because it names nothing on any install
 * and the run is the one who can fix it.
 */
export function createTaskForRun(args: Record<string, unknown>, runId: string) {
  // Here rather than left to `normalizeTaskInput`, which never sees the call's
  // parent: this door replaces it below with the one it resolved.
  const notString = nonStringArg(args, "parentTaskId");
  if (notString) return notString;
  const { filing } = runFolder(runId);
  const named = String(args.parentTaskId ?? "").trim();
  // Before the drop below, which is for a parent that was well-formed and has
  // since been deleted. A malformed one is a mistake the run can fix, and
  // dropping it files the task parentless with no message — the trail back that
  // the column exists for lost without anyone being told.
  const malformed = named ? malformedTaskId("run", { parentTaskId: named }) : null;
  if (malformed) return malformed;
  const inherited = tasksLinkedToRun(runId)[0];
  const parent = named || inherited?.id || null;

  const parsed = normalizeTaskInput(
    {
      ...args,
      // Never off the call: a run has no `list_folders` and no way to name a
      // folder it was not pointed at, and a folder off the wire would be one
      // more place `resolveWorkspaceFolder` has to be re-proved from. Both or
      // neither — `runFolder` carries why.
      mountId: filing?.mountId ?? null,
      folder: filing?.folder ?? null,
      parentTaskId: parent && getTask(parent) ? parent : null,
    },
    {
      // Stated here rather than read off the body, `createTaskTool`'s rule: an
      // origin that could arrive in a call is a run able to file work as though
      // a person had written it down.
      origin: "run",
      createdByRunId: runId,
    },
  );
  if (!parsed.ok) return text(parsed.error, true);

  const created = createTask(parsed.value);
  if (!created.ok) return text(created.error, true);

  // Says where it landed rather than asserting a folder, because a run under a
  // mount the operator has since removed files an unplaced task and a message
  // claiming otherwise would send the model looking for it on a project board.
  return text(
    `Filed “${created.task.title}” (id ${created.task.id}) on the board as ` +
      (created.task.folder
        ? `open, against ${created.task.folder}. `
        : "open, against no project — this run's folder is under no mount the " +
          "app currently has, so the brief is on the board unplaced. ") +
      (created.task.operatorOnly
        ? "It is marked operator-only, so it waits for the operator. "
        : "") +
      "Nothing is running for it and nothing will until somebody starts it — " +
      "carry on with the work you were given, and say in your reply that you " +
      "filed it.",
  );
}

/**
 * `request_stack`: answer from the receipts, or record the request and the wait.
 *
 * The run is parked by the loop at its next cycle boundary, off the record this
 * writes — not here, because the cycle that called this is still running and
 * only the loop may end it. The reply says so in as many words, since a model
 * that is told "recorded" and nothing else carries on working.
 *
 * The draft is checked by the applier's own parser and the verdict goes to the
 * agent here and to the operator on the request, recomputed each time it is
 * shown rather than stored, so it is always this image's parser speaking.
 */
export async function requestStackForRun(args: Record<string, unknown>, runId: string) {
  const checked = normalizeStackRequest(args);
  if (!checked.ok) return text(checked.error, true);
  const input = checked.value;
  const run = getRun(runId);
  if (!run) return text("This run is no longer on record.", true);

  const outcome = recordStackRequest({
    runId,
    input,
    receipts: readReceipts().receipts,
    waitsSoFar: run.stack_waits,
  });

  switch (outcome.kind) {
    case "installed":
      return text(
        `Already installed, so nothing was recorded: ${outcome.stacks
          .map((stack) => `${stack.name} (${stack.binaries.join(", ")})`)
          .join("; ")}. ` +
          "Those commands are on PATH and allowed in this work cycle. If one is " +
          "not found, say so in your reply rather than asking again.",
      );
    case "incomplete":
      return text(
        `A stack called "${outcome.stack.name}" is installed and provides ` +
          `${outcome.stack.binaries.join(", ") || "no commands"}, but not ` +
          `${outcome.missing.join(", ")}. Nothing was recorded. To ask for ` +
          `${outcome.missing.length === 1 ? "that" : "those"}, call request_stack ` +
          "again under a different name.",
      );
    case "waits-spent":
      return text(
        `This run has already waited for a stack ${outcome.waits} times, which is ` +
          "as many as one run may, so nothing was recorded. Continue without " +
          `${input.name} if you can. If you cannot finish without it, say what you ` +
          "would have used it for and reply with exactly NEEDS_REVIEW on its own line.",
        true,
      );
    case "declined-before":
      return text(
        `The operator already declined a request for "${input.name}" from this ` +
          "run, so nothing was recorded. Continue without it if you can. If you " +
          "cannot finish without it, say what you would have used it for and " +
          "reply with exactly NEEDS_REVIEW on its own line.",
        true,
      );
  }

  emitRunEvent({
    runId,
    ts: Date.now(),
    kind: "log",
    payload: {
      message: `Asked the operator for a stack: ${input.name} (${input.binaries.join(", ")}).`,
    },
  });

  const draft = input.draft === null ? null : await checkStackDraft(input.name, input.draft);
  return text(
    [
      outcome.kind === "filed"
        ? `Recorded a request for the stack "${input.name}" (${input.binaries.join(", ")}).`
        : outcome.alreadyAttached
          ? `This run is already waiting on the request for "${input.name}"; your binaries and reason are updated on it.`
          : `A request for "${input.name}" was already waiting for the operator, and this run is now waiting on it too, with your binaries and reason.`,
      draft === null
        ? null
        : draft.kind === "accepted"
          ? "Your draft would be accepted by the format check the server runs at boot; the operator still decides whether to install it."
          : draft.kind === "refused"
            ? `Your draft would be refused at boot: ${draft.reason}. The operator sees that too.`
            : `Your draft could not be checked here (${draft.reason}); the operator sees it unchecked.`,
      outcome.kind === "attached" && input.draft !== null
        ? "Only the first draft offered for a request is kept."
        : null,
      "End this work cycle now: reply with where you stopped and what you will " +
        "do once the tools are there, and do not reply DONE or NEEDS_REVIEW. When " +
        "the cycle ends this run waits, keeping its checkout, until the operator " +
        "installs the stack or declines it, and then resumes in this same session " +
        "and is told which.",
    ]
      .filter(Boolean)
      .join(" "),
  );
}
