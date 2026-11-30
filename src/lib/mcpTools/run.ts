import { MAX_TASK_COMMENT } from "../taskComments";
import { TASK_PRIORITIES } from "../tasks";
import type { ToolSpec } from "./common";

/**
 * Everything a work cycle gets, and the whole of its list, with the two
 * swaps `toolsFor` makes on it.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

/**
 * What both `comment_on_task` definitions say about length, in the unit the
 * check counts.
 *
 * Said in the description rather than left to the refusal, `complete_task`'s
 * reason: a caller that learns a limit only by going over it has already
 * written the text. Characters are UTF-16 code units because the check is
 * `String.length`, so a body of emoji reaches the cap at half the visible count.
 */
export const COMMENT_CAP_SENTENCE =
  `At most ${MAX_TASK_COMMENT.toLocaleString("en-US")} characters (UTF-16 code ` +
  "units, which is what String.length counts); a longer body is refused and " +
  "nothing is written.";

/**
 * Everything a work cycle gets, and the whole of it.
 *
 * **Eight tools, and what is absent is the design.** A run does not get
 * `SHARED_TOOLS`: not `list_runs`, not `get_run_diff`, not `list_folders`, and
 * deliberately not `list_tasks` or `get_task` — a work cycle is an unattended
 * agent that was pointed at one folder and given one brief, and the whole
 * backlog is neither its business nor something it can act on. `list_my_tasks`
 * is the narrower question it can actually answer from: what am I holding, and
 * what is already written down where I am working.
 *
 * Nothing here starts a run, approves anything, installs anything, reads
 * another run's diff, log or transcript, or moves a task this run does not
 * hold. What the two readers return beyond this run's own tasks is the open
 * tasks in its folder and every note on them, which includes notes other runs
 * wrote — so a run reads what any run in its folder could, and no more. Six
 * write: `complete_task` and `release_task` move only a task this run holds;
 * `create_task`, `comment_on_task` and `add_task_dependency` write onto the
 * board beyond it, each for the reason given below; and `request_stack` files a
 * request for the operator and parks this run, and no other, at its next cycle
 * boundary. The one rule that needs enforcing rather
 * than describing — a run completes only what it holds — is enforced in
 * `tasks.ts` against the row's own `claimed_by_run_id`, compared with the run id
 * off **the capability token**. No tool below takes a run id, and that is not an
 * omission: a `runId` argument would be a work cycle able to close every task on
 * the board by guessing an id out of a list.
 *
 * `comment_on_task` is the fourth and takes a *task* id without being held to
 * `complete_task`'s rule: a note moves nothing and its author is recorded from
 * the token, so it may go on an open task in this run's folder that it does not
 * hold — "I have just changed what this task is about" is the note worth having.
 * It is held to `get_my_task`'s scope instead, and refused anywhere else: a note
 * on a task another run holds reaches that run whole through its own
 * `list_my_tasks`, which is one run putting instructions in front of another.
 * `complete_task` is where an id out of a list closes work nobody did, and that
 * one is still checked against `claimed_by_run_id`.
 *
 * `add_task_dependency` is the fifth and takes **two** task ids, each held to the
 * same scope: the edge it writes gates nothing, which is why a misdirected one
 * is a wrong ordering on the board and visible as one, but it still reaches the
 * run that holds the task it waits on (`list_my_tasks`' `waitingFor`), and an id
 * is no barrier. So both ids must be ones this run may read, and the refusal is
 * one sentence that does not say which failed — `docs/agent/taskboard/
 * task-dependencies.md` records the decision. There is no tool that removes one,
 * and that absence is the design rather than work left over: only the operator
 * takes an edge away.
 *
 * `release_task` is the sixth and is `complete_task`'s other half: the same
 * holder rule, asked through the same `updateTask`, moving the task the other
 * way. It exists because a run that could not finish had nowhere to put the
 * task but its reply — the task stayed `claimed` by a run that had ended, and
 * the board showed it held by nobody who was working it. It may also mark the
 * task operator-only, which is the one way a model moves the flag at all; it
 * can never clear it. A local run's copy may mark it needs-frontier instead —
 * `localReleaseTask`, beside `toolsFor`, says why only a local run's.
 *
 * `get_my_task` is the seventh, the whole-brief door onto `list_my_tasks`' own
 * rows, and its scope is that list's and never wider: a task this run holds, in
 * any status, or one open in its own folder — `taskVisibleToRun`, the list's two
 * `WHERE` clauses as a predicate. It exists because the list clips every brief
 * at `MAX_LIST_TASK_BODY` and runs were digging the rest out of transcripts on
 * disk. Whole bodies on `held` instead would be up to twenty briefs on every
 * call to the tool a run calls before each `complete_task`, `release_task` and
 * `create_task`; a separate door is read once. It refuses "not yours" and "not
 * there" in one sentence, so it cannot be used to probe the board for ids.
 *
 * `request_stack` is the eighth and the only one that is not about the board.
 * It is here rather than on a door of its own because this is the door a work
 * cycle already has, and so it inherits `taskboardForRuns`' gate: on an install
 * with the board off a run cannot ask for a stack and keeps the two answers it
 * had. What it writes is text the operator reads and a wait for the run that
 * made it — it installs nothing, writes no declaration and starts no applier,
 * because a stack is software the operator chose and the choice is what the
 * mechanism exists to keep reviewable (`docs/agent/security/stacks.md`). The
 * worst a misdirected or stolen call does is park the token's own run until the
 * operator answers, and put a request on Settings that a person reads before
 * anything happens.
 */
