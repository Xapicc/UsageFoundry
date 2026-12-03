import {
  MAX_CHOICE_CHARS,
  MAX_OPEN_QUESTIONS,
  MAX_PROPOSAL_TASK_CHARS,
  MAX_QUESTION_CHARS,
  PAST_PROPOSALS_DEFAULT,
  PAST_PROPOSALS_MAX,
  PAST_PROPOSALS_MIN,
} from "../chat";
import { MAX_PROJECTS, MAX_UNPUSHED_LISTED } from "../projects";
import { RUN_PROVIDERS, type WorkflowNodeKind } from "../apiTypes";
import { TASK_PRIORITIES } from "../tasks";
import { COMMENT_CAP_SENTENCE } from "./run";

/**
 * The tools only the orchestrator chat gets, and the block kinds
 * `propose_workflow` offers.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

/**
 * Every kind of block `propose_workflow` offers, and so every kind it takes.
 *
 * An allowlist rather than a list of refusals, because what makes a kind safe
 * for a chat to draft is the approval card describing it truthfully, and the
 * card is written kind by kind: a kind `normalizeWorkflowInput` gains later is
 * refused here until somebody gives it a card, rather than saved under one that
 * reads as something else. `deliver` and `loop` are the two it leaves out, each
 * refused by name in `proposeWorkflow`.
 */
export const PROPOSABLE_BLOCK_KINDS = [
  "run",
  "orchestrator",
  "merge",
  "review",
  "gate",
] as const satisfies readonly WorkflowNodeKind[];

/**
 * Tools only the orchestrator chat gets. None of them starts anything: the
 * most one does is record a proposal, and a person's approval is what acts.
 */
export const CHAT_TOOLS = [
  {
    // The one write on this surface that is not a proposal and not a template,
    // and it is here rather than in SHARED_TOOLS for a reason about *who is
    // reading*: a chat turn is a conversation with an operator at the keyboard,
    // so a task it filed is one somebody sees within the minute. A block's turn
    // has nobody watching, and a backlog it wrote to unattended is a board the
    // operator finds already full of an agent's own idea of the work.
    //
    // It cannot close anything, and the schema is where that is enforced twice:
    // there is no status field here, and `normalizeTaskInput` refuses one by
    // name if a model sends it anyway. Which actor may move a task to which
    // status is `taskTransitionRefusal` and nothing on this route may become a
    // second answer to it — see docs/agent/taskboard.md.
    name: "create_task",
    description:
      "Write something down on the operator's board. It starts nothing, " +
      "claims no folder and costs nothing: a task is a brief somebody — the " +
      "operator, a later run — picks up as a separate decision. Use it for " +
      "work worth doing that this conversation is not proposing now: the " +
      "thing found while looking at something else, the follow-up a proposal " +
      "leaves behind. It files a task as open and can do nothing else to one: " +
      "it cannot mark a task done, claimed or dropped, and closing work is " +
      "the operator's press or the run that did it. If a task should be " +
      "closed, say so and let them.",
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
            "an agent months from now with none of this conversation.",
        },
        priority: {
          type: "string",
          enum: [...TASK_PRIORITIES],
          description:
            "Omit for normal. urgent sorts above everything else on the " +
            "board: keep it for something broken now, not merely important.",
        },
        mountId: {
          type: "string",
          description:
            "The mount this is filed against, exactly as list_folders gives " +
            "it. Send folder with it.",
        },
        folder: {
          type: "string",
          description:
            "The folder within that mount. Needs mountId beside it. File it " +
            "against a project wherever you know one — a task nobody can " +
            "place is one nobody picks up.",
        },
        parentTaskId: {
          type: "string",
          description: "An id from list_tasks this is filed under.",
        },
        operatorOnly: {
          type: "boolean",
          description:
            "True only for work no agent in this container can do: it needs a " +
            "Mac or a GUI, hardware, credentials only the operator holds, or " +
            "a physical action. No run will claim it and propose_run refuses " +
            "it in taskIds; only the operator can clear it. Omit otherwise.",
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    // Beside `create_task` and here for its reason: a chat turn has an operator
    // at the keyboard, so a note it wrote is one somebody sees within the
    // minute. A block is refused this for the same reason it is refused
    // `create_task` — see `subjectRefusal`.
    //
    // It is the way a chat says something about a task without replacing it. The
    // description says what it cannot do because the alternative is a model
    // reading the one write beside `create_task` as a way around
    // `taskTransitionRefusal`: this cannot close, claim, drop or re-prioritise
    // anything, and it does not even mark the task as moved.
    name: "comment_on_task",
    description:
      "Write a note on a task already on the board: what you found out about " +
      "it, why it is harder than it reads, the decision this conversation took " +
      "about it. It moves nothing — it cannot mark a task done, claimed or " +
      "dropped, cannot change its priority and does not count as the task " +
      "being touched. Use it for something worth saying about an existing " +
      "brief; if it is a new piece of work, call create_task. Notes are " +
      "permanent and cannot be edited or deleted, and yours is recorded as the " +
      "chat's rather than the operator's.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "The full 36-character id from list_tasks or get_task.",
        },
        body: {
          type: "string",
          description:
            "What you have to say, written for somebody with none of this " +
            "conversation: name files, ids and decisions rather than 'the " +
            "thing above'. " +
            COMMENT_CAP_SENTENCE,
        },
      },
      required: ["taskId", "body"],
      additionalProperties: false,
    },
  },
  {
    // Beside the other two board writes and gated the same way: a block is
    // refused it, by not being on this list, and `subjectRefusal` names what a
    // block can still do instead.
    //
    // The description carries the same load the run's copy does and then one
    // thing more, because a chat is the surface that plans work: an ordering
    // recorded here must not be read as a way of *sequencing* runs. Nothing
    // reads this table when a run starts, and a model that believed otherwise
    // would propose a chain and then not propose the second half of it.
    name: "add_task_dependency",
    description:
      "Record that one task on the board has to happen before another. It is a " +
      "note about ordering and nothing else: it starts nothing, blocks " +
      "nothing, changes no status and schedules no run. A task with " +
      "unfinished dependencies can still be claimed, started and completed " +
      "exactly as it could before — the board simply shows what it is waiting " +
      "for. To actually order work, propose the runs in the order you want " +
      "them. A loop is refused and so is a task depending on itself, and the " +
      "two tasks may be in different projects. You cannot remove one: only the " +
      "operator can.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The task that waits. The full 36-character id from list_tasks or get_task.",
        },
        dependsOnTaskId: {
          type: "string",
          description:
            "The task it waits for, and the one that has to be done first. " +
            "Another full 36-character id from list_tasks or get_task.",
        },
      },
      required: ["taskId", "dependsOnTaskId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_proposals",
    annotations: { readOnlyHint: true },
    description:
      "The proposals already made in this conversation and what became of " +
      "them, so the same work is not proposed twice.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_past_proposals",
    annotations: { readOnlyHint: true },
    description:
      "Proposals made in the operator's OTHER conversations, newest decision " +
      "first, and what became of each: still waiting, approved (with how the " +
      "run it started ended and what it spent, or the status of the workflow " +
      "start it made), rejected, or failed (with why). " +
      "Read it before proposing work that sounds familiar — the operator may " +
      "have rejected it already, another conversation may be waiting on the " +
      "same card, or it may have run and failed for a reason your brief should " +
      "address. A rejection records no reason: do not invent one, and if it " +
      "matters, ask. Replaced proposals are left out, since each is the same " +
      "work as the card that replaced it.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "approved", "rejected", "failed"],
          description: "Only proposals that ended this way. Omit for all.",
        },
        mountId: {
          type: "string",
          description: "Only proposals for this mount, from list_folders.",
        },
        folder: {
          type: "string",
          description:
            "With mountId: only proposals for this folder or one inside it. " +
            "Only a run proposal names a folder; every other kind never matches.",
        },
        query: {
          type: "string",
          description: "Text to find in a proposal's title or task.",
        },
        limit: {
          type: "number",
          default: PAST_PROPOSALS_DEFAULT,
          minimum: PAST_PROPOSALS_MIN,
          maximum: PAST_PROPOSALS_MAX,
          description: "How many to return.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    // The chat's alone, not shared: it is what the operator's Project manager
    // page reads, and only a chat has an operator beside that page. A block
    // gets its folder from the graph a person saved and reads it with git.
    //
    // There is no tool beside it that pushes or fetches, and none is to be
    // added — docs/agent/chat/mcp-tools-and-capability.md has why.
    name: "list_projects",
    annotations: { readOnlyHint: true },
    description:
      "Every git checkout in the workspace mounts, read by the same function " +
      "as the operator's Project manager page (/projects), so what this calls " +
      "unmerged or ahead is what that page shows them. Per project: the branch " +
      "it is on and its HEAD, how many paths are uncommitted, its upstream and " +
      "how far ahead and behind it that is, the commits a push would send " +
      `(unpushed, newest first, at most ${MAX_UNPUSHED_LISTED} of ahead), the ` +
      "local branches not merged into it — runBranches with the run that made " +
      "each, otherBranches the rest, and branchesNotRead counting the ones " +
      "this call did not examine, which are neither merged nor unmerged as far " +
      "as you know — and the page's verdict on its Push and Fetch buttons, " +
      "with the sentence it shows when one is refused. ahead and behind are " +
      "counted against the local copy of the upstream, so they are as of the " +
      "last fetch, not as the remote stands now: fetchedAt is when that was, in " +
      "epoch milliseconds, and null means never. Say so when you report them. " +
      "Use it to explain what is unmerged and what a push would send, and to " +
      "decide which of that needs a run. It reads and changes nothing; Push " +
      "and Fetch are the operator's buttons on that page. A call reads at most " +
      `${MAX_PROJECTS} projects, the page's own page; total counts every git ` +
      "folder and offset reaches the rest. projects[].mountId and folder are " +
      "the same pair list_folders and propose_run take.",
    inputSchema: {
      type: "object",
      properties: {
        offset: {
          type: "number",
          description: "How many git folders to skip, as the page's Next does. Omit for the first page.",
        },
        limit: {
          type: "number",
          default: MAX_PROJECTS,
          minimum: 1,
          maximum: MAX_PROJECTS,
          description: "How many projects to read.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "save_template",
    description:
      "Save a reusable task prompt as a new template, or propose rewriting an " +
      "existing one. It touches three things and no fourth: the name, the " +
      "prompt, and the model runs from it start on. A new template is saved " +
      "at once. A rewrite is NOT: it files a card showing the template as it " +
      "is now beside what you wrote, and the template changes only when the " +
      "operator approves that card — every workflow block and schedule that " +
      "names the template would otherwise start with text nobody read. The " +
      "guards — budget, work-cycle limit, permission mode, whether the run " +
      "gets its own checkout — are the operator's default set on a new " +
      "template and are left exactly as they are on an existing one, and " +
      "nothing on this tool can change them. The model is not one of them: it " +
      "decides what a run costs and never what it may do.",
    inputSchema: {
      type: "object",
      properties: {
        templateId: {
          type: "string",
          description:
            "Omit to create. Given, proposes a rewrite of that template for " +
            "the operator to approve.",
        },
        supersedes: {
          type: "string",
          description:
            "A rewrite card in this conversation that this one replaces — the " +
            "proposalId that came back when you made it. Use it when a " +
            "rewrite still waiting turned out to be wrong; a second rewrite " +
            "of the same template is refused without it. It names only a " +
            "rewrite card, and only one still waiting.",
        },
        name: {
          type: "string",
          description: "Required when creating. Must be unique.",
        },
        prompt: {
          type: "string",
          description:
            "The standing instructions every run from this template starts " +
            "with. The per-run task is appended below it.",
        },
        model: {
          type: "string",
          description:
            "The model runs from this template start on. Pick one of the " +
            "listed ids, or \"inherit\". Omit it and an existing template " +
            "keeps whatever model it already names while a new one names " +
            "none and falls back to the operator's default — which is the " +
            "right answer unless the operator asked for a model or the work " +
            "is plainly cheap or plainly hard. Send \"\" or \"inherit\" to " +
            "clear one. It moves what runs from this template cost and never " +
            "what they may do.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    // The description below is the whole of what the model is told about
    // asking, and it is long for `systemPrompt()`'s stated reason: the
    // tool-calling half of the orchestrator's instructions lives here, where it
    // cannot drift from the schema, and is deliberately not repeated in the
    // prompt. The sentence that must never be cut is the second one. A model
    // that reads this as "returns the operator's answer" calls it, gets a
    // receipt, calls it again, and spends the turn's whole budget asking the
    // same question in a loop — which is what a tool that *could* block would
    // do to the silence bound anyway.
    name: "ask_operator",
    description:
      "Ask the operator something you cannot find out by reading, and end " +
      "your turn. This does NOT return their answer: it records the question, " +
      "and whatever the operator says next in this conversation is the answer " +
      "— it reaches you as their next message, with each question quoted above " +
      "the answer to it. So call it once, say in your " +
      "reply what you asked and why, and stop — calling it again or waiting " +
      "spends this turn and tells you nothing. Ask only what the repository " +
      "cannot tell you: which of two jobs matters more, what \"done\" means " +
      "here, whether a risk is acceptable, which of several folders they meant. " +
      "Never ask what a file, `git log`, `gh` or `list_folders` would answer, " +
      "and never ask for permission to propose — the operator approves every " +
      "proposal by hand already, so asking first costs a turn and changes " +
      "nothing. Put everything you need in this one call and keep it to a " +
      `couple of questions (at most ${MAX_OPEN_QUESTIONS}); each one costs the ` +
      "operator a read and costs you a whole turn. Offer concrete choices " +
      "whenever the answer is a choice, and say in your reply what you would " +
      "propose under each one — an operator picking between proposals answers " +
      "in one click, where an operator answering a quiz has to imagine what " +
      "you would do with it.",
    inputSchema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description:
            "The questions, in the order the operator should read them.",
          items: {
            type: "object",
            properties: {
              question: {
                type: "string",
                description:
                  "One question, in full. It is shown on its own, so it has " +
                  "to carry its own context: name the file, the run or the " +
                  "folder it is about rather than saying \"the second one\". " +
                  `At most ${MAX_QUESTION_CHARS.toLocaleString("en-US")} ` +
                  "characters (UTF-16 code units, which is what String.length " +
                  "counts), because it is quoted back to you in full with the " +
                  "answer: a log, a diff or a listing goes in your reply or is " +
                  "named by its path, and is never pasted here.",
              },
              choices: {
                type: "array",
                items: { type: "string" },
                description:
                  "Concrete answers to pick from, two or more, each short " +
                  "enough to read on a button: at most " +
                  `${MAX_CHOICE_CHARS.toLocaleString("en-US")} characters ` +
                  "(UTF-16 code units), because the one picked is quoted " +
                  "back to you as the answer. Omit for a question with no " +
                  "shortlist. Do not put \"something else\" in here — that is " +
                  "allowText.",
              },
              allowText: {
                type: "boolean",
                description:
                  "Whether the operator may type instead of picking. True by " +
                  "default. Set it false only when an answer outside the " +
                  "choices would be meaningless to you, because a question " +
                  "nobody can answer in their own words is one they will " +
                  "answer by ignoring.",
              },
            },
            required: ["question"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_run",
    description:
      "Propose one run for the operator to approve. This does NOT start " +
      "anything: it records a proposal that a person approves or rejects by " +
      "hand. Guards come from the template — or from the operator's default " +
      "guard set when no template is named — and cannot be set here. The " +
      "model can be, and is not one of them: it moves what the run costs and " +
      "never what it may do.",
    inputSchema: {
      type: "object",
      properties: {
        templateId: {
          type: "string",
          description:
            "id from list_templates. Omit to use the operator's default " +
            "guard set, which is the right choice for one-off work.",
        },
        taskIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Full 36-character ids from list_tasks: EVERY task on the board " +
            "this run is to work. " +
            "When the run starts it claims each of these, and it can close " +
            "only these — a task written into the brief but left out of this " +
            "list stays open on the board after the run has done it. So one " +
            "run for three tasks lists all three here. A brief that names an " +
            "open task (by id or title) that is in neither this list nor " +
            "relatedTaskIds is refused. Changes nothing else about the run — " +
            "no guard, no folder, no prompt. An id not on the board is refused, " +
            "and so is a task marked operatorOnly or with claimedByOperator " +
            "set — no run may claim one; name it in relatedTaskIds if the " +
            "brief mentions it.",
        },
        relatedTaskIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Full 36-character ids from list_tasks of tasks the brief names only as context — " +
            "work this run must NOT do, such as a task another run holds. " +
            "Nothing is recorded for them; listing one here is how you say " +
            "the brief mentions it on purpose.",
        },
        promptOverride: {
          type: "string",
          description:
            "Standing instructions replacing the template's own prompt, for " +
            "this run only. Use when the template nearly fits. It does not " +
            "replace the task, which is still required and is still appended " +
            "below it — and because it is standing text rather than this " +
            "run's brief, a batch of related proposals normally carries the " +
            "same override word for word.",
        },
        agentId: {
          type: "string",
          description:
            "id from list_agents: the saved agent this run is STARTED AS, so " +
            "the agent's prompt becomes the run's own. Name one when the " +
            "operator writes @something in their message, or when a saved " +
            "agent plainly fits the whole job. It changes who the run is and " +
            "never what the run may do — the guards are still the template's, " +
            "or the default set. Omit it for the ordinary run.",
        },
        model: {
          type: "string",
          description:
            "The model this run is started on. Pick one of the listed ids, " +
            "or \"inherit\". Omit it and the run takes the template's model, " +
            "or the operator's default when the template names none — which " +
            "is the right answer unless the operator asked for a model or " +
            "the job is plainly cheap or plainly hard. It moves what the run " +
            "COSTS and never what it may do, so it is not a way to widen " +
            "anything: the budget, the work-cycle limit, the permission mode " +
            "and the isolation choice are unaffected and are still not " +
            "settable here. The list is the operator's own — anything not on " +
            "it is refused, because an id this machine does not have is a " +
            "run that fails when it starts.",
        },
        provider: {
          type: "string",
          enum: [...RUN_PROVIDERS],
          description:
            "Which agent CLI runs it. Omit it for the ordinary Claude Code run, " +
            "which is the right answer unless the operator asked for another. " +
            "\"codex\" runs OpenAI's Codex CLI, with weaker guarantees than " +
            "Claude: its spend is unknown rather than measured, it gets no " +
            "plugins, agent role or taskboard, and its guard set must carry a " +
            "work-cycle or time limit — a template or default set without one " +
            "is refused. Its model is one of the Codex ids on the list above " +
            "(gpt-…), never a claude- id; omit model and it runs the " +
            "operator's Codex default. It also needs its own sign-in in " +
            "Settings. \"local\" runs Claude Code against the operator's own " +
            "model server, signed in under Settings: it too takes no model from " +
            "the list (it runs the signed-in model), needs a work-cycle or time " +
            "limit, and its branch cannot land until a frontier review approves " +
            "it. Like the model, it is not a guard and widens nothing.",
        },
        title: {
          type: "string",
          description: "Short specific label, e.g. 'Fix #412 flaky auth test'.",
        },
        task: {
          type: "string",
          description:
            "The full brief for the agent: what to do, the issue number and " +
            "URL if there is one, and what done looks like. Name a board task " +
            "in it by its full 36-character id, never the first eight " +
            "characters: the agent reading it cannot look up a shortened one. " +
            "If it names a board task, tell the run to read it with " +
            "get_my_task on that full id: a run has no get_task. At most " +
            `${MAX_PROPOSAL_TASK_CHARS.toLocaleString("en-US")} characters, all of ` +
            "which the operator reads before approving: point the run at the " +
            "files, issue or log to read rather than pasting them.",
        },
        mountId: {
          type: "string",
          description:
            "Mount from list_folders. Omit to use the template's own folder.",
        },
        folder: {
          type: "string",
          description:
            "Path within the mount, exactly as list_folders gives it. Required " +
            "when mountId is given, and refused without it; \"\" means the " +
            "mount root.",
        },
        id: {
          type: "string",
          description:
            "Your own label for this proposal, so another one can say it runs " +
            "after it. Only needed when something depends on this. Letters, " +
            "digits, hyphens, underscores; unique among this chat's undecided " +
            "proposals.",
        },
        dependsOn: {
          type: "array",
          description:
            "Proposals this one starts after — by the id you gave them, in " +
            "this chat. Use it when two runs would edit the same files, or " +
            "when one reviews or builds on another. Both must be approved in " +
            "the same click, or the earlier one must already have started.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "The id you gave another proposal in this chat.",
              },
              edge: {
                type: "string",
                enum: ["on-success", "on-finish", "on-failure"],
                description:
                  "There is no default: pick the one you mean. on-success " +
                  "starts only if that run completed — which ends a chain " +
                  "the operator meant to run regardless. on-finish starts " +
                  "once it is out of the way either way — including after " +
                  "it crashed, so anything it left half-done is what this " +
                  "run opens on. Use on-finish for work that is worth doing " +
                  "whether or not the first run got there, and on-success " +
                  "for work that reads, reviews or builds on what the first " +
                  "run produced. on-failure starts only if that run failed " +
                  "or asked for review — a fix or a fallback — and when it " +
                  "completes this one is not needed and never starts; a run " +
                  "somebody stopped starts neither.",
              },
              continueBranch: {
                type: "boolean",
                description:
                  "Carry on that run's branch instead of cutting a fresh one, " +
                  "so this agent starts with its commits already there. " +
                  "Prefer it with an on-success edge: on an on-finish edge " +
                  "the commits already there may be half of a run that " +
                  "crashed. It needs both runs in a checkout of their own, " +
                  "which is a guard you do not set — check the template's " +
                  "isolation, or the default guard set's, in list_templates " +
                  "before you set this. Only one proposal may continue any " +
                  "given run.",
              },
            },
            required: ["id", "edge"],
            additionalProperties: false,
          },
        },
        supersedes: {
          type: "string",
          description:
            "A proposal in this conversation that this one replaces — the id " +
            "you gave it, or the proposalId that came back when you made it. " +
            "Use it when a card you already wrote is still waiting and turned " +
            "out to be wrong: the old card is marked replaced, this one takes " +
            "its place, and the operator decides once instead of rejecting one " +
            "card and reading another. Give this one no id of its own and it " +
            "inherits the old one's, so anything already ordered behind that " +
            "label still is. It may name a workflow proposal as well as a run. " +
            "Only a proposal still waiting can be replaced: if the operator " +
            "approved or rejected it while you were writing this, the whole " +
            "call is refused and nothing is proposed — say what happened and " +
            "propose the correction as a new run if it is still worth doing.",
        },
      },
      required: ["title", "task"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_workflow",
    description:
      "Propose a saved workflow — a re-runnable graph of blocks — for the " +
      "operator to approve. This starts NOTHING and creates no run: approving " +
      "it saves the workflow, and a person then presses Run on it. Use it for " +
      "work that repeats or has a shape worth keeping; use propose_run for a " +
      "one-off. Guards come from each block's template, or the operator's " +
      "default guard set, and cannot be set here. The workflow is saved with " +
      "no workflow-wide budget, which the operator adds before scheduling it.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "What the workflow is called. Must be unique.",
        },
        summary: {
          type: "string",
          description:
            "One line on what the graph does, shown on the approval card. At " +
            `most ${MAX_PROPOSAL_TASK_CHARS.toLocaleString("en-US")} characters.`,
        },
        blocks: {
          type: "array",
          description: "The blocks, in the order they make sense to read.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description:
                  "Your own label, unique in this graph; dependsOn names it. " +
                  "Letters, digits, hyphens, underscores.",
              },
              name: { type: "string", description: "What this step is called." },
              kind: {
                type: "string",
                enum: [...PROPOSABLE_BLOCK_KINDS],
                description:
                  "run (default) is a fixed task. orchestrator is a short turn " +
                  "that decides, when the workflow gets there, which runs to " +
                  "start next — they start with no approval, so it needs " +
                  "fanOut. merge lands the branches the blocks in front of it " +
                  "left, and takes no task, folder or template. review has a " +
                  "frontier model approve or reject every branch in front of " +
                  "it and hands on only the approved ones — put it before a " +
                  "merge; it takes fixRounds and no task, folder or template. " +
                  "gate stops the workflow until the operator presses Continue " +
                  "on its run page, and holds everything after it until then — " +
                  "put one before a merge, or between two stages the operator " +
                  "should look at. It starts nothing and costs nothing, takes " +
                  "no task, folder, template or agent, and hands on no " +
                  "branches: link the block that built them to the merge " +
                  "directly as well as to the gate.",
              },
              templateId: {
                type: "string",
                description:
                  "id from list_templates, supplying every guard. Omit for the " +
                  "operator's default guard set.",
              },
              mountId: {
                type: "string",
                description: "Mount from list_folders. Omit on a merge block.",
              },
              folder: {
                type: "string",
                description:
                  "Path within the mount, exactly as list_folders gives it. " +
                  "\"\" is the mount root. Omit on a merge block.",
              },
              task: {
                type: "string",
                description:
                  "A run block's brief, or an orchestrator block's brief for " +
                  "what to decide. Omit on a merge block.",
              },
              promptOverride: {
                type: "string",
                description:
                  "Standing instructions replacing the template's prompt for " +
                  "this block. The task is appended below it.",
              },
              agentId: {
                type: "string",
                description:
                  "id from list_agents: the saved agent this block's own child " +
                  "is STARTED AS. It changes who that child is and never what " +
                  "the block may do. Refused on a merge block, which starts no " +
                  "child at all, so there would be nothing for the agent to be.",
              },
              fanOut: {
                type: "number",
                description:
                  "Required on an orchestrator block: the most runs it may " +
                  "ever start. Its runs start with nobody looking, so this is " +
                  "the number the operator is agreeing to. Ignored on any " +
                  "other kind.",
              },
              turnRetries: {
                type: "number",
                description:
                  "An orchestrator block's retries, 0 to 2: how many times " +
                  "its deciding turn is started again when the turn itself " +
                  "failed having decided nothing. Each retry is another billed " +
                  "turn, so leave it out (0) unless asked. Ignored on any " +
                  "other kind.",
              },
              mergeStrategy: {
                type: "string",
                enum: ["merge", "squash"],
                description: "Required on a merge block, ignored on any other.",
              },
              mergeAutoResolve: {
                type: "boolean",
                description:
                  "Let a merge block pay a model to reconcile a conflict. " +
                  "Costs money on its own, so leave it out unless asked.",
              },
              fixRounds: {
                type: "number",
                description:
                  "A review block's fix rounds, 0 to 3: how many times a " +
                  "rejected branch is sent back for a fix and reviewed again. " +
                  "Each round is a billed run and a billed review per branch.",
              },
              provider: {
                type: "string",
                enum: ["claude", "codex", "local"],
                description:
                  "On a run block, what runs it; on an orchestrator block, " +
                  "what runs every run it emits. Omit for Claude Code. codex " +
                  "and local need a work-cycle or time limit in the guards; " +
                  "a local branch cannot land until a frontier review approves " +
                  "it, so pair local work with a review block.",
              },
              dependsOn: {
                type: "array",
                description: "Blocks in this graph that must settle first.",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", description: "An id from this graph." },
                    edge: {
                      type: "string",
                      enum: ["on-success", "on-finish", "on-failure"],
                      description:
                        "on-success starts only if that block completed; " +
                        "on-finish starts once it is out of the way; " +
                        "on-failure starts only if that run block failed or " +
                        "asked for review, and is not needed when it " +
                        "completes. on-failure is refused out of any block but " +
                        "a run block, and inside a loop.",
                    },
                    continueBranch: {
                      type: "boolean",
                      description:
                        "Carry on that block's branch rather than cutting a " +
                        "fresh one. Both ends must be run blocks whose guards " +
                        "give them a checkout of their own.",
                    },
                  },
                  required: ["id", "edge"],
                  additionalProperties: false,
                },
              },
            },
            required: ["id", "name"],
            additionalProperties: false,
          },
        },
        supersedes: {
          type: "string",
          description:
            "A proposal in this conversation that this one replaces — the id " +
            "you gave it, or the proposalId that came back. Use it to correct " +
            "a graph that is still waiting rather than leaving two cards for " +
            "one job. It may name a run proposal as well as a workflow. Only a " +
            "proposal still waiting can be replaced: if the operator decided it " +
            "while you were writing this, the whole call is refused and nothing " +
            "is proposed.",
        },
      },
      required: ["name", "blocks"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_schedule",
    description:
      "Propose putting a saved workflow on a schedule, for the operator to " +
      "approve. Unlike propose_run and propose_workflow, approving this DOES " +
      "lead to spending with nobody present: from then on the workflow presses " +
      "Run on itself at every occurrence. Only a workflow with a workflow-wide " +
      "limit can be scheduled — list_workflows shows each one's instanceBudget, " +
      "and one with every limit null is refused; ask the operator to set one in " +
      "the workflow editor rather than proposing around it. A workflow has at " +
      "most one schedule, and list_workflows shows it: proposing for a workflow " +
      "that already has one replaces its recurrence when approved, and a " +
      "paused one stays paused. Nothing here reaches a guard: what each start " +
      "may do and spend is whatever the workflow's blocks and limits already " +
      "say. A missed occurrence is never made up later.",
    inputSchema: {
      type: "object",
      properties: {
        workflowId: {
          type: "string",
          description: "workflowId from list_workflows.",
        },
        kind: {
          type: "string",
          enum: ["everyHours", "daily", "weekly"],
          description:
            "everyHours repeats on an interval counted from the approval; " +
            "daily and weekly start at a wall-clock time in timeZone.",
        },
        hours: {
          type: "number",
          description: "everyHours only: the interval, 1 to 168.",
        },
        time: {
          type: "string",
          description: 'daily and weekly: the local start time as "HH:MM", 24-hour.',
        },
        weekday: {
          type: "string",
          enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
          description: "weekly only.",
        },
        timeZone: {
          type: "string",
          description:
            "IANA zone the time is in, e.g. Europe/Berlin. Required for every " +
            "kind. Never guess it: this server runs in UTC and the operator " +
            "may not, so ask if they have not said.",
        },
        supersedes: {
          type: "string",
          description:
            "A proposal in this conversation that this one replaces — the id " +
            "you gave it, or the proposalId that came back. Only a proposal " +
            "still waiting can be replaced.",
        },
      },
      required: ["workflowId", "kind", "timeZone"],
      additionalProperties: false,
    },
  },
  {
    // The one proposal whose approval starts a whole graph at the click. It
    // takes text and a choice among saved folders and nothing else, and it is
    // refused for a workflow that declares no inputs — `proposeWorkflowRun`
    // has why that restriction is what the kind rests on. The description
    // says both outright, because a model told it may start a workflow reads
    // a missing guard argument as an oversight and a refusal as a bug.
    name: "propose_workflow_run",
    description:
      "Propose pressing Run on a saved workflow with its inputs filled in, " +
      "for the operator to approve. Unlike propose_workflow, approving this " +
      "DOES start agents, at the click: the workflow starts exactly as it is " +
      "saved, under its own blocks, templates, guards, folders and " +
      "workflow-wide limits, and nothing here reaches any of them. Only a " +
      "workflow that declares inputs can be proposed this way. list_workflows " +
      "shows each one's variables; one with none is refused, which includes " +
      "every workflow you proposed yourself until the operator adds an input " +
      "in the workflow editor, so tell the operator to press Run on it " +
      "instead. One that holds a deliver block is refused too, whatever it " +
      "declares: it pushes branches and opens pull requests, and its Run is " +
      "the operator's to press on the workflow's own page. What you write is " +
      "the values. Each replaces {{name}} in the " +
      "tasks and standing instructions of the blocks that use it, so it " +
      "becomes part of an unattended agent's instructions: write it as you " +
      "would write a brief, and the operator reads every value in full on the " +
      "card. Call list_workflows first to read the inputs.",
    inputSchema: {
      type: "object",
      properties: {
        workflowId: {
          type: "string",
          description: "workflowId from list_workflows.",
        },
        values: {
          type: "object",
          description:
            "The text for each input, keyed by the input's name from " +
            "list_workflows' variables, whose usedIn shows the text each one " +
            "lands in. Every value is a string. An input " +
            "you leave out takes its saved defaultValue; a required one with " +
            "no default must be given; \"\" clears an optional one. A name " +
            "the workflow does not declare is refused. Send {} to take every " +
            "saved default.",
          additionalProperties: { type: "string" },
        },
        folder: {
          type: "object",
          description:
            "Which of the workflow's saved folders this start works in: one " +
            "entry of list_workflows' folders, exactly as given. It is a " +
            "choice among them and never a path, and anything else is " +
            "refused. Required when the workflow saves more than one; omit " +
            "when it saves one or none.",
          properties: {
            mountId: { type: "string", description: "The saved entry's mountId." },
            folder: {
              type: "string",
              description: "The saved entry's folder. \"\" is the mount root.",
            },
          },
          required: ["mountId", "folder"],
          additionalProperties: false,
        },
        supersedes: {
          type: "string",
          description:
            "A proposal in this conversation that this one replaces — the id " +
            "you gave it, or the proposalId that came back. Only a proposal " +
            "still waiting can be replaced.",
        },
      },
      required: ["workflowId", "values"],
      additionalProperties: false,
    },
  },
];