export const RUN_TOOLS = [
  {
    name: "list_my_tasks",
    annotations: { readOnlyHint: true },
    description:
      "The tasks this run was started for, and what else is already open in " +
      "the folder you are working in. Not the whole board. Read it before you " +
      "call complete_task or release_task, so you close or put back the things " +
      "you were given rather than one you read about, and before create_task, " +
      "so you do not write down something already on the board. A task marked " +
      "operatorOnly needs the operator and no run can take it. Each " +
      "bodyPreview is clipped: call get_my_task for the whole brief of any " +
      "task listed here. Before you file something, search for it with " +
      "query: the folder may hold more open tasks than one list shows.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Words to look for in the title and brief of every open task in " +
            "this folder, not only the ones one list shows; case is ignored " +
            "for unaccented letters. Narrows openInFolder, never held. Omit " +
            "to list.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "complete_task",
    description:
      "Mark a task this run holds as done. You can complete only a task " +
      "already recorded against this run — the one list_my_tasks returns as " +
      "held — and naming any other is refused. Call it when the work the task " +
      "asked for is actually finished, not when you have decided to stop: a " +
      "task marked done is one nobody looks at again. If you cannot finish it, " +
      "call release_task instead, with the reason.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The full 36-character id from list_my_tasks, from the tasks you hold.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    // `complete_task`'s other half. The description carries two judgements the
    // model has to make and cannot read off the schema: *when* to give a task
    // up rather than stop with it held, and when the blocker belongs to the
    // operator. The second is spelled out with the cases, because the one
    // expensive misuse is "this was hard" filed as operator-only — a task no run
    // will ever be started on again, waiting for a person who could have had a
    // run do it.
    name: "release_task",
    description:
      "Give back a task this run holds because you cannot finish it, so it is " +
      "open again for the next run or the operator. Use it instead of " +
      "stopping with the task still held: a held task is one nobody else will " +
      "start. You can release only a task list_my_tasks returns as held. The " +
      "reason is written on the task as a note from this run, and it is the " +
      "first thing whoever picks it up reads — say what you tried, what " +
      "stopped you, and what is left, naming files and commands. Set " +
      "operatorOnly only when the blocker is something no run in this " +
      "container can remove: it needs a Mac or a GUI, hardware or credentials " +
      "that are not here, or a physical action. Not for work that was hard, " +
      "long or unclear — that is a plain release, for the next run. An " +
      "operator-only task is never claimed by a run again until the operator " +
      "clears the mark, and you cannot clear it. Once released you cannot " +
      "complete it; say in your reply that you released it and why.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The full 36-character id from list_my_tasks, from the tasks you hold.",
        },
        reason: {
          type: "string",
          description:
            "What you tried, what blocked you and what is left, for somebody " +
            "who cannot see your work. Required.",
        },
        operatorOnly: {
          type: "boolean",
          description:
            "True only when the blocker is outside this container: a Mac, a " +
            "GUI, hardware, credentials only the operator holds, a physical " +
            "action. Omit otherwise.",
        },
      },
      required: ["taskId", "reason"],
      additionalProperties: false,
    },
  },
  {
    // The point of the whole surface: a run that found a second problem writes
    // it down instead of widening its own change. The description says that
    // rather than leaving the model to infer it, because the failure it
    // prevents — a diff that fixed four things nobody asked for — is the one
    // that costs a reviewer the most and never looks like an error.
    name: "create_task",
    description:
      "Write something down on the operator's board for later. Use it for the " +
      "thing you found that needs fixing and is not what you were asked to " +
      "do: file it and carry on with your own work rather than widening it. " +
      "It starts nothing, costs nothing and claims no folder — a task is a " +
      "brief the operator or a later run picks up as a separate decision. It " +
      "files as open and can do nothing else to a task. Filed against the " +
      "folder this run is working in, and under the task you were given, " +
      "unless you say otherwise.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short specific label, e.g. 'Fix flaky auth test'.",
        },
        body: {
          type: "string",
          description:
            "The brief: what to do, where, and what done looks like. Written " +
            "for somebody with nothing else to go on — this may be handed to " +
            "an agent months from now that cannot see your work or read this " +
            "conversation. Name files and symbols rather than 'the thing " +
            "above'.",
        },
        priority: {
          type: "string",
          enum: [...TASK_PRIORITIES],
          description:
            "Omit for normal. urgent sorts above everything else on the " +
            "board: keep it for something broken now, not merely important.",
        },
        parentTaskId: {
          type: "string",
          description:
            "The task this was found while working on. Omit to file it under " +
            "the first task this run was started for.",
        },
        operatorOnly: {
          type: "boolean",
          description:
            "True only for work no run in this container can do: it needs a " +
            "Mac or a GUI, hardware, credentials only the operator holds, or " +
            "a physical action. No run will claim it; it waits for the " +
            "operator. Omit otherwise.",
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    // The half of the board a run could not reach before: the operator writes a
    // note on the task and the run reads it out of `list_my_tasks`, which is why
    // this rides a tool call rather than the appended system prompt. A thread
    // injected into that prompt would rewrite the cached prefix every cycle.
    //
    // It moves nothing, and the description has to say so: a model handed the
    // one write on this surface that is not `create_task` will otherwise read it
    // as a way of closing something without calling `complete_task`.
    name: "comment_on_task",
    description:
      "Write a note on a task: an answer to something the operator asked " +
      "there, what you found, or why the brief is harder than it reads. It " +
      "moves nothing — it cannot close, claim, drop or re-prioritise a task, " +
      "and it does not mark the task as touched. Use complete_task to finish " +
      "the task you hold. You can write on a task you hold or one open in " +
      "this folder, and nothing else. Notes are permanent and cannot be " +
      "edited or deleted, and yours is recorded as written by this run.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The full 36-character id from list_my_tasks — one you hold, or one open in this " +
            "folder that your work has something to do with.",
        },
        body: {
          type: "string",
          description:
            "What you have to say, written for somebody who cannot see your " +
            "work: name files and symbols rather than 'the change above'. If " +
            "it is a new piece of work rather than a note about this one, call " +
            "create_task instead. " +
            COMMENT_CAP_SENTENCE,
        },
      },
      required: ["taskId", "body"],
      additionalProperties: false,
    },
  },
  {
    // The fifth, and the one whose description has to work hardest: an edge
    // sounds like a gate and is not one. A model told only "this task depends
    // on that one" will assume something is being held back, stop working, or
    // reach for it as a way of parking a task it does not want to do — so the
    // description says what it does *not* do twice, in the two places a model
    // reads before calling.
    //
    // No removal tool here or on the chat surface, and the absence is the
    // design: a model quietly taking away an ordering the operator drew is the
    // reversal the rest of this board's rules exist to prevent.
    name: "add_task_dependency",
    description:
      "Record that one task has to happen before another. It is a note about " +
      "ordering and nothing else: it starts nothing, blocks nothing and " +
      "changes no status — a task with unfinished dependencies can still be " +
      "claimed, worked and completed exactly as it could before, and yours is " +
      "no exception. Use it when you find that the thing you were asked to do " +
      "rests on work that is not finished, or when you file a task that " +
      "obviously follows another. A loop is refused and so is a task depending " +
      "on itself. You cannot remove one: only the operator can.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The task that waits. The full 36-character id from list_my_tasks — one you hold, or " +
            "one open in this folder.",
        },
        dependsOnTaskId: {
          type: "string",
          description:
            "The task it waits for, and the one that has to be done first. " +
            "Another full 36-character id from list_my_tasks.",
        },
      },
      required: ["taskId", "dependsOnTaskId"],
      additionalProperties: false,
    },
  },
  {
    // The description names the scope rather than leaving it to the refusal,
    // for `complete_task`'s reason: a model that learns what a tool may read
    // only by being refused spends a call per id finding out.
    name: "get_my_task",
    annotations: { readOnlyHint: true },
    description:
      "One task whole: the brief list_my_tasks clips to bodyPreview, every " +
      "note on it, and what it is recorded as waiting for. Call it before you " +
      "work from a task whose bodyClipped is true — the preview is cut short " +
      "and the brief is the whole of what the task asks. It reads a " +
      "task this run holds, or one open in the folder you are working in, " +
      "and nothing else on the board.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The full 36-character id from list_my_tasks — under held or under openInFolder.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    // The description carries the one instruction the schema cannot: end the
    // cycle after calling it. The boundary reads the record rather than the
    // reply, so a model that files a request and then works around the gap for
    // an hour parks anyway — having spent that hour on a cycle that is about to
    // be refunded. The last sentence is the misuse that costs the operator a
    // restart: a project dependency the run could have installed itself.
    name: "request_stack",
    description:
      "Ask the operator to install a tool this run needs and does not have — a " +
      "compiler, a CLI, a language toolchain — when a command is not found and " +
      "the task cannot be done without it. It installs nothing itself: the " +
      "operator reads your request, decides, and installs it with a restart. " +
      "If the commands you name are already installed you are told so and " +
      "nothing is recorded. Otherwise end this work cycle straight after " +
      "calling it, saying where you stopped and what you will do with the " +
      "tool. This run then waits, keeping its checkout, and resumes in this " +
      "same session once the stack is installed or declined; you are told " +
      "which. Do not use it for anything you can install inside your own " +
      "working directory, such as a project's dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "The stack's name, which becomes its directory in the operator's " +
            "stacks folder: a letter or digit, then letters, digits, '_', '.' " +
            "or '-'. E.g. 'rust' or 'terraform'.",
        },
        binaries: {
          type: "array",
          items: { type: "string" },
          description: "The commands this run needs on PATH, e.g. ['cargo', 'rustc'].",
        },
        reason: {
          type: "string",
          description:
            "One or two sentences on what the task needs them for. The operator " +
            "reads it before deciding.",
        },
        draft: {
          type: "string",
          description:
            "Optional: the text of a stack.json you propose. It is checked " +
            "against the format the server installs from and you are told " +
            "whether it would be accepted; the operator reads it and decides. " +
            "Omit it rather than guess a URL or a checksum.",
        },
      },
      required: ["name", "binaries", "reason"],
      additionalProperties: false,
    },
  },
];

/**
 * What this caller may see and call. See the note at the top of the file.
 *
 * A work cycle gets `RUN_TOOLS` and **not** `SHARED_TOOLS`, which is the one
 * asymmetry here: the two orchestrator subjects are deciding what work to start
 * and need to see the install to do it, where a run is already doing one piece
 * of work in one folder. `RUN_TOOLS`' docblock carries what that leaves out.
 */
/**
 * What `complete_task` says when a claim is checked before it is honoured.
 *
 * Swapped in rather than appended to the constant, so an install with the check
 * off sends the byte-identical description it always did — the appended
 * prompt's price rule one surface along, for the same reason: a cached prefix
 * that gains a sentence about a feature that is not on is paid for by every
 * cycle of every run.
 *
 * It states the mechanism and not a promise about the answer. The last three
 * sentences are the ones that earn their tokens: commit before calling, because
 * the branch is what gets read and uncommitted work is invisible to it; there
 * is nothing to poll — a model told "this is being checked" and not told to
 * stop looking will call `list_my_tasks` in a loop until its budget runs out;
 * and several closes fit in one turn. That last one is there because the
 * opposite was believed and written into briefs while a second close really
 * did go unchecked: "one complete_task per turn" spends a work cycle on each
 * close, and runs holding more tasks than cycles ended with the rest claimed.
 */
export const CHECKED_COMPLETE_TASK =
  "Mark a task this run holds as done. You can complete only a task already " +
  "recorded against this run — the one list_my_tasks returns as held — and " +
  "naming any other is refused. Call it when the work the task asked for is " +
  "actually finished, not when you have decided to stop. What you have " +
  "committed to this run's branch is then read against what the task asks " +
  "for, and the task closes only if that reading finds the work there; if " +
  "something is missing you will be told what, in your next turn, and the " +
  "task stays yours. So commit your work before you call this — anything " +
  "uncommitted is not on the branch and cannot be seen. Do not call this " +
  "again to find out what happened, and do not wait for it. You can complete " +
  "several tasks in the same turn: each is read in turn, one after another, " +
  "so there is no need to end your turn between them. If you cannot " +
  "finish the task, call release_task instead, with the reason.";

/**
 * `release_task` as a local run is handed it: the same tool, able to mark the
 * task needs-frontier as it gives it back.
 *
 * A local run's only, though `needsFrontierRefusal` lets any actor set the
 * flag and the handler takes it from any run. The flag says a local model
 * cannot do the work, and the run whose word is evidence of that is a local one
 * that tried; a Claude or Codex run giving up is the frontier failing, which
 * says nothing about the local lane. And it is `CHECKED_COMPLETE_TASK`'s price
 * rule: every run's tool list rides its cached prefix, so a property offered to
 * every Claude run is paid for on every cycle by runs with no use for it.
 */
export function localReleaseTask(tool: ToolSpec): ToolSpec {
  return {
    ...tool,
    description:
      tool.description +
      " If the work is beyond a local model rather than beyond this " +
      "container, set needsFrontier instead: no local run is started on it " +
      "again, and a Claude run still can be.",
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        needsFrontier: {
          type: "boolean",
          description:
            "True when you tried and the task is beyond the model this run " +
            "uses, not when you ran out of time. Only the operator clears it. " +
            "Omit otherwise.",
        },
      },
    },
  };
}
