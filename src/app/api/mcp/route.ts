import path from "node:path";
import { NextResponse } from "next/server";
// Relative, not "@/…", `health/route.ts`' reason: tsconfig.test.json emits plain
// CommonJS and nothing rewrites the alias at runtime, and `route.test.ts` loads
// this file to pin which tools each capability subject is handed.
import {
  appendMessage,
  chatOwnsRun,
  createProposal,
  createProposalReplacing,
  createQuestions,
  listProposals,
  MAX_CHOICE_CHARS,
  MAX_OPEN_QUESTIONS,
  MAX_PENDING_PROPOSALS,
  MAX_QUESTION_CHARS,
  MAX_QUESTION_CHOICES,
  normalizeChoices,
  pendingProposals,
  pendingQuestions,
  findPastProposals,
  PAST_PROPOSALS_DEFAULT,
  PAST_PROPOSALS_MAX,
  proposalByReference,
  proposalDeps,
  proposalGuards,
  subjectForCapability,
  type CapabilitySubject,
  type ChatProposalRow,
  type ProposalDependency,
  type ProposalInput,
  type ProposalStatus,
  type QuestionInput,
} from "../../../lib/chat";
import {
  describeSchedule,
  getSchedule,
  nextOccurrence,
  normalizeScheduleInput,
  proposedScheduleBlob,
  proposedScheduleOf,
  scheduleRefusal,
  scheduleView,
} from "../../../lib/schedules";
import { scanDreaming } from "../../../lib/dreaming";
import {
  ledgerCounts,
  listNotes,
  noteStillPresent,
  writtenSignatures,
} from "../../../lib/dreamingLedger";
import { resolveKnowledgeRoot } from "../../../lib/knowledge";
import {
  commandVerdictRefusal,
  currentKnowledge,
  emitBlockRuns,
  emittedModelWork,
  foldWorkflowName,
  folderRefusal,
  getWorkflow,
  instanceOwnsRun,
  lastRunAt,
  listWorkflows,
  liveBlocksOf,
  liveRunsOf,
  normalizeWorkflowInput,
  recordEmittedModels,
} from "../../../lib/workflows";
import { decideRunModel, deciderApplies, type ModelDecision } from "../../../lib/modelDecider";
import {
  createTask,
  currentTaskKnowledge,
  getTask,
  listTasks,
  normalizeTaskInput,
  readTaskLinks,
  resolveTaskFolder,
  runLinksForTasks,
  taskIdShapeRefusal,
  taskListItemDTO,
  tasksLinkedToRun,
  taskRefusal,
  tasksForRun,
  taskVisibleToRun,
  updateTask,
  TASK_ORIGINS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Task,
  type TaskActor,
  type TaskOrigin,
  type TaskPriority,
  type TaskStatus,
} from "../../../lib/tasks";
import {
  addTaskComment,
  listTaskComments,
  MAX_TASK_COMMENT,
  MAX_TOOL_TASK_COMMENTS,
  type TaskComment,
} from "../../../lib/taskComments";
import { addTaskDep, depsForTask, depsForTasks } from "../../../lib/taskDeps";
import { MAX_PROJECTS, MAX_UNPUSHED_LISTED, projectInventory } from "../../../lib/projects";
import { releaseTask } from "../../../lib/taskRelease";
import type { RunProviderDTO, TaskDepRefDTO, WorkflowNodeKind } from "../../../lib/apiTypes";
import { RUN_PROVIDER_LABEL, RUN_PROVIDERS } from "../../../lib/apiTypes";
import { providerTerminusRefusal } from "../../../lib/budget";
import { getLocalSignIn } from "../../../lib/localProvider";
import { completeTaskWithValidation } from "../../../lib/validation";
import {
  createTemplate,
  getTemplate,
  listTemplates,
  normalizeTemplateInput,
  updateTemplate,
} from "../../../lib/templates";
import {
  agentRefusal,
  currentAgentKnowledge,
  getAgent,
  listAgents,
  listAmbientAgents,
} from "../../../lib/agents";
import {
  activeRuns,
  currentSnapshot,
  DEPENDENCY_EDGES,
  describeFolder,
  emitRunEvent,
  getRun,
  listRuns,
  providerRecordsSpend,
  resolveWorkspaceFolder,
  runEvents,
  type DependencyEdge,
} from "../../../lib/orchestrator";
import { diffAsText, runDiff } from "../../../lib/diff";
import { rivalContinuation } from "../../../lib/proposalContinuation";
import { chatGuards, getSettings } from "../../../lib/settings";
import { enabledModels, modelRefusal } from "../../../lib/modelCatalogue";
import {
  MAX_REMOTES_READ,
  folderKey,
  githubRemotes,
  scanWorkspace,
} from "../../../lib/workspace";
import { MCP_SELF_URL, mountById, PUBLIC_URL } from "../../../lib/config";
import { fmtUSD } from "../../../lib/format";
import { isJsonObject, notStringRefusal } from "../../../lib/http";
import { readReceipts } from "../../../lib/stacks";
import {
  checkStackDraft,
  normalizeStackRequest,
  recordStackRequest,
} from "../../../lib/stackRequests";
import { auditMutation, sourceAddress } from "../../../lib/requestLog";
import { opsLog } from "../../../lib/ops";

/**
 * What one `get_run_diff` may return.
 *
 * Smaller than the reviewer's budget on purpose: a review is one call about one
 * diff, where this is a turn that may look at several runs and still has to
 * think afterwards — and `settings.chatTurnBudgetUSD` is what pays for it.
 */
const MAX_DIFF_TEXT_BYTES = 60_000;

/**
 * What a chat may call a proposal, so another one can point at it.
 *
 * The same shape a workflow node id and an emitted spec id take, and for the
 * same reason: it travels in messages and in refusals a person reads.
 */
const SPEC_ID = /^[A-Za-z0-9_-]{1,64}$/;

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
const PROPOSABLE_BLOCK_KINDS = [
  "run",
  "orchestrator",
  "merge",
  "review",
  "gate",
] as const satisfies readonly WorkflowNodeKind[];

/**
 * The most `list_recurring_failures` returns per list.
 *
 * The Dreaming proposal (`git show a74a1bb:"proposals/implemented - Dreaming/"`)
 * measured 78 signatures spanning two or more days over 23 days of this
 * install's corpus, each carrying a sample, and a turn that read
 * all of them has spent part of `chatTurnBudgetUSD` on error text before
 * thinking about any of it.
 */
export const MAX_FAILURES_LISTED = 40;

/**
 * The default `list_recurring_failures` answers with, beside the cap above.
 *
 * One constant for the clamp and the schema: the model reads the schema before
 * it calls, so a number in the one the other does not honour is a bound that
 * refuses what it promised.
 */
export const FAILURES_LISTED_DEFAULT = 15;

/**
 * How many recent rows `list_runs` (runs) and `get_run` (its log) answer with
 * by default, and the range the clamp holds either to.
 *
 * One set for the two, because they are the same clamp with the same numbers,
 * and the schema's `default`, `minimum` and `maximum` are written off it beside
 * the clamp, so the bound a model is told and the one it is clipped to are one.
 */
export const RECENT_ROWS_DEFAULT = 20;
export const RECENT_ROWS_MIN = 1;
export const RECENT_ROWS_MAX = 100;

/**
 * The longest `list_my_tasks` or `list_tasks` search honoured, the run list's
 * own bound.
 *
 * Clipped rather than refused: a shorter needle matches a superset of what the
 * whole one would, so the clip can only show a caller more candidates, never
 * hide the task it was looking for.
 */
const MAX_TASK_QUERY = 200;

/** How much of one error sample the tool repeats. The pane shows more. */
const FAILURE_SAMPLE_CHARS = 300;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The tool surface the orchestrator chat calls back into.
 *
 * MCP over streamable HTTP, spoken by hand rather than through the SDK: the
 * subset a `-p` child actually uses is `initialize`, `tools/list` and
 * `tools/call`, and adding a dependency to the image — which pins the CLI for
 * exactly this kind of reverse-engineered contract — buys less than it costs.
 * Responses are plain JSON rather than SSE, which the transport permits for a
 * single reply and which is all a request/response tool call needs.
 *
 * **Why these tools live in this process.** `createRun`'s folder claim is a
 * synchronous check-then-insert, atomic only because one Node event-loop turn
 * runs to completion; a stdio MCP server would be a second process doing
 * check-then-insert against the same SQLite file, which silently permits the
 * two-agents-in-one-directory collision the claim exists to prevent. See the
 * note at the top of `db.ts`.
 *
 * **Why this route authenticates itself.** `middleware.ts` runs in the edge
 * runtime and cannot reach SQLite or module state, so it cannot check a
 * per-chat credential — the path is exempted there and the check happens here.
 * The credential is *not* `UF_AUTH_TOKEN`: it is a capability minted for one
 * chat turn and revoked when that turn's child exits, so a copy of it recovered
 * afterwards opens nothing. Every tool below is scoped to the chat it names.
 *
 * **The tool list depends on who is asking.** A capability speaks for a chat or
 * for one orchestrator block of one workflow instance, and the two are offered
 * different tools rather than one list with guards inside it: a chat proposes
 * and saves templates and cannot emit, a block emits and cannot do either. The
 * split is in `toolsFor` and the check is repeated in `callTool`, because a tool
 * absent from a list is not a tool absent from the wire.
 *
 * Note what is absent from both: nothing here stops, resumes or reopens a run,
 * nothing here presses Run on a workflow, nothing here writes to a folder, and
 * nothing here sets a budget, a permission mode or an isolation choice. A chat's
 * most is a `chat_proposals` row, inert until a person approves it — of a run,
 * of a run ordered behind another one, of a whole workflow, or of a schedule
 * for a workflow a person saved. Approving a workflow *saves* a graph rather
 * than starting it, so the press of Run stays the operator's; approving a
 * schedule hands that press to a clock, which is why it can only name a
 * workflow whose limits a person already set. A block's most is a list of run
 * specs, which start — under the guards the block's *saved* template supplies,
 * in the mount that block was pointed at, up to the number a person agreed to
 * when they saved the graph.
 */

const PROTOCOL_VERSION = "2025-06-18";

/**
 * The revisions this route implements — and the only ones `initialize` echoes.
 *
 * The lifecycle rule runs both ways: a client ends the connection over a
 * version it does not support, so the server may not claim a revision it has
 * not implemented — and it must answer with the client's version when it has,
 * or it refuses a client this route does serve. What this route implements is
 * the core every published revision shares: `initialize`, `ping`,
 * `tools/list`, `tools/call`, and a notification that takes no reply. Each
 * revision's additions are optional features it does not use — the GET stream
 * and elicitation in 2025-03-26, structured tool output in 2025-06-18 — so all
 * three of them are honestly supported, and nothing newer is: a revision
 * published after 2025-06-18 falls to `PROTOCOL_VERSION` below. The shape test
 * it replaced echoed every date-shaped version, which claimed support for
 * revisions this file had never read.
 */
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", PROTOCOL_VERSION];

/**
 * The origins a request may name as its `Origin` and still reach this
 * endpoint: the origins this install serves itself, compared as *whole*
 * origins — scheme, host and port.
 *
 * This is a machine endpoint, not a browser one: its only callers are this
 * app's own children, which connect to `MCP_SELF_URL` and send no `Origin`,
 * and a curl, and neither sends one. No page in a browser calls it, so a
 * request that names an origin the install does not serve is a page, and it
 * is refused with a 403 before the capability is read.
 *
 * The list is built from the config, never from the request, and the two
 * choices in that are the difference from the gate's origin rule in
 * `middleware.ts`, which compares the origin's *host* to the request's
 * `Host`, with no port. The gate guards a *cookie*, where that is right: a
 * page the operator opened behind a proxy is the app's own page. Here the
 * never-read `Host` is the DNS-rebinding defence — a page the attacker
 * rebound onto this machine sends `Origin: http://<attacker>:port` with
 * `Host: <attacker>:port`, so a `Host` comparison reads the two as agreeing
 * — and the compared port turns away the other attacker this repo's security
 * docs name: a page on `localhost:5173`, an agent's dev server the operator
 * opened, names a loopback hostname with a port the app does not serve, so a
 * hostname-only rule lets it through. Both halves fail closed: an origin not
 * in the list is a 403, whatever `Host` and whatever port it carries.
 */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * `MCP_SELF_URL`'s own origin plus its loopback siblings on the same port:
 * one app, addressed by the name its children dial or by whatever loopback
 * name a page on this machine uses. `URL` keeps the brackets in an IPv6
 * hostname, so `[::1]` is what both sides of the comparison carry.
 */
function selfOrigins(): string[] {
  let self: URL;
  try {
    self = new URL(MCP_SELF_URL);
  } catch {
    // An unparseable self address already breaks the children's dial; an
    // install that misconfigured it refuses every origin rather than guess.
    return [];
  }
  const port = self.port ? `:${self.port}` : "";
  return [self.hostname, "localhost", "127.0.0.1", "[::1]"]
    .filter((host, index, all) => all.indexOf(host) === index)
    .map((host) => `${self.protocol}//${host}${port}`);
}

const MCP_ORIGINS = new Set<string>(
  [...selfOrigins(), originOf(PUBLIC_URL)].filter((origin): origin is string => origin !== null),
);

/**
 * The check `POST` applies: the header parses as a URL and its whole origin
 * is in the list. `URL` lowercases and IDNA-encodes both sides, so the set
 * holds the canonical form the header resolves to.
 */
function mcpOriginAllowed(origin: string): boolean {
  try {
    return MCP_ORIGINS.has(new URL(origin).origin);
  } catch {
    return false;
  }
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Tools both kinds of caller get: everything that only reads.
 *
 * `list_agents` is deliberately in here rather than in `CHAT_TOOLS`, and the
 * placement *is* the decision: both subjects can name an agent — a chat on a
 * proposal the operator then approves, a block on a run it emits — so both have
 * to be able to see what exists before they name one, and the alternative is a
 * block guessing at names out of its system prompt. It grants neither of them
 * anything: an agent holds no tool list and no permission mode, so what this
 * list can move is who a run *is* and never what a run may do. Being here is
 * also what makes the two guards in `callTool` say the right
 * thing about it — they refuse the tools of the *other* subject, and a shared
 * tool is in neither list.
 */
const SHARED_TOOLS = [
  {
    name: "list_folders",
    annotations: { readOnlyHint: true },
    description:
      "List every workspace mount and the project folders in it, with which " +
      "runs are already working there and, for git repositories, the GitHub " +
      "repo they point at. Folder paths for propose_run must come from here. " +
      "Naming the GitHub repo costs a git call per folder, so at most " +
      `${MAX_REMOTES_READ} are identified per call. Every folder this call ` +
      "did not look at carries repoUnread, and repoLookups counts them: a " +
      'null "repo" WITHOUT repoUnread means the folder is genuinely not a ' +
      "GitHub repository, and one WITH it means nobody asked yet. To ask, " +
      "call again with the nextOffset from repoLookups, or pass folders to " +
      "identify only the ones you need.",
    inputSchema: {
      type: "object",
      properties: {
        folders: {
          type: "array",
          items: { type: "string" },
          description:
            'Folders to identify, each as "mountId:folder" — e.g. ' +
            '"w1:acme/web" for the folder listed as mountId w1, folder ' +
            `acme/web. Omit to identify the next ${MAX_REMOTES_READ} in ` +
            "listing order.",
        },
        offset: {
          type: "number",
          description:
            "How many git folders to skip before identifying any. Pass the " +
            "nextOffset from a previous call to reach the ones it left out.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_templates",
    annotations: { readOnlyHint: true },
    description:
      "List saved run templates, with the guards each one supplies — budget, " +
      "work-cycle limit, permission mode, isolation — and the default guard " +
      "set a proposal that names no template runs under.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_runs",
    annotations: { readOnlyHint: true },
    description:
      "List recent runs with their status, folder and spend, so work already " +
      "in flight is not proposed a second time. A run whose status is " +
      "needs-review is not in flight: it is finished, holds nothing, and is " +
      "waiting on a person, so proposing work that depends on it parks that " +
      "work on the same question.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          default: RECENT_ROWS_DEFAULT,
          minimum: RECENT_ROWS_MIN,
          maximum: RECENT_ROWS_MAX,
          description: "How many to return.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_run",
    annotations: { readOnlyHint: true },
    description:
      "Everything known about one run: its task, how it ended, what it spent, " +
      "the tail of its log, and a summary of the files it changed. Read this " +
      "before proposing follow-up work on a run that already happened.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "id from list_runs." },
        events: {
          type: "number",
          default: RECENT_ROWS_DEFAULT,
          minimum: RECENT_ROWS_MIN,
          maximum: RECENT_ROWS_MAX,
          description: "How many recent log entries to include.",
        },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_run_diff",
    annotations: { readOnlyHint: true },
    description:
      "The patch a run produced, truncated at a file boundary if it is large " +
      "— the file list is always complete and the omitted files are named. " +
      "Available for your own runs: in a chat, the runs this conversation " +
      "proposed; in a workflow block, the runs of this instance. For any other " +
      "run, get_run reports what it changed as a file summary, and you can read " +
      "its folder directly.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "id from list_runs." },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_usage",
    annotations: { readOnlyHint: true },
    description:
      "How much of the 5-hour and weekly windows is spent, the current burn " +
      "rate, and how many runs are working or queued. Use it to say whether " +
      "now is a good time to start work, not to decide any run's guards. " +
      "Each window's projectedExhaustionAt is when that window runs out at " +
      "the current burn, or null when it lasts until its own reset. The " +
      "top-level projectedExhaustionAt is only the earlier of the two and " +
      "does not say which: name the window from session and weekly before " +
      "telling the operator what to wait for, since a session reset frees " +
      "nothing when it is the week that runs out.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_workflows",
    annotations: { readOnlyHint: true },
    description:
      "Saved workflows: re-runnable graphs of blocks the operator starts with " +
      "one press of Run. Read before proposing a new one — the work may " +
      "already be a workflow, and a graph running right now is worth " +
      "mentioning rather than duplicating.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_agents",
    annotations: { readOnlyHint: true },
    description:
      "Saved agents: roles a run can be started AS. Naming one replaces the " +
      "run's own system prompt with the agent's, so the run does the work as " +
      "that agent rather than handing part of it to one. Read this before " +
      "naming any — the operator writes @name in their message and this is " +
      "what turns that into the agent to start the run as. An agent carries a " +
      "description and a prompt and nothing else: it changes who the run is, " +
      "never what the run is allowed to do, so naming one sets no budget, no " +
      "permission mode and no isolation choice. It also reports the agent " +
      "definitions on this machine that this app did not save, which reach " +
      "every run either way and cannot be named here.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    // The board, and the sentence that has to survive both callers reading it:
    // a task is a *brief*, not a run. Nothing on this list is queued, holds a
    // folder or costs anything, and reading it starts nothing — which is what
    // makes it safe to hand a block that emits runs without approval.
    name: "list_tasks",
    annotations: { readOnlyHint: true },
    description:
      "The operator's backlog: work somebody wrote down, which nothing has " +
      "started. A task is a brief and not a run — it claims no folder, spends " +
      "nothing and is running nowhere — so this says what is worth doing, " +
      "never what is happening. Read it before proposing or emitting work: " +
      "the thing being asked for may already be on the board, and a run named " +
      "for the task it does is one the operator can follow. Bodies are " +
      "clipped; call get_task for a whole brief. Before you file something " +
      "with create_task, search for it with query: one page is not the board.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Words to look for in the title and brief of every task the other " +
            "filters leave, not only the ones one page shows; case is ignored " +
            "for unaccented letters. totalMatching then counts matches.",
        },
        status: {
          type: "string",
          enum: ["open", "claimed", "done", "dropped"],
          description:
            "Only tasks in this state. Omit for the whole board. 'open' is " +
            "what is waiting for somebody, 'claimed' is what somebody already " +
            "holds — a run, or the operator doing it themselves " +
            "(claimedByOperator) — and proposing a run for one of those is how " +
            "two workers end up with the same brief.",
        },
        mountId: {
          type: "string",
          description:
            "Only tasks filed against this mount, exactly as list_folders " +
            "gives it. Send it with folder to narrow to one project.",
        },
        folder: {
          type: "string",
          description:
            "Only tasks filed against this folder within that mount, as " +
            "list_folders gives it; the absolute folder a list_tasks row " +
            "carries works too. Needs mountId beside it; alone it narrows " +
            "nothing. The reply's matchedFolder is the path compared.",
        },
        origin: {
          type: "string",
          enum: ["operator", "chat", "block", "run"],
          description:
            "Who filed it. 'operator' is what a person wrote down themselves.",
        },
        priority: {
          type: "string",
          enum: [...TASK_PRIORITIES],
          description: "Only tasks ranked this. Omit for every rank.",
        },
        operatorOnly: {
          type: "boolean",
          description:
            "true for only the tasks marked as needing the operator — work no " +
            "run here can do, which no run may claim — false for only the " +
            "work a run can take. Omit for both.",
        },
        offset: {
          type: "number",
          description: "Skip this many. The reply says how many are left.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_task",
    annotations: { readOnlyHint: true },
    description:
      "One task's whole brief, unclipped, with what it is filed against and " +
      "which runs were started for it. Call it before working from a task " +
      "list_tasks showed you: the list clips the body, and the body is the " +
      "whole of what the task says.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "The full 36-character id from list_tasks.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    // Shared, because it only reads and both callers write briefs a run then
    // works from. What it hands over is clipped error text out of the
    // transcript corpus and vault paths on a mount both children are already
    // `--add-dir`ed into — never a transcript, never a session's own words.
    name: "list_recurring_failures",
    annotations: { readOnlyHint: true },
    description:
      "Tool failures that recurred on more than one day across every Claude " +
      "Code session on this machine, and the notes this app's nightly Dreaming " +
      "pass wrote about them in the operator's knowledge vault, with the path " +
      "to Read each one at. Call it before proposing or briefing work that " +
      "fixes a failure, or that touches something that keeps failing: a note " +
      "says what is already known, and a brief that names its path spares the " +
      "run rediscovering it. A signature is the error text with numbers, " +
      "hashes and path interiors collapsed — a string, not a cause. One cause " +
      "often shows up as several signatures and one signature often has " +
      "several causes, so never report a count here as a count of problems, " +
      "and treat a note's diagnosis as a hypothesis to check. Failures are " +
      "install-wide and carry no folder.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Text to find in the error, case-insensitive — a command, a tool " +
            "name, a message. Omit for the most recurrent.",
        },
        limit: {
          type: "number",
          default: FAILURES_LISTED_DEFAULT,
          minimum: 1,
          maximum: MAX_FAILURES_LISTED,
          description: "How many of each list to return.",
        },
      },
      additionalProperties: false,
    },
  },
];

/**
 * What both `comment_on_task` definitions say about length, in the unit the
 * check counts.
 *
 * Said in the description rather than left to the refusal, `complete_task`'s
 * reason: a caller that learns a limit only by going over it has already
 * written the text. Characters are UTF-16 code units because the check is
 * `String.length`, so a body of emoji reaches the cap at half the visible count.
 */
const COMMENT_CAP_SENTENCE =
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
const RUN_TOOLS = [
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

/** Tools only the orchestrator chat gets. None of them starts anything. */
const CHAT_TOOLS = [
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
      "run it started ended and what it spent), rejected, or failed (with why). " +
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
            "Workflow and schedule proposals name no folder and never match.",
        },
        query: {
          type: "string",
          description: "Text to find in a proposal's title or task.",
        },
        limit: {
          type: "number",
          default: PAST_PROPOSALS_DEFAULT,
          minimum: 1,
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
      "Save a reusable task prompt as a template, or rewrite an existing " +
      "one's. It writes three things and no fourth: the name, the prompt, and " +
      "the model runs from it start on. The guards — budget, work-cycle " +
      "limit, permission mode, whether the run gets its own checkout — are " +
      "the operator's default set on a new template and are left exactly as " +
      "they are on an existing one, and nothing on this tool can change them. " +
      "The model is not one of them: it decides what a run costs and never " +
      "what it may do.",
    inputSchema: {
      type: "object",
      properties: {
        templateId: {
          type: "string",
          description: "Omit to create. Given, rewrites that template.",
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
            "characters: the agent reading it cannot look up a shortened one.",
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
            "One line on what the graph does, shown on the approval card.",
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
];

/**
 * The one tool an orchestrator block gets that writes anything.
 *
 * Five fields per run and no sixth. There is no template id, no budget, no
 * permission mode, no isolation choice and no model on this schema, and their
 * absence is the whole reason auto-start is defensible: the block's guards were
 * chosen by a person when the graph was saved, and a field here that could name
 * different ones would be a route to `--permission-mode` reached by a model with
 * nobody reading the result. The description says so outright, because a model
 * that believes it can set guards writes a task explaining what guards it wants.
 *
 * The fifth is `agent`, and it is on the other side of that line rather than an
 * exception to it: a saved agent is a description and a prompt, the registry
 * refuses a tool list at the door and has no column for a permission mode, so
 * naming one decides *who the run is* exactly as the task text beside it decides
 * what the work is. `planEmission` refuses a name this install does not have,
 * for the reason every other door refuses a deleted agent by name — and since
 * `--agent` takes a name, a misspelling let through here would be a run that
 * fails at the spawn rather than one that quietly starts as nobody.
 */
const BLOCK_TOOLS = [
  {
    name: "emit_runs",
    description:
      "Start these runs. This is NOT a proposal: what you emit is created and " +
      "queued as soon as this turn ends, with no approval step. Guards — " +
      "budget, work-cycle limit, permission mode, isolation — come from the " +
      "block's own template and cannot be set here. Call it once, with the " +
      "whole list; an empty list is a valid answer meaning there is nothing " +
      "worth doing.",
    inputSchema: {
      type: "object",
      properties: {
        runs: {
          type: "array",
          description: "The runs to start, at most this block's fan-out limit.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description:
                  "Your own label for this run, unique in this list. dependsOn " +
                  "entries name it. Letters, digits, hyphens, underscores.",
              },
              title: {
                type: "string",
                description: "Short specific label, e.g. 'Fix flaky auth test'.",
              },
              task: {
                type: "string",
                description:
                  "The full brief for the agent: what to do, where, and what " +
                  "done looks like. It cannot ask you a follow-up question. " +
                  "Name a board task in it by its full 36-character id, never " +
                  "the first eight characters: the agent reading it cannot " +
                  "look up a shortened one.",
              },
              taskIds: {
                type: "array",
                items: { type: "string" },
                description:
                  "Full 36-character ids from list_tasks: EVERY task on the " +
                  "board this run is to work. The run claims each when it " +
                  "starts and can close " +
                  "only these, so a task written into the brief but left out " +
                  "of this list stays open after the run has done it. A brief " +
                  "naming an open task (by id or title) that is in neither " +
                  "this list nor relatedTaskIds refuses the whole emission, as " +
                  "does an id not on the board or a task marked operatorOnly " +
                  "or claimedByOperator, which no run may claim — name that " +
                  "in relatedTaskIds. Sets " +
                  "no guard, picks no folder and does not change the brief.",
              },
              relatedTaskIds: {
                type: "array",
                items: { type: "string" },
                description:
                  "Full 36-character ids from list_tasks of tasks the brief " +
                  "names only as context — work this run must NOT do. Nothing is recorded " +
                  "for them; listing one says the mention is on purpose.",
              },
              folder: {
                type: "string",
                description:
                  "Path within this block's own workspace, exactly as " +
                  "list_folders gives it. A folder outside it is refused. " +
                  "\"\" is the workspace root.",
              },
              agent: {
                type: "string",
                description:
                  "Optional: the name of a saved agent to START THIS RUN AS, " +
                  "exactly as your instructions list it — the agent's prompt " +
                  "becomes that run's own. It changes who the run is and never " +
                  "what the run may do; the guards are still the block's. A " +
                  "name this install does not have is refused; omit it for the " +
                  "ordinary run.",
              },
              dependsOn: {
                type: "array",
                description:
                  "Runs in THIS list that must settle first. Use it when two " +
                  "of them would edit the same files.",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", description: "An id from this list." },
                    edge: {
                      type: "string",
                      enum: ["on-success", "on-finish"],
                      description:
                        "on-success starts only if that run completed; " +
                        "on-finish starts once it is out of the way.",
                    },
                  },
                  required: ["id", "edge"],
                  additionalProperties: false,
                },
              },
            },
            required: ["id", "title", "task", "folder"],
            additionalProperties: false,
          },
        },
      },
      required: ["runs"],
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
const CHECKED_COMPLETE_TASK =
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
function localReleaseTask(tool: ToolSpec): ToolSpec {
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

function toolsFor(subject: CapabilitySubject) {
  if (subject.kind === "run") {
    const checked = getSettings().validateTaskCompletion;
    const local = getRun(subject.runId)?.provider === "local";
    return RUN_TOOLS.map((tool) => {
      if (checked && tool.name === "complete_task") {
        return { ...tool, description: CHECKED_COMPLETE_TASK };
      }
      if (local && tool.name === "release_task") return localReleaseTask(tool);
      return tool;
    });
  }
  return subject.kind === "chat"
    ? [...SHARED_TOOLS, ...CHAT_TOOLS]
    : [...SHARED_TOOLS, ...BLOCK_TOOLS];
}

/** The shape `withModelChoices` needs, which every tool above satisfies. */
type ToolSpec = {
  name: string;
  description: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
};

/**
 * A `model` argument as "named none" or a name.
 *
 * `"inherit"` is the sentinel both tool descriptions have always offered and
 * neither handler had ever read: `String("inherit").trim() || null` is the
 * string, so a model that followed the instruction got `--model inherit` on the
 * argv and a spawn the CLI refuses. Now that the enum publishes the value there
 * is one place it stops being one.
 */
function modelArgument(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  return !value || value === "inherit" ? null : value;
}

/**
 * The enabled model ids onto the schema of every tool that takes one.
 *
 * Injected at `tools/list` rather than written into the static schemas above,
 * because the list is the operator's and moves without a deploy. It is an
 * `enum` rather than a longer sentence for the reason the sentence failed: a
 * `model` described only in prose left the orchestrator picking an id out of
 * memory, and an id this machine does not have is a run that dies at its first
 * spawn. A schema a model cannot read wrong beats a description it can.
 *
 * `"inherit"` leads the list. It is the only member that is not an id, means
 * exactly what omitting the argument means, and is what the handlers turn back
 * into "named none" — a plain `--model inherit` is a spawn the CLI refuses.
 *
 * An empty catalogue injects nothing: with no list there is nothing to refuse,
 * and an enum holding only `"inherit"` would say the opposite in the one place
 * a model is most likely to believe it.
 */
function withModelChoices(tools: ToolSpec[], enabledIds: string[]): ToolSpec[] {
  if (enabledIds.length === 0) return tools;
  return tools.map((tool) => {
    const model = tool.inputSchema.properties.model;
    if (model === undefined) return tool;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          model: { ...(model as object), enum: ["inherit", ...enabledIds] },
        },
      },
    };
  });
}

/**
 * Why this subject may not call this tool.
 *
 * Every sentence names something the caller *can* do instead, `agentRefusal`'s
 * rule, because a model told only "no" reaches for the next tool on the list.
 * Split out from `callTool` so the check there can be one exhaustive membership
 * test against `toolsFor` rather than a pair of hand-maintained lists — the
 * shape that let a run subject, added later, fall through both of them.
 */
function subjectRefusal(subject: CapabilitySubject, name: string): string {
  // Before either orchestrator subject's generic sentence, both of which point
  // at the tool that *starts* work — the wrong answer to "give this task back".
  // Neither holds a task, so there is nothing of theirs to release, and a stale
  // claim is the operator's to put back.
  if (name === "release_task" && subject.kind !== "run") {
    return (
      "release_task is for the run that holds a task and cannot finish it. " +
      "Nothing here holds one: a claim left behind by a run that has ended is " +
      "the operator's to release on the board."
    );
  }

  if (subject.kind === "block") {
    // `ask_operator` is the one of these with no alternative to name, and
    // pointing a block at `emit_runs` would be worse than saying nothing: a
    // block that wanted an answer would emit a run whose task is the question.
    // A block runs with nobody looking, which is the whole difference between
    // it and a chat — what it does with an unanswerable question is decide.
    if (name === "ask_operator") {
      return (
        "ask_operator is not available to an orchestrator block: there is " +
        "nobody watching this workflow to answer. Decide with what you can " +
        "read, and say what you assumed in your reply."
      );
    }
    // `create_task` needs its own sentence for `ask_operator`'s reason rather
    // than its own: pointing a block at `emit_runs` would answer a request to
    // *write something down for later* with the one tool that starts work now,
    // which is the opposite of what was asked. The board stays readable from
    // here, and naming that is what stops a block reading this as "the taskboard
    // is not yours".
    if (name === "create_task") {
      return (
        "create_task is not available to an orchestrator block: nobody is " +
        "watching this workflow, and a backlog written unattended is one the " +
        "operator meets already full. You can read the board with list_tasks " +
        "and name a task on a run you emit; filing a new one belongs to a chat " +
        "turn or the operator."
      );
    }
    // `create_task`'s refusal one field along, and refused on its own ground
    // rather than by omission: a note is permanent, it is attributed, and a
    // block's turn is unattended, so a thread it wrote to is one the operator
    // meets already answered by something nobody was reading. Naming what a
    // block *can* still do with the board is what stops this reading as "the
    // taskboard is not yours".
    if (name === "comment_on_task") {
      return (
        "comment_on_task is not available to an orchestrator block: a note is " +
        "permanent and cannot be edited or deleted, and nobody is watching " +
        "this workflow to read one written unattended. You can read the board " +
        "with list_tasks and get_task, and name a task on a run you emit — the " +
        "run that does the work can write on it."
      );
    }
    // Refused on a narrower ground than the two above, and it is worth having
    // its own sentence for exactly that reason. An edge is not permanent — the
    // operator can take one away — so "unattended and cannot be undone" is not
    // the argument here. What it is: an ordering is a claim about the operator's
    // backlog as a whole, and a block sees the board through one node of one
    // workflow with nobody reading its reasoning. The generic sentence would
    // answer "write down that this comes first" with `emit_runs`, which is the
    // one tool that starts work now.
    if (name === "add_task_dependency") {
      return (
        "add_task_dependency is not available to an orchestrator block: an " +
        "ordering is a statement about the operator's whole backlog and nobody " +
        "is watching this workflow to weigh it. You can read the board with " +
        "list_tasks and get_task, which already report what each task is " +
        "waiting for, and order the runs you emit with their own dependencies."
      );
    }
    return `${name} is not available to an orchestrator block. Use emit_runs.`;
  }

  if (subject.kind === "chat") {
    return (
      `${name} is not available in a chat. Use propose_run, which the operator ` +
      "approves before anything starts."
    );
  }

  // A work cycle, and the sentence has to do two things at once: refuse, and
  // stop the model concluding that the thing it wanted is impossible here. Both
  // of the tools it is most likely to reach for have a real answer — write it
  // down, or say it in the reply that the operator reads — and neither is
  // "start something", which is the reading this surface must never leave.
  if (name === "list_tasks") {
    return (
      `${name} is not available to a work cycle: a run sees the task it holds ` +
      "and what is open in the folder it is working in, not the whole board. " +
      "Call list_my_tasks."
    );
  }
  // Its own sentence, because the thing a run asking for `get_task` wants — a
  // brief it cannot finish reading — now has an answer, and "call
  // list_my_tasks" alone sends it back to the same clipped preview.
  if (name === "get_task") {
    return (
      "get_task is not available to a work cycle: a run sees the task it holds " +
      "and what is open in the folder it is working in, not the whole board. " +
      "Call get_my_task for the whole brief of one of those; list_my_tasks " +
      "shows their ids."
    );
  }
  return (
    `${name} is not available to a work cycle. A run can list the tasks it ` +
    "holds, read one whole, complete or release one of those, write a note on " +
    "one and file a new one — it cannot start work, approve anything or touch " +
    "another run. Anything else belongs in your reply, which the operator reads."
  );
}

/**
 * The capability check, and why it stands outside the audited handler.
 *
 * `middleware.ts` exempts this path from the shared-secret gate, so a request
 * reaching here has passed nothing yet — this check *is* the authentication for
 * the whole tool surface, and every answer other than the 401 below is given
 * with a subject in hand. What it must not do is answer that 401 from inside
 * `auditMutation`: the wrapper records every request it wraps and then evicts
 * everything past the 20,000-row cap, so auditing a credential-free refusal
 * hands any caller who can reach this path a lever on the audit table itself —
 * twenty thousand correctly-refused requests, and every line naming a run that
 * was started, a setting that was changed or a sign-in that succeeded is gone.
 *
 * Only the handler that already has a subject is wrapped, which keeps the case
 * the table exists for: a real capability whose tool call is refused — a
 * deleted template, a folder it may not have — still leaves a line, because
 * that is the burst somebody comes looking for afterwards.
 */
export async function POST(req: Request) {
  // The Streamable HTTP transport's Origin rule, first in the handler. It runs
  // before the capability is read, so a refusal neither authenticates nor is
  // audited, and the bearer branch below is untouched.
  //
  // A browser names an `Origin` on every POST; this endpoint has no browser
  // callers, so a present origin is refused unless its whole origin — scheme,
  // host and port — is one this install serves itself: `MCP_SELF_URL`, the
  // loopback names on the same port, or `UF_PUBLIC_URL`. See `MCP_ORIGINS`
  // for why the request's `Host` is never read, and why the port is.
  // A request that names no origin is not a page in a browser, and it is the
  // app's own CLI children and a curl, so it passes on to the capability.
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  if (origin !== null && !mcpOriginAllowed(origin)) {
    const seen = origin + (site !== null ? ` and Sec-Fetch-Site: ${site}` : "");
    opsLog("warn", "mcp.cross-origin", { seen, address: sourceAddress(req.headers) });
    return NextResponse.json(
      {
        error: `Cross-origin request refused: this endpoint is for the app's own children, and this request came with ${seen}.`,
      },
      { status: 403 },
    );
  }

  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const subject = subjectForCapability(bearer);
  if (!subject) {
    // On stdout rather than in `request_log`, which is the whole point: the
    // table is capped and evicts its oldest line on every insert, so the one
    // record a credential-free caller may write must be the one they cannot
    // use to push anything out. Leaving no trace at all was not an option
    // either — this is the path an unauthenticated caller reaches, so somebody
    // hammering it is exactly what an operator needs to be able to see.
    opsLog("warn", "mcp.unauthorized", { address: sourceAddress(req.headers) });
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 },
    );
  }

  return auditMutation((request: Request) => postHandler(request, subject))(req);
}

async function postHandler(req: Request, subject: CapabilitySubject) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 },
    );
  }

  // A body that is no message at all — `null`, `5`, `"x"`, an empty batch — is
  // refused whole with the parse error's status. Handed on, `null` threw on its
  // first property read and was answered and audited as a 500, and the others
  // read as notifications and got an empty 202, which tells the caller its
  // request was accepted.
  if (Array.isArray(body) ? body.length === 0 : !isJsonObject(body)) {
    return NextResponse.json(invalidRequest(), { status: 400 });
  }

  // A batch is legal on the wire even though the CLI does not send one. A
  // member that is not an object is answered in its own slot, so one bad entry
  // does not cost the rest of the batch their replies.
  const batch: unknown[] = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const msg of batch) {
    // Cast from any JSON object: `handle` reads every field through `??`,
    // `?.` or `String()`, so only a non-object could throw there.
    const reply = isJsonObject(msg)
      ? await handle(msg as JsonRpcRequest, subject)
      : invalidRequest();
    if (reply) replies.push(reply);
  }

  // Every message was a notification. 202 with no body is what the transport
  // asks for, and answering `{}` instead makes some clients wait for a result
  // that is never coming.
  if (replies.length === 0) return new Response(null, { status: 202 });

  return NextResponse.json(Array.isArray(body) ? replies : replies[0]);
}

/**
 * The transport's other verbs. Neither is needed: there is no server stream.
 *
 * Neither is audited, and DELETE is the one that used to be: a 405 answered
 * without reading the request mutates nothing, so it has nothing to tell an
 * audit — and since it is answered before any credential is looked at, the row
 * it wrote was a free line against the 20,000-row cap for anybody who could
 * reach this path.
 */
export async function GET() {
  return NextResponse.json(
    { jsonrpc: "2.0", id: null, error: { code: -32601, message: "No server stream" } },
    { status: 405 },
  );
}

export async function DELETE() {
  return new Response(null, { status: 405 });
}

/** JSON-RPC's `-32600`, with the null id the spec gives a message whose id cannot be read. */
function invalidRequest() {
  return {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request: a message has to be a JSON object." },
  };
}

async function handle(
  msg: JsonRpcRequest,
  subject: CapabilitySubject,
): Promise<object | null> {
  const id = msg.id ?? null;
  const method = String(msg.method ?? "");

  // A notification has no id and takes no reply, whatever it asks for —
  // `notifications/initialized` is the one the CLI actually sends.
  if (msg.id === undefined || msg.id === null) return null;

  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });

  switch (method) {
    case "initialize": {
      // A client ends the connection over a version it does not support, so
      // answer with the one it asked for when that is one this route
      // implements, and with the newest one it does otherwise.
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "usagefoundry", version: "0.1.0" },
      });
    }

    case "ping":
      return ok({});

    case "tools/list":
      return ok({
        // Both providers' enabled ids, because one `model` argument serves
        // both: which list an id must be on is decided where the provider is
        // known, and an enum of Claude ids alone would steer a Codex card onto
        // a model its CLI refuses.
        tools: withModelChoices(toolsFor(subject), [
          ...new Set([
            ...enabledModels(getSettings().modelCatalogue).map((entry) => entry.id),
            ...enabledModels(getSettings().codexModelCatalogue).map((entry) => entry.id),
          ]),
        ]),
      });

    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return ok(await callTool(name, args, subject));
      } catch (err) {
        // A tool that throws is reported as tool output, not as a protocol
        // error: the model can read and act on the former and only sees a
        // dropped turn from the latter.
        return ok(text(`Error: ${err instanceof Error ? err.message : String(err)}`, true));
      }
    }

    default:
      return fail(-32601, `Unknown method: ${method}`);
  }
}

function text(body: string, isError = false) {
  return { content: [{ type: "text", text: body }], isError };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  subject: CapabilitySubject,
) {
  // Checked here as well as in `toolsFor`, because a list is what a caller is
  // *offered* and this is what it may *do*. A chat that has read a block's
  // schema from somewhere must still not be able to start runs, a block must
  // not be able to write a proposal into a stranger's thread, and a work cycle
  // must reach neither.
  //
  // **One membership test against the same list `tools/list` published**, rather
  // than a refusal per pair of subjects. The pairwise shape it replaces was
  // correct for two subjects and quietly wrong for three: it keyed everything on
  // "is this a chat", so a work cycle asking for a chat tool was told it was an
  // orchestrator block, and a work cycle asking for a *block* tool passed the
  // guard entirely and reached the switch below. Deriving the gate from
  // `toolsFor` is what makes a fourth subject safe by construction.
  //
  // A name in *no* list falls through to the switch's "Unknown tool" instead of
  // being refused as somebody else's: a model that mistyped a tool needs to know
  // it does not exist, not that it belongs to a subject it has never heard of.
  const knownSomewhere = [
    ...SHARED_TOOLS,
    ...CHAT_TOOLS,
    ...BLOCK_TOOLS,
    ...RUN_TOOLS,
  ].some((t) => t.name === name);
  if (knownSomewhere && !toolsFor(subject).some((t) => t.name === name)) {
    return text(subjectRefusal(subject, name), true);
  }
  const chatId = subject.kind === "chat" ? subject.chatId : null;

  switch (name) {
    case "list_folders": {
      const { mounts, folders } = await scanWorkspace();
      // Narrowed at the boundary rather than passed through: these arrive off a
      // model's tool call, so a `folders` holding a number is a thing that
      // happens and must not become a key that matches nothing in silence.
      const lookup = await githubRemotes(folders, {
        folders: Array.isArray(args.folders)
          ? args.folders.filter((f): f is string => typeof f === "string")
          : null,
        offset: Number(args.offset) || 0,
      });
      const looked = new Set(lookup.read);
      const nextOffset = lookup.offset + lookup.read.length;
      return text(
        JSON.stringify(
          {
            mounts: mounts.map((m) => ({
              mountId: m.id,
              label: m.label,
              // The absolute path, because `Read`, `Grep` and `git log` all
              // need one to reach a mount that is not the child's cwd — and
              // every mount is already `--add-dir`ed into this child, so
              // naming it grants nothing that was not already granted.
              path: m.path,
              available: m.available,
              error: m.error,
              truncated: m.truncated,
            })),
            folders: folders.map((f) => ({
              mountId: f.mountId,
              folder: f.path,
              isGitRepo: f.isGitRepo,
              repo: lookup.repos[folderKey(f)] ?? null,
              // Said on the folder rather than left to be inferred, for the
              // reason a shortened diff says it is shortened: a missing `repo`
              // that means "not looked at" and one that means "not GitHub" are
              // different sentences, and only the total used to distinguish
              // them. A count tells a model how many folders it is missing and
              // never which — and the folder it is missing is the one it then
              // reports to the operator as a repository it cannot identify.
              ...(f.isGitRepo && !looked.has(folderKey(f))
                ? { repoUnread: true }
                : {}),
              busyRunId: f.busyRunId,
              parkedRunId: f.parkedRunId,
              queuedCount: f.queuedCount,
            })),
            repoLookups: {
              gitRepos: lookup.gitRepos,
              matching: lookup.matching,
              read: lookup.read.length,
              offset: lookup.offset,
              notRead: lookup.notRead,
              // The offset that reaches what this call left out, or null when
              // it left out nothing after it. Handed over as a number the next
              // call can pass back, because a cap a caller cannot get past is
              // indistinguishable from a workspace that stops there.
              nextOffset: nextOffset < lookup.matching ? nextOffset : null,
              // A key that named no folder is reported rather than dropped: it
              // is the one case where reading nothing is a typo and not an
              // answer, and it would otherwise render as "not a repository".
              ...(lookup.unmatched.length
                ? { unmatched: lookup.unmatched }
                : {}),
            },
          },
          null,
          1,
        ),
      );
    }

    case "list_templates": {
      // The default guard set is reported alongside, because it is what a
      // proposal naming no template runs under — a model shown only the
      // templates would read an empty list as "nothing can be proposed", which
      // is what this tool used to say and no longer true.
      return text(
        JSON.stringify(
          {
            templates: listTemplates().map((t) => ({
              templateId: t.id,
              name: t.name,
              prompt: t.prompt,
              mountId: t.mountId,
              folder: t.folder,
              isolate: t.isolate,
              permissionMode: t.permissionMode,
              budget: t.budget,
            })),
            guardsWhenNoTemplateNamed: chatGuards(),
          },
          null,
          1,
        ),
      );
    }

    case "list_agents": {
      // Both handles, each named for the caller that takes it: the chat's
      // proposal tools take an `agentId` like every other identifier they
      // speak in, and `emit_runs` takes the `name`, because a block's turn
      // names the agent a run it is creating will be started as — and a name is
      // both the key `--agents` uses and the word `--agent` takes. Reporting
      // only one would leave whichever caller wanted the other guessing at it.
      //
      // `usable: false` is reported rather than the row being hidden, because
      // the two failures read alike from here and only one of them is the
      // operator's to fix: an agent missing its description or its prompt is
      // one the CLI will not register, so a run started as it dies at the
      // spawn. Every door refuses it by name.
      return text(
        JSON.stringify(
          {
            agents: listAgents().map((a) => ({
              agentId: a.id,
              name: a.name,
              description: a.description,
              model: a.model,
              usable: a.usable,
            })),
            // Declared rather than merged into the list above: these reach
            // every child this app spawns whatever is named here, and they
            // cannot be named — they have no row and so no id. A model that
            // saw one list would offer the operator an agent nothing can
            // select.
            alsoOnThisMachine: listAmbientAgents().map((a) => ({
              name: a.name,
              description: a.description,
              scope: a.scope,
            })),
            note:
              "Naming an agent starts the run AS that agent — its prompt " +
              "becomes the run's own — and sets no guard. Budget, work-cycle " +
              "limit, permission mode and isolation all come from the template " +
              "a proposal or block names, or from the operator's default guard " +
              "set. The agents under alsoOnThisMachine are in play for every " +
              "run whether or not one is named, and cannot be named here.",
          },
          null,
          1,
        ),
      );
    }

    case "list_runs": {
      const limit = Math.min(
        Math.max(Number(args.limit) || RECENT_ROWS_DEFAULT, RECENT_ROWS_MIN),
        RECENT_ROWS_MAX,
      );
      return text(
        JSON.stringify(
          listRuns(limit).map((r) => {
            const { mountId, relPath } = describeFolder(r.folder);
            return {
              runId: r.id,
              status: r.status,
              mountId,
              folder: relPath,
              branch: r.worktree_branch,
              iterations: r.iterations,
              // `null`, not `"$0.00"`, for a provider that reports no cost:
              // this answer is read by a model, which will reason from a
              // number far more readily than a person skims one. JSON null is
              // the shape this file already uses for a field with no reading.
              spent: providerRecordsSpend(r.provider) ? fmtUSD(r.spent_usd) : null,
              stopReason: r.stop_reason,
              // The code beside the sentence, so a model counting how runs
              // ended reads a closed set rather than parsing prose. Null on a
              // run still going and on one older than the column.
              endingCode: r.ending_code,
              task: r.prompt.slice(0, 200),
            };
          }),
          null,
          1,
        ),
      );
    }

    case "get_run":
      return getRunDetail(args);

    case "get_run_diff":
      return getRunPatch(args, subject);

    case "get_usage":
      return usageReport();

    case "list_workflows":
      return workflowReport();

    case "list_proposals": {
      const proposals = listProposals(chatId!);
      if (proposals.length === 0) {
        return text("Nothing has been proposed in this conversation yet.");
      }
      // The replaced-by link, read backwards. Both directions are reported
      // because the model reads this list to decide what is left to do, and
      // one direction alone answers half of that: `supersededBy` says a card
      // it wrote is no longer the live one, and `supersedes` says the card in
      // front of it already *is* the correction — without which the ordinary
      // reading of a `superseded` row is "that work never happened", and the
      // work gets proposed a third time.
      const replaced = new Map(
        proposals.flatMap((p) => (p.superseded_by ? [[p.superseded_by, p.id]] : [])),
      );
      return text(
        JSON.stringify(
          proposals.map((p) => ({
            proposalId: p.id,
            // The chat's own label, which is what a dependsOn names — reported
            // back because a turn that resumes a conversation has the thread
            // but not necessarily the labels it used two turns ago.
            id: p.spec_id,
            kind: p.kind,
            title: p.title,
            status: p.status,
            templateId: p.template_id,
            runId: p.run_id,
            workflowId: p.workflow_id,
            dependsOn: proposalDeps(p).map((d) => `${d.specId} (${d.edge})`),
            // By proposalId in both directions, never by label: a replacement
            // usually inherits the one it replaced, so a label here would name
            // both rows and say nothing about which is which.
            supersededBy: p.superseded_by,
            supersedes: replaced.get(p.id) ?? null,
            error: p.error,
            task: p.task.slice(0, 200),
          })),
          null,
          1,
        ),
      );
    }

    case "list_past_proposals":
      return pastProposalsTool(args, chatId!);

    // The page's own function with the page's own paging and nothing in
    // between, so the chat and /projects cannot disagree about what is
    // unmerged or ahead. Narrowed `list_folders`' way: a number that is not one
    // is the first page, which `selectProjectPage` already reads it as.
    case "list_projects":
      return text(
        JSON.stringify(
          await projectInventory({
            offset: Number(args.offset) || 0,
            limit: Number(args.limit) || 0,
          }),
          null,
          1,
        ),
      );

    case "list_recurring_failures":
      return await recurringFailuresTool(args);

    case "list_tasks":
      return listTasksTool(args);

    case "get_task":
      return getTaskTool(args);

    // Shared by name between a chat and a work cycle and by nothing else: the
    // two schemas differ, the two origins differ, and what a run files is placed
    // and parented from the token rather than from the call. Narrowed rather
    // than asserted, `emit_runs`' rule — `subject.kind` is what decides.
    case "create_task":
      return subject.kind === "run"
        ? createTaskForRun(args, subject.runId)
        : createTaskTool(args, chatId!);

    // Shared by name between a chat and a work cycle, and the two differ in the
    // author the row records — taken from the subject here and from nowhere
    // else — and in scope: a chat writes on any task it can read, a run only on
    // one `get_my_task` would read it. `block` never reaches this line: the
    // gate above refuses a tool that is not on its list.
    case "comment_on_task":
      return subject.kind === "run"
        ? commentOnTaskForRun(args, subject.runId)
        : commentOnTaskForChat(args, chatId!);

    // Shared by name between a chat and a work cycle and, unlike the two above,
    // shared by *write* too: an edge records no author, so `recordTaskDependency`
    // is one function — two writers of the same row would be two places to keep
    // the loop refusal in, and the loop refusal is the whole of what this door
    // is for. What differs by subject is the door in front of it: a run is held
    // to `get_my_task`'s scope and a chat is not. `block` never reaches this
    // line: the gate above refuses a tool that is not on its list.
    case "add_task_dependency":
      return subject.kind === "run"
        ? addTaskDependencyForRun(args, subject.runId)
        : addTaskDependencyForChat(args, chatId);

    // Narrowed rather than asserted, for `emit_runs`' reason: the gate above
    // proves the tool is on this subject's list, and the union is what makes the
    // run id unmixable with a chat id or an instance id. The run id these four
    // act on comes from here and from nowhere else — no argument supplies one.
    case "list_my_tasks":
    case "get_my_task":
    case "complete_task":
    case "release_task": {
      if (subject.kind !== "run") return text(subjectRefusal(subject, name), true);
      if (name === "list_my_tasks") return listMyTasks(args, subject.runId);
      if (name === "get_my_task") return getMyTask(args, subject.runId);
      return name === "complete_task"
        ? await completeTaskForRun(args, subject.runId)
        : releaseTaskForRun(args, subject.runId);
    }

    // Narrowed for the board tools' reason: the run whose wait this records is
    // the token's, and no argument names one.
    case "request_stack":
      if (subject.kind !== "run") return text(subjectRefusal(subject, name), true);
      return await requestStackForRun(args, subject.runId);

    case "ask_operator":
      return askOperator(args, chatId!);

    case "save_template":
      return saveTemplate(args, chatId!);

    case "propose_run":
      // Asked before `proposeRun` rather than inside it: that function's checks
      // against the chat's other proposals and its write must stay in one
      // event-loop turn, and the decider is a network call.
      return proposeRun(args, chatId!, await proposalModelDecision(args));

    case "propose_workflow":
      return proposeWorkflow(args, chatId!);

    case "propose_schedule":
      return proposeSchedule(args, chatId!);

    case "emit_runs": {
      // Narrowed rather than asserted: `subject.kind` is what decides, and the
      // union is what makes the two ids unmixable.
      if (subject.kind !== "block") {
        return text("emit_runs is not available here.", true);
      }
      const outcome = emitBlockRuns(
        subject.instanceId,
        subject.nodeId,
        args.runs,
      );
      if (!outcome.ok) return text(outcome.reason, true);
      // After the emission is stored and before the tool answers, so the turn
      // cannot end in between unless it is killed — `recordEmittedModels`
      // latches on `thinking` for that case. Asked in parallel: the decider
      // queues them across its own slots.
      const picks = await Promise.all(
        emittedModelWork(subject.instanceId, subject.nodeId).map(async ({ specId, work }) => ({
          specId,
          decision: await decideRunModel(work),
        })),
      );
      const decided = picks.flatMap(({ specId, decision }) => (decision ? [{ specId, decision }] : []));
      recordEmittedModels(subject.instanceId, subject.nodeId, decided);
      const picked = decided.filter(({ decision }) => decision.model).length;
      const onModels =
        picked > 0 ? ` The model decider picked the model for ${picked} of them.` : "";
      return text(
        outcome.accepted === 0
          ? "Recorded that there is nothing to start. No runs will be created, " +
            "and any block set to start after this one will be stopped rather " +
            "than run with nothing to work on."
          : `Accepted ${outcome.accepted} run(s). They are created and queued ` +
            "when this turn ends — there is no approval step. You cannot emit " +
            `again; say anything else you would have started in your reply.${onModels}`,
      );
    }

    default:
      return text(`Unknown tool: ${name}`, true);
  }
}

/**
 * One run, as much as is worth reading in a tool result.
 *
 * The log is tailed rather than sent whole for the reason the run page tails
 * it: a run that worked for a day has tens of thousands of events, and a tool
 * result that large is spend with no information in it. `dropped` is reported
 * for the same reason a shortened diff says so.
 *
 * The diff is a *summary* here — file names and line counts — with the patch
 * itself behind `get_run_diff`. Splitting them is what keeps "what did this run
 * touch" cheap enough to ask about several runs in a row.
 */
async function getRunDetail(args: Record<string, unknown>) {
  const runId = String(args.runId ?? "").trim();
  const run = getRun(runId);
  if (!run) return text(`No run with id "${runId}". Call list_runs.`, true);

  const limit = Math.min(
    Math.max(Number(args.events) || RECENT_ROWS_DEFAULT, RECENT_ROWS_MIN),
    RECENT_ROWS_MAX,
  );
  const { events, dropped } = runEvents(runId, 0, limit);
  const { mountId, relPath } = describeFolder(run.folder);
  const diff = await runDiff(runId);

  return text(
    JSON.stringify(
      {
        runId: run.id,
        status: run.status,
        mountId,
        folder: relPath,
        isolated: run.isolation === "worktree",
        branch: run.worktree_branch,
        baseBranch: run.worktree_base_branch,
        createdAt: new Date(run.created_at).toISOString(),
        iterations: run.iterations,
        // See `list_runs`: unknown is null here rather than a formatted zero.
        spent: providerRecordsSpend(run.provider) ? fmtUSD(run.spent_usd) : null,
        stopReason: run.stop_reason,
        endingCode: run.ending_code,
        landedAt: run.landed_at ? new Date(run.landed_at).toISOString() : null,
        task: run.prompt,
        changed: {
          kind: diff.kind,
          reason: diff.reason,
          filesChanged: diff.filesChanged,
          added: diff.added,
          deleted: diff.deleted,
          files: diff.files
            .slice(0, 50)
            .map((f) => `${f.status} ${f.path} (+${f.added ?? "?"} −${f.deleted ?? "?"})`),
          filesOmittedFromThisList: Math.max(0, diff.files.length - 50),
          caveat: diff.caveat,
        },
        recentLog: events.map((e) => ({
          at: new Date(e.ts).toISOString(),
          kind: e.kind,
          detail: clip(JSON.stringify(e.payload)),
        })),
        logEntriesOlderThanThese: dropped,
      },
      null,
      1,
    ),
  );
}

/**
 * One log entry's payload, bounded.
 *
 * An `assistant` event carries a whole model turn and a `tool` event carries a
 * tool's entire input, so a hundred of them unbounded is a tool result larger
 * than the conversation asking for it — and this is the one tool a model is
 * told to call repeatedly. Truncated with the size named rather than silently:
 * the same rule the diff follows.
 */
function clip(s: string, max = 600): string {
  return s.length <= max
    ? s
    : `${s.slice(0, max)}… [${s.length - max} more characters]`;
}

/**
 * The patch, bounded — and saying so when it is, for `diffAsText`'s reason.
 *
 * Scoped to the caller's own runs, which is the one tool here that is. The
 * refusal names what to do instead rather than stopping at "no": a chat and a
 * block both have `--add-dir` on every mount, so the legitimate caller can read
 * the checkout itself, and a model told only that it may not is one that stops
 * looking. What the scope removes is the *stolen* token's reach — a work-cycle
 * agent is confined to the folder it was started in, and this was the one tool
 * that handed it source from every other repository. See `chatOwnsRun`.
 */
async function getRunPatch(
  args: Record<string, unknown>,
  subject: CapabilitySubject,
) {
  const runId = String(args.runId ?? "").trim();
  if (!getRun(runId)) return text(`No run with id "${runId}". Call list_runs.`, true);

  // Exhaustive over the union rather than "chat or else", which is what the
  // third subject makes worth writing out: a work cycle is never offered this
  // tool — `callTool`'s gate refuses it first — and `false` is the answer that
  // stays correct if one ever reached here, since another run's patch is exactly
  // what this surface must not hand it and its own is not something it needs a
  // tool to read.
  const mine =
    subject.kind === "chat"
      ? chatOwnsRun(subject.chatId, runId)
      : subject.kind === "block"
        ? instanceOwnsRun(subject.instanceId, runId)
        : false;
  if (!mine) {
    return text(
      `The patch for run ${runId} is not available here: ${
        subject.kind === "chat"
          ? "this conversation did not start that run"
          : subject.kind === "block"
            ? "that run is not part of this workflow instance"
            : "a work cycle does not read another run's work"
      }. get_run still reports its status, its spend, its log and the files it ` +
        "changed, and its folder is one you can read directly.",
      true,
    );
  }

  const diff = await runDiff(runId);
  if (diff.files.length === 0) {
    return text(diff.reason ?? "This run changed nothing.");
  }

  const { text: body, shown, truncated } = diffAsText(diff, MAX_DIFF_TEXT_BYTES);
  return text(
    `${shown} of ${diff.files.length} changed files, ` +
      `+${diff.added} −${diff.deleted}${truncated ? " (truncated)" : ""}` +
      `${diff.caveat ? `\n${diff.caveat}` : ""}\n${body}`,
  );
}

/**
 * The windows, as the dashboard reads them.
 *
 * `guardFraction` alongside `fraction` rather than instead of it: the guard
 * prices each turn as `guardCostOf` does (an unpriced model at a fallback
 * rate, cache writes of unknown TTL at the dearer class) and the display does
 * not, so a chat told only the displayed number would confidently say there is
 * room in a window that will refuse the next run. Both, named, is the honest
 * answer.
 *
 * Every number here is for talking about *timing*. Nothing downstream reads it:
 * a proposal's guards come from a template or from settings, and `evaluateBudget`
 * re-reads the windows itself before every work cycle.
 */
async function usageReport() {
  const snapshot = await currentSnapshot();
  const active = activeRuns();

  // Each window carries its own run-out because the one at the top level is the
  // earlier of the two and cannot say whose it is: a chat told "exhausted at
  // 02:15" with the session resetting at 02:45 reasonably says "wait for the
  // session reset", which frees nothing when it was the week that ran out.
  const window = (w: typeof snapshot.session) => ({
    startsAt: new Date(w.startsAt).toISOString(),
    endsAt: new Date(w.endsAt).toISOString(),
    spent: fmtUSD(w.costUSD),
    ceiling: w.limit === null ? null : fmtUSD(w.limit),
    fraction: w.fraction,
    guardFraction: w.guardFraction,
    projectedExhaustionAt:
      w.projectedExhaustionAt === null
        ? null
        : new Date(w.projectedExhaustionAt).toISOString(),
  });

  return text(
    JSON.stringify(
      {
        now: new Date(snapshot.now).toISOString(),
        session: window(snapshot.session),
        weekly: window(snapshot.weekly),
        burnCostPerHour: fmtUSD(snapshot.burnCostPerHour),
        projectedExhaustionAt: snapshot.projectedExhaustionAt
          ? new Date(snapshot.projectedExhaustionAt).toISOString()
          : null,
        running: active.filter((r) => r.status === "running").length,
        queued: active.filter((r) => r.status === "queued").length,
        paused: active.filter((r) => r.status === "paused").length,
        // Apart from `paused`, because a chat deciding what to start reads that
        // as "will resume on its own", and these will not until a person acts.
        waitingForStack: active.filter((r) => r.status === "waiting-for-stack").length,
        // A null ceiling is not zero and not "unlimited" — it is a number
        // Anthropic does not publish and the operator has not supplied, so
        // every fraction above it is null too. Said outright, because a model
        // reading null as 0% would report a fresh window on a spent one.
        note:
          snapshot.session.limit === null || snapshot.weekly.limit === null
            ? "A null ceiling means the operator has set none for that window, " +
              "so its fraction is unknown rather than zero."
            : null,
      },
      null,
      1,
    ),
  );
}

/**
 * The saved workflows, as much of each as is worth reading before proposing.
 *
 * The blocks are summarised rather than dumped: a graph's node ids, prompt
 * overrides and edge conditions are what the editor needs and not what a
 * decision to propose a *new* one turns on. What that decision does turn on is
 * whether this work already has a workflow, whether one is running right now,
 * and — for a graph the chat is about to extend or imitate — which guard set
 * each step uses.
 *
 * `liveRuns`/`liveBlocks` are reported for `list_runs`' reason: work already in
 * flight is worth mentioning rather than duplicating.
 */
function workflowReport() {
  const workflows = listWorkflows();
  if (workflows.length === 0) {
    return text(
      "No workflows are saved. propose_workflow proposes one; the operator " +
        "approves it, which saves it, and then presses Run themselves.",
    );
  }
  return text(
    JSON.stringify(
      workflows.map((w) => {
        const last = lastRunAt(w.id);
        const stored = getSchedule(w.id);
        const view = stored ? scheduleView(stored, w) : null;
        return {
          workflowId: w.id,
          name: w.name,
          lastRunAt: last === null ? null : new Date(last).toISOString(),
          liveRuns: liveRunsOf(w.id).length,
          liveBlocks: liveBlocksOf(w.id),
          instanceBudget: w.instanceBudget,
          // The saved folders Run chooses among. Reported so a model reading a
          // block that follows the choice does not take the stored first folder
          // for the only one it works in.
          folders: w.folders ?? [],
          // Reported so a schedule is proposed against what is already there
          // rather than beside it: a workflow holds one, and a proposal for a
          // scheduled workflow replaces its recurrence on approval.
          schedule: view && {
            description: view.description,
            paused: view.paused,
            nextFireAt:
              view.nextFireAt === null ? null : new Date(view.nextFireAt).toISOString(),
            lastOutcome: view.lastCode,
            lastReason: view.lastReason,
            refusal: view.refusal,
          },
          blocks: w.graph.nodes.map((n) => ({
            id: n.id,
            name: n.name,
            kind: n.kind,
            templateId: n.templateId,
            mountId: n.mountId || null,
            folder:
              n.kind === "merge" || n.kind === "deliver" || n.kind === "gate"
                ? null
                : n.folder,
            ...(n.followsChosenFolder ? { followsChosenFolder: true } : {}),
            fanOut: n.fanOut,
            after: w.graph.edges
              // A `repeats` link is containment, not a wait: the loop it names
              // creates this block once per pass.
              .filter((e) => e.to === n.id && e.edge !== "repeats")
              .map((e) => `${e.from} (${e.edge})`),
          })),
        };
      }),
      null,
      1,
    ),
  );
}

/**
 * What replacing `superseded` with a card that saves something does to the
 * cards still waiting to start after it, as a sentence to append to the tool's
 * reply — or "" when none is.
 *
 * Told rather than refused. Turning a run card into a workflow or a schedule is
 * the correction `supersedes` exists for, and a refusal would only make the
 * model re-point every sibling before it may make it — while nothing about a
 * sibling left pointing here is unsafe, since the click refuses it by name
 * rather than starting it unchained, which is the direction that fails safe.
 * What the reply has to stop is the model learning nothing: this call is the
 * one moment it can act on that, and the click is the operator's.
 */
function strandedDependents(
  chatId: string,
  superseded: ChatProposalRow | null,
  kind: "workflow" | "schedule",
): string {
  const label = superseded?.spec_id;
  if (!label) return "";
  const waiting = pendingProposals(chatId).filter((p) =>
    proposalDeps(p).some((d) => d.specId === label),
  );
  if (waiting.length === 0) return "";
  const named = waiting.map((p) => `“${p.title}” (id ${p.id})`).join(", ");
  const saves = kind === "workflow" ? "a graph" : "a schedule";
  return (
    ` ${named} ${waiting.length === 1 ? "is" : "are"} set to start after ` +
    `"${label}", which this replaces: approving this saves ${saves} rather ` +
    "than starting a run, so the operator's click will refuse " +
    `${waiting.length === 1 ? "it" : "them"}. Re-propose ` +
    `${waiting.length === 1 ? "it" : "each"} with supersedes and a dependsOn ` +
    "that names a run proposal, or none."
  );
}

/**
 * Record one workflow proposal, refusing anything that could not be saved.
 *
 * The graph goes through the *same* `normalizeWorkflowInput` and the same
 * `folderRefusal` the save route and the editor's validate route call, with the
 * same `currentKnowledge()` — a second set of rules about what a workflow may
 * be would be a second set to keep in step, confidently wrong about what
 * approval would do the day one of them changed. It is checked here as well as
 * at approval for `proposeRun`'s reason: a proposal that cannot be approved is
 * otherwise discovered by a person clicking Approve, which is the wrong moment
 * and the wrong person.
 *
 * The normalized graph is what is stored, so what the card describes and what
 * approval saves are one object rather than two readings of the model's text.
 *
 * There is no `instanceBudget` argument and no column that could carry one:
 * that is a limit on billed spend, and this route has never let a model set
 * one. The workflow is saved without it and the card says what that costs —
 * it can be run by hand and cannot be scheduled until the operator sets one.
 */
function proposeWorkflow(args: Record<string, unknown>, chatId: string) {
  // Asked here and not left to `normalizeWorkflowInput`, which refuses the same
  // thing: it is handed the name after this line has already made it text. The
  // other two are read after it and nowhere else — a list-wrapped `supersedes`
  // was quietly the label inside it, which is a card the model never named
  // decided as replaced, and an object `summary` was the card's task text.
  const notString = nonStringArg(args, "name", "summary", "supersedes");
  if (notString) return notString;
  const name = String(args.name ?? "").trim();
  if (!name) return text("A workflow needs a name.", true);

  const blocks = Array.isArray(args.blocks) ? args.blocks : null;
  if (!blocks || blocks.length === 0) {
    return text("A workflow needs at least one block of work.", true);
  }

  // The tool takes each block's own `dependsOn`, which is the shape `emit_runs`
  // already uses; a graph is `{nodes, edges}`. Converted here rather than asked
  // for in edge form, so a model that has written one has written the other.
  const edges: Array<Record<string, unknown>> = [];
  for (const [index, entry] of blocks.entries()) {
    const b = (entry ?? {}) as Record<string, unknown>;
    // `name` is read below only to word a refusal, but it is read before
    // `normalizeNode` checks it, so it is asked here to keep "[object Object]"
    // out of the sentence.
    const notBlockString = nonStringEntry(`Block ${index + 1}`, b, "id", "kind", "name");
    if (notBlockString) return notBlockString;
    const to = String(b.id ?? "");
    // `normalizeNode`'s own reading, so a kind is refused here exactly when it
    // would have been saved as that kind.
    const kind = String(b.kind ?? "run");

    // Not a kind a chat may draft, though `normalizeWorkflowInput` accepts it
    // from the editor. A deliver block publishes — it pushes branches and opens
    // pull requests — and approving this card saves the graph for a person to
    // press Run on, but the card would describe it as "no agent" beside blocks
    // that only write to disk. Left to be built where its consequence is stated.
    if (kind === "deliver") {
      return text(
        `“${String(b.name ?? to)}” is a deliver block, which pushes branches and ` +
          "opens pull requests. A chat cannot propose one: tell the operator to " +
          "add it in the workflow editor, after the blocks whose branches it " +
          "should publish.",
        true,
      );
    }

    // Refused for `deliver`'s reason with the understatement on the other
    // axis: the card has no loop case. It sums `fanOut`, so a 10-pass loop round
    // a fan-out of 4 read "up to 4 runs" over a graph whose worst case is 50,
    // and it labelled the loop with guards and a folder it does not have.
    if (kind === "loop") {
      return text(
        `“${String(b.name ?? to)}” is a loop block, which repeats the blocks ` +
          "inside it, and a chat cannot propose one: the approval card would " +
          "count the runs of a single pass. Propose the blocks for one pass, " +
          "and tell the operator to put a loop round them in the workflow editor.",
        true,
      );
    }
    if (!(PROPOSABLE_BLOCK_KINDS as readonly string[]).includes(kind)) {
      return text(
        `“${String(b.name ?? to)}” has kind "${kind}", which a chat cannot ` +
          `propose. A block is one of: ${PROPOSABLE_BLOCK_KINDS.join(", ")}.`,
        true,
      );
    }

    // `""` is the mount root, and `normalizeWorkflowInput` is right to treat it
    // as a real answer — the editor's picker offers it, and choosing it is a
    // decision. An *omitted* field is not that decision, and reading one as the
    // other would silently put a block on the whole workspace, which is the one
    // selection that blocks every other run in the tree. So it is required
    // here, exactly as `propose_run` requires a folder beside a mountId. `null`
    // is refused with it: it is how a model spells "no value", and the
    // normalizer's `?? ""` would read it as the mount root all the same.
    const startsNoRun = ["merge", "review", "gate"].includes(kind);
    if (!startsNoRun && (b.folder === undefined || b.folder === null)) {
      return text(
        `“${String(b.name ?? to)}” names no folder. Pass it exactly as ` +
          'list_folders gives it, or "" if you really mean the whole ' +
          "workspace, which blocks every other run under it.",
        true,
      );
    }

    // Absent is "starts at once" and anything else that is not a list is
    // refused, `planEmission`'s rule: read as absent, the list sent as a JSON
    // string saves a graph with the edge missing, and a card with no "after".
    if (b.dependsOn !== undefined && b.dependsOn !== null && !Array.isArray(b.dependsOn)) {
      return text(
        `“${String(b.name ?? to)}” has a dependsOn that is not a list. It has ` +
          "to be a list of {id, edge} objects naming other blocks, or left out " +
          "for a block that starts at once.",
        true,
      );
    }
    for (const [at, raw] of (Array.isArray(b.dependsOn) ? b.dependsOn : []).entries()) {
      const d = (raw ?? {}) as Record<string, unknown>;
      const notEdgeString = nonStringEntry(
        `Block ${index + 1} dependsOn entry ${at + 1}`,
        d,
        "id",
        "edge",
      );
      if (notEdgeString) return notEdgeString;
      // What puts a block inside a loop, so it goes with the loop, and by name
      // rather than as whatever the normalizer says of one out of a block that
      // is not a loop.
      if (String(d.edge ?? "") === "repeats") {
        return text(
          `“${String(b.name ?? to)}” is linked to “${String(d.id ?? "")}” by ` +
            "repeats, which puts it inside a loop, and a chat cannot propose " +
            "one. Link it with on-success, on-finish or on-failure, and tell " +
            "the operator to add the loop in the workflow editor.",
          true,
        );
      }
      edges.push({
        from: String(d.id ?? ""),
        to,
        edge: String(d.edge ?? ""),
        continueBranch: d.continueBranch === true,
      });
    }
  }

  const known = currentKnowledge();
  const parsed = normalizeWorkflowInput(
    { name, graph: { nodes: blocks, edges }, instanceBudget: null },
    known,
  );
  if (!parsed.ok) return text(parsed.error, true);

  // Refused by name, `deliver`'s way above but asked of the normalized graph:
  // a review block's verify command is a program this app runs in every
  // branch's checkout, and only a person saves one. See `commandVerdictRefusal`.
  const commandVerdict = commandVerdictRefusal(parsed.value.graph);
  if (commandVerdict) return text(commandVerdict, true);

  const missing = folderRefusal(parsed.value.graph);
  if (missing) return text(missing, true);

  // The card this one replaces, on `proposeRun`'s reasoning and with its rules:
  // refused by name, freeing the label it held, and counting against nothing.
  // Cross-kind on purpose — what is being recorded is only that this card
  // replaced that one, and a run the operator asked to see as a workflow is
  // exactly the correction this argument is for.
  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  // The click saves through `idx_workflows_name`, and a card refused there is
  // failed for good, so a name it would refuse is asked here, where the model
  // can still rename it — `proposeSchedule`'s second-card refusal, for its
  // reason. The card being replaced is not a rival, so a correction keeps its
  // name. The click keeps its own catch: a person can save the name by hand
  // while the card waits.
  const nameKey = foldWorkflowName(name);
  const holder = listWorkflows().find((w) => foldWorkflowName(w.name) === nameKey);
  if (holder) {
    return text(
      `A workflow called “${holder.name}” is already saved (id ${holder.id}), ` +
        "and no two may share a name in any letter case. Propose this under " +
        "another name, or tell the operator what to change in that one, which " +
        "a chat cannot edit. Nothing was proposed.",
      true,
    );
  }
  const rival = pending.find(
    (p) => p.kind === "workflow" && foldWorkflowName(p.title) === nameKey,
  );
  if (rival) {
    return text(
      `“${rival.title}” is already waiting (proposalId ${rival.id}), and only ` +
        "one workflow can be saved under that name. Pass that as supersedes " +
        "to correct it, or give this one another name. Nothing was proposed.",
      true,
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const input: ProposalInput = {
    kind: "workflow",
    templateId: null,
    title: name,
    task: String(args.summary ?? "").trim() || `A workflow of ${parsed.value.graph.nodes.length} block(s).`,
    promptOverride: null,
    mountId: null,
    folder: null,
    graph: JSON.stringify(parsed.value.graph),
    // This tool has no id argument of its own, so the only label a workflow
    // proposal ever carries is one `createProposalReplacing` hands over from
    // the card it replaced — for `proposeRun`'s reason: a sibling's dependsOn
    // resolves against the label, and a correction must not be what breaks a
    // chain nobody touched. It then resolves to a proposal that saves a graph
    // rather than starting a run, so the sibling is refused by name at the
    // click rather than started with no dependency at all, which is the
    // direction that fails safe.
    specId: null,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this workflow, and no change to that one.",
      true,
    );
  }
  const proposal = written.proposal;

  const deciding = parsed.value.graph.nodes.filter(
    (n) => n.kind === "orchestrator",
  );
  return text(
    `Proposed the workflow “${name}” (id ${proposal.id}) with ` +
      `${parsed.value.graph.nodes.length} block(s). Approving it **saves** the ` +
      "workflow; it starts nothing, and the operator presses Run on it " +
      "themselves." +
      (superseded
        ? ` It replaces “${superseded.title}”, which is no longer waiting.`
        : "") +
      (deciding.length > 0
        ? ` ${deciding.length} block(s) decide what to run and may start up to ` +
          `${deciding.reduce((n, d) => n + (d.fanOut ?? 0), 0)} run(s) between ` +
          "them with no approval, which the card says."
        : "") +
      " It is saved with no workflow-wide budget, so it can be run by hand and " +
      "cannot be scheduled until the operator sets one." +
      strandedDependents(chatId, superseded, "workflow"),
  );
}

/** `ScheduleSpec.weekday`'s numbering, which is `Date#getUTCDay`'s. */
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** `"09:30"` → `570`, or null for anything that is not a 24-hour clock time. */
function clockMinutes(raw: unknown): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/**
 * Record one schedule proposal, refusing anything approval would refuse.
 *
 * The recurrence goes through the same `normalizeScheduleInput` the schedule
 * form's route calls, and the workflow through the same `scheduleRefusal`, for
 * `proposeWorkflow`'s reason: a second reading of what a schedule may be would be
 * confidently wrong about the click the day one of them changed. Both are asked
 * again at approval, because the workflow is read live.
 *
 * The tool takes a clock time and a weekday *name* where the form sends minutes
 * and a number, because those are what a model writes without arithmetic, and a
 * weekday off by one is a schedule firing on the wrong day under words that name
 * the right one.
 *
 * A second waiting schedule for the same workflow is refused rather than
 * written: a workflow holds one schedule, so two cards are two answers to one
 * question, and approving both in one click would keep whichever the route
 * happened to reach last.
 */
function proposeSchedule(args: Record<string, unknown>, chatId: string) {
  // `["daily"]` was read as `daily`, `["<id>"]` as the workflow inside it, and
  // a list-wrapped `supersedes` as the card it names. `time` and `weekday` are
  // asked below, only for the kinds that read them: `timeZone` and `hours`
  // are checked for their type by `normalizeScheduleInput` itself.
  const notString = nonStringArg(args, "workflowId", "kind", "supersedes");
  if (notString) return notString;

  const workflowId = String(args.workflowId ?? "").trim();
  const workflow = workflowId ? getWorkflow(workflowId) : null;
  if (!workflow) {
    return text(`No workflow with id "${workflowId}". Call list_workflows.`, true);
  }

  const refusal = scheduleRefusal(workflow);
  if (refusal) return text(`${refusal} Nothing was proposed.`, true);

  const kind = String(args.kind ?? "");
  const raw: Record<string, unknown> = { kind, timeZone: args.timeZone };
  if (kind === "everyHours") raw.hours = args.hours;
  if (kind === "daily" || kind === "weekly") {
    const notTime = nonStringArg(args, "time");
    if (notTime) return notTime;
    const minutes = clockMinutes(args.time);
    if (minutes === null) {
      return text(
        'A daily or weekly schedule needs time as a 24-hour "HH:MM", such as "09:30".',
        true,
      );
    }
    raw.minutes = minutes;
  }
  if (kind === "weekly") {
    const notWeekday = nonStringArg(args, "weekday");
    if (notWeekday) return notWeekday;
    const weekday = WEEKDAY_NAMES.indexOf(String(args.weekday ?? ""));
    if (weekday < 0) {
      return text("A weekly schedule needs weekday, Sunday through Saturday.", true);
    }
    raw.weekday = weekday;
  }

  const now = Date.now();
  const parsed = normalizeScheduleInput(raw, now);
  if (!parsed.ok) return text(parsed.error, true);
  const { spec, timeZone } = parsed.value;

  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  const rival = pending.find(
    (p) => p.kind === "schedule" && proposedScheduleOf(p)?.workflowId === workflow.id,
  );
  if (rival) {
    return text(
      `A schedule for “${workflow.name}” is already waiting (proposalId ` +
        `${rival.id}). Pass that as supersedes to correct it rather than ` +
        "proposing a second one. Nothing was proposed.",
      true,
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const description = describeSchedule(spec, timeZone);
  const input: ProposalInput = {
    kind: "schedule",
    templateId: null,
    // The workflow's own name and nothing around it: every sentence that quotes
    // a proposal title already wraps it in quotation marks, and the card's badge
    // and the decided row's "— scheduled" say what kind it is.
    title: workflow.name,
    task: description,
    promptOverride: null,
    mountId: null,
    folder: null,
    schedule: proposedScheduleBlob(workflow.id, spec, timeZone),
    // `proposeWorkflow`'s reason: no id argument, so the only label this card
    // carries is one handed over from the card it replaced.
    specId: null,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this schedule, and no change to that one.",
      true,
    );
  }

  const existing = getSchedule(workflow.id);
  const first =
    spec.kind === "everyHours"
      ? `${spec.hours} hour(s) after approval`
      : `at ${new Date(nextOccurrence(spec, timeZone, now)).toISOString()}`;
  return text(
    `Proposed putting “${workflow.name}” on a schedule (id ` +
      `${written.proposal.id}): ${description}. Nothing starts until the ` +
      "operator approves it. Once approved, the workflow starts itself at " +
      `every occurrence with nobody present — the first ${first} — under ` +
      "its own workflow-wide limits." +
      (existing
        ? ` It replaces the current schedule: ${describeSchedule(existing.spec, existing.timeZone)}` +
          (existing.paused ? " (paused, and it stays paused)." : ".")
        : "") +
      (superseded
        ? ` It replaces “${superseded.title}”, which is no longer waiting.`
        : "") +
      strandedDependents(chatId, superseded, "schedule"),
  );
}

const PAST_PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  "pending",
  "approved",
  "rejected",
  "failed",
];

/**
 * Other conversations' proposals, and how the work they started ended.
 *
 * The run outcome is read off the run row rather than off the proposal, because
 * `approved` only says a person agreed: whether the work then happened is the
 * run's `status` and `reported_done`, and a model told only "approved" proposes
 * the same job again believing it is done. A run since purged is said to be
 * gone rather than dropped, for the reason a deleted task is.
 */
function pastProposalsTool(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "mountId", "folder", "query");
  if (notString) return notString;
  const status = args.status === undefined ? null : String(args.status);
  if (status !== null && !PAST_PROPOSAL_STATUSES.includes(status as ProposalStatus)) {
    return text(`status must be one of ${PAST_PROPOSAL_STATUSES.join(", ")}.`, true);
  }
  const mountId = String(args.mountId ?? "").trim() || null;
  const folder = String(args.folder ?? "").trim() || null;
  if (folder !== null && mountId === null) {
    return text("folder needs the mountId it is in, from list_folders.", true);
  }
  const query = String(args.query ?? "").trim();

  const { proposals, total } = findPastProposals({
    excludeChatId: chatId,
    status: status as ProposalStatus | null,
    mountId,
    folder,
    q: query,
    limit: Number(args.limit) || undefined,
  });
  if (total === 0) {
    const filtered = status !== null || mountId !== null || query !== "";
    return text(
      filtered
        ? "No proposal in any other conversation matches that."
        : "No other conversation has proposed anything yet.",
    );
  }

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return text(
    JSON.stringify(
      {
        total,
        shown: proposals.length,
        proposals: proposals.map((p) => {
          const run = p.run_id ? getRun(p.run_id) : null;
          return {
            proposalId: p.id,
            conversation: p.chat_title,
            kind: p.kind,
            title: p.title,
            status: p.status,
            proposedAt: iso(p.created_at),
            decidedAt: iso(p.decided_at),
            mountId: p.mount_id,
            folder: p.folder,
            templateId: p.template_id,
            task: p.task.slice(0, 200),
            // Why it failed, in the approval's own words. A rejection has none.
            error: p.error,
            workflowId: p.workflow_id,
            run: !p.run_id
              ? null
              : run
                ? {
                    runId: run.id,
                    status: run.status,
                    reportedDone: run.reported_done === 1,
                    stopReason: run.stop_reason,
                    spent: providerRecordsSpend(run.provider) ? fmtUSD(run.spent_usd) : null,
                  }
                : { runId: p.run_id, gone: true },
          };
        }),
      },
      null,
      1,
    ),
  );
}

/**
 * The recurrence readout and the Dreaming ledger, joined for a turn to read.
 *
 * Two lists rather than one, and `docs/agent/dreaming.md`'s three kinds of
 * nothing are why: a failure with no note is either one no night has qualified
 * yet or one on an install where Dreaming is off, and a note whose failure no
 * longer recurs is still what is known about it. Merged, an empty notes column
 * reads as "nothing is known" on an install that simply never turned the writer
 * on.
 *
 * A note's path is handed over only when `noteStillPresent` proves it is a file
 * inside the vault now — the row's path is what a run *reported*, and a stored
 * path is not evidence about the filesystem it is read back into.
 */
async function recurringFailuresTool(args: Record<string, unknown>) {
  const notString = nonStringArg(args, "query");
  if (notString) return notString;
  const settings = getSettings();
  const limit = Math.min(
    Math.max(Math.trunc(Number(args.limit)) || FAILURES_LISTED_DEFAULT, 1),
    MAX_FAILURES_LISTED,
  );
  const query = String(args.query ?? "").trim().toLowerCase();
  const matches = (signature: string, sample: string) =>
    !query ||
    signature.toLowerCase().includes(query) ||
    sample.toLowerCase().includes(query);

  const readout = await scanDreaming({
    timeZone: settings.dreamingTimeZone,
    sinceDays: settings.transcriptRetentionDays,
  });
  const root = resolveKnowledgeRoot(settings);
  const recurring = new Map(readout.recurring.map((r) => [r.signature, r]));

  // `listNotes` stops at `NOTE_LIMIT`; the suppression set must not, or a note
  // past the cut would list its failure as never written.
  const ledger = listNotes();
  const ledgerCut = ledgerCounts().notes > ledger.length;
  const written = writtenSignatures();
  const notes = ledger.filter((n) => matches(n.signature, n.sample));
  const unwritten = readout.recurring.filter(
    (r) => !written.has(r.signature) && matches(r.signature, r.sample),
  );

  return text(
    JSON.stringify(
      {
        caveat:
          "A signature is normalised error text, not a cause: one cause can " +
          "appear as several signatures and one signature can carry several " +
          "causes. A note's diagnosis is a hypothesis to check.",
        window: {
          daysWithErrors: readout.days.length,
          since: readout.days[0] ?? null,
        },
        vault: root.ok ? { path: root.root } : { path: null, reason: root.reason },
        notes: {
          total: notes.length,
          shown: Math.min(notes.length, limit),
          ...(ledgerCut
            ? { searchedNewest: ledger.length, olderNotesNotSearched: true }
            : {}),
          // Which of the three kinds of nothing, because an empty list reads as
          // "nothing is known" on an install that simply never turned the writer
          // on — and as "Dreaming is off" to a query that matched no note.
          ...(notes.length === 0
            ? {
                why:
                  ledger.length > 0
                    ? "No note matches this query."
                    : settings.dreamingEnabled
                      ? "Dreaming is on and has not written a note yet."
                      : "Dreaming is off, so no notes have been written. The failures below are still counted.",
              }
            : {}),
          items: notes.slice(0, limit).map((n) => {
            const present = root.ok ? noteStillPresent(root.root, n.notePath) : null;
            const now = recurring.get(n.signature);
            return {
              signature: n.signature,
              sample: n.sample.slice(0, FAILURE_SAMPLE_CHARS),
              notePath:
                present === true && root.ok && n.notePath
                  ? path.resolve(root.root, n.notePath)
                  : null,
              // null is "no path recorded, or the vault is unreachable" — never
              // "deleted", which is `false`.
              present,
              writtenFor: n.night,
              recurringNow: now
                ? { days: now.days.length, instances: now.instances, lastSeen: now.days.at(-1) }
                : null,
            };
          }),
        },
        notYetWritten: {
          total: unwritten.length,
          shown: Math.min(unwritten.length, limit),
          items: unwritten.slice(0, limit).map((r) => ({
            signature: r.signature,
            sample: r.sample.slice(0, FAILURE_SAMPLE_CHARS),
            days: r.days.length,
            firstSeen: r.days[0],
            lastSeen: r.days.at(-1),
            instances: r.instances,
          })),
        },
      },
      null,
      1,
    ),
  );
}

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
function listTasksTool(args: Record<string, unknown>) {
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
function getTaskTool(args: Record<string, unknown>) {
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
function getMyTask(args: Record<string, unknown>, runId: string) {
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
 * The first of `fields` that was sent and is not a string, refused by name — or
 * null when each is a string or absent.
 *
 * Asked before the `String(…)` that reads each one, which would otherwise turn
 * `["<id>"]` into the id inside it and `{…}` into the text "[object Object]":
 * a run acting on a task it named by mistake, or searching for words it never
 * sent, with nothing saying its argument was rewritten. `notStringRefusal` is
 * the one wording, shared with the board's own door for a title, a brief and a
 * note and with every request body's `optionalStringField`.
 */
function nonStringArg(args: Record<string, unknown>, ...fields: string[]) {
  for (const field of fields) {
    const problem = notStringRefusal(field, args[field]);
    if (problem) return text(problem, true);
  }
  return null;
}

/**
 * `nonStringArg` for a field of an object inside an argument — a block, a
 * `dependsOn` entry — refused with `where` in front, so a model that sent
 * twelve blocks is told which one. `normalizeNode` opens its own refusals with
 * the same "Block N".
 */
function nonStringEntry(where: string, entry: Record<string, unknown>, ...fields: string[]) {
  for (const field of fields) {
    const problem = notStringRefusal(field, entry[field]);
    if (problem) return text(`${where}: ${problem}`, true);
  }
  return null;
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
function commentOnTaskForChat(args: Record<string, unknown>, chatId: string) {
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
function commentOnTaskForRun(args: Record<string, unknown>, runId: string) {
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
function addTaskDependencyForRun(args: Record<string, unknown>, runId: string) {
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
function addTaskDependencyForChat(args: Record<string, unknown>, chatId?: string | null) {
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
function createTaskTool(args: Record<string, unknown>, chatId: string) {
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
function listMyTasks(args: Record<string, unknown>, runId: string) {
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
async function completeTaskForRun(args: Record<string, unknown>, runId: string) {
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
function releaseTaskForRun(args: Record<string, unknown>, runId: string) {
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
async function requestStackForRun(args: Record<string, unknown>, runId: string) {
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

function createTaskForRun(args: Record<string, unknown>, runId: string) {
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

function askOperator(args: Record<string, unknown>, chatId: string) {
  const raw = Array.isArray(args.questions) ? args.questions : [];
  if (raw.length === 0) {
    return text(
      "ask_operator needs at least one question. If you know what to do, " +
        "propose it instead — the operator approves every proposal by hand.",
      true,
    );
  }

  // Bounded against what is *already* open as well as against this call: a
  // turn may call this twice, and a chat whose last turn asked five questions
  // the operator has not read yet does not need five more.
  const open = pendingQuestions(chatId);
  if (open.length + raw.length > MAX_OPEN_QUESTIONS) {
    return text(
      `That would leave ${open.length + raw.length} questions waiting, and the ` +
        `limit is ${MAX_OPEN_QUESTIONS}${
          open.length > 0 ? ` (${open.length} of them already asked)` : ""
        }. A list that long is a form rather than a question, and a form gets ` +
        "skimmed. Ask the ones that change what you would propose, and say the " +
        "rest in your reply.",
      true,
    );
  }

  const questions: QuestionInput[] = [];
  for (const [index, entry] of raw.entries()) {
    const q = (entry ?? {}) as Record<string, unknown>;
    const question = String(q.question ?? "").trim();
    if (!question) return text("Every question needs its text.", true);

    // Refused here because past this the operator is the one refused: the
    // answer message quotes every open question, and `sendChatMessage` turns
    // it away and tells them to shorten words they did not write. Named by
    // position rather than quoted, since quoting it is sending the log back.
    if (question.length > MAX_QUESTION_CHARS) {
      return text(
        `Question ${index + 1} is ${question.length.toLocaleString("en-US")} ` +
          "characters long, and a question can be at most " +
          `${MAX_QUESTION_CHARS.toLocaleString("en-US")} characters: every open question is ` +
          "quoted in full in the message that answers it, and past this that " +
          "message is too long to send. Nothing was asked. Put the long part — " +
          "a log, a diff, a listing — in your reply, or name the file it is in, " +
          "and ask the question on its own.",
        true,
      );
    }

    // Normalized first, so every refusal below counts what would actually be
    // rendered rather than what arrived: twenty distinct choices and twenty
    // copies of one are different mistakes and get different sentences.
    const choices = normalizeChoices(q.choices);
    const allowText = q.allowText !== false;

    if (choices.length > MAX_QUESTION_CHOICES) {
      return text(
        `"${question}" offers ${choices.length} choices, and the most that can ` +
          `be shown is ${MAX_QUESTION_CHOICES}. Past that it is a search rather ` +
          "than a decision — narrow it, or ask it in the open.",
        true,
      );
    }
    // The question cap's reason, for the text the operator answers with
    // rather than the text they answer: a picked choice is quoted as the
    // answer, so an overlong one gets them refused for pressing its button.
    // Named by position and not quoted, for the same reason as above.
    const overlong = choices.findIndex((choice) => choice.length > MAX_CHOICE_CHARS);
    if (overlong !== -1) {
      return text(
        `Choice ${overlong + 1} of question ${index + 1} is ` +
          `${choices[overlong].length.toLocaleString("en-US")} characters long, and a ` +
          `choice can be at most ${MAX_CHOICE_CHARS.toLocaleString("en-US")} characters: ` +
          "the one picked is quoted as the answer in the message that answers the " +
          "question, and past this that message can be too long to send. Nothing " +
          "was asked. Put the detail in your reply and offer a short label for it.",
        true,
      );
    }
    // One choice is not a choice, and the operator has no way to say so — it
    // reads as a decision already taken. Refused rather than quietly turned
    // into free text, because which of the two the model meant is not
    // something this route can know.
    if (choices.length === 1) {
      return text(
        `"${question}" offers one choice, which is not a choice. Offer at ` +
          "least two, or omit choices and let the operator answer in their " +
          "own words.",
        true,
      );
    }
    // The unanswerable question, and the one this route exists to catch: no
    // choices and no typing is a card with nothing on it to press, holding one
    // of the operator's five slots until some later message supersedes it. It
    // is reachable without the model meaning any of it — `choices` sent as a
    // bare string normalizes to none, which is exactly the arrival shape
    // `normalizeChoices` is built to survive — so it is refused by name rather
    // than by turning `allowText` back on, which would answer a different
    // question from the one that was asked.
    if (choices.length === 0 && !allowText) {
      return text(
        `"${question}" offers no choices and does not allow a typed answer, so ` +
          "there is no way to answer it. Offer at least two choices, or leave " +
          "allowText true.",
        true,
      );
    }

    questions.push({
      question,
      choices,
      // True unless the model says otherwise, including when it offers
      // choices: a question the operator cannot answer in their own words is
      // one they answer by ignoring, and a superseded question teaches the
      // model nothing about what it got wrong.
      allowText,
    });
  }

  createQuestions(chatId, questions);

  return text(
    `Recorded ${questions.length} question${questions.length === 1 ? "" : "s"} ` +
      "for the operator. Your turn ends here. Nothing returns their answer to " +
      "you: it arrives as their next message in this conversation, with each " +
      "question quoted above the answer to it. Finish your reply now — say " +
      "what you asked, why it changes what you would propose, and what you " +
      "would propose under each answer — and do NOT call this again.",
  );
}

/**
 * What a `supersedes` argument names, refusing it by name where it names
 * nothing. Shared by both proposal tools, because the argument is shared.
 *
 * Refused rather than dropped, which is `agentId`'s rule and matters more here:
 * a supersede the model believes it made and this route quietly ignored is the
 * corrected card written *beside* the wrong one, which is two cards for one job
 * and the exact outcome the argument exists to remove. The sentence names both
 * spellings, because the model holds two — its own label and the proposalId
 * that came back — and a refusal that names one sends it to guess the other.
 */
function supersedeTarget(
  proposals: readonly ChatProposalRow[],
  reference: string,
): { ok: true; target: ChatProposalRow } | { ok: false; message: string } {
  const target = proposalByReference(proposals, reference);
  if (target) return { ok: true, target };
  return {
    ok: false,
    message:
      `Nothing in this conversation is called "${reference}", so there is ` +
      "nothing to replace and nothing was proposed. Call list_proposals: " +
      "supersedes takes either the id you gave a proposal or the proposalId " +
      "that came back when you made it.",
  };
}

/** One sentence, shared by both proposal tools, because the limit is shared. */
function pendingLimitMessage(count: number): string {
  return (
    `This chat already has ${count} proposals waiting for approval, which is ` +
    `the limit (${MAX_PENDING_PROPOSALS}). A list that long stops getting read ` +
    "before it gets approved. Tell the operator what you would propose next " +
    "and ask them to approve or reject these first, or narrow what you are " +
    "proposing."
  );
}

/**
 * Write a template's name, prompt and model, and nothing else.
 *
 * The guards are read off the existing row or off `chatGuards()` and written
 * straight back, so there is no argument on this tool that could move one. That
 * is the same division `planProposal` enforces at approval time, applied here
 * because a template the chat could arm would be a route to `--permission-mode`
 * that outlives the conversation — worse than a proposal, which at least gets
 * looked at once before it runs.
 *
 * The model is the third thing rather than a hole in that division, on the
 * ground `agents.ts` states and `planProposal` restates: it moves cost rather
 * than capability, and every cost guard already covers it because the run's
 * spend lands on its own `result` event whatever model produced it. What it can
 * outlive the conversation as is a template that costs more or less than it
 * did, which is why the write is said in the thread rather than only returned.
 *
 * The write is recorded in the thread rather than left to the model to mention.
 * A proposal has a card; this has nothing, and rewriting a prompt the operator
 * wrote and tested is not something they should find out about by reading a
 * template weeks later and wondering when it changed.
 */
function saveTemplate(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "prompt", "name", "templateId", "model");
  if (notString) return notString;
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) return text("A template needs a prompt.", true);

  const templateId = String(args.templateId ?? "").trim();
  const existing = templateId ? getTemplate(templateId) : null;
  if (templateId && !existing) {
    return text(
      `No template with id "${templateId}". Call list_templates, or omit ` +
        "templateId to create a new one.",
      true,
    );
  }

  const name = String(args.name ?? "").trim() || existing?.name || "";
  const guards = existing ?? chatGuards();

  // Refused in the model's own turn, `agentRefusal`'s rule: this is the moment
  // it can act on the sentence, and a template that names a model no door will
  // accept is a run refused weeks later with nothing on the page to explain it.
  //
  // Only what the *argument* names. A model carried off the row is a field this
  // tool is preserving rather than writing — the update replaces the template
  // wholesale, so every untouched field passes through here — and refusing a
  // prompt rewrite over a model somebody else chose and an operator has since
  // switched off would be this check deciding something it was told not to.
  // That one is the run door's to refuse, in front of the person starting it.
  const model =
    args.model === undefined ? (existing?.model ?? null) : modelArgument(args.model);
  if (args.model !== undefined) {
    const refusal = modelRefusal(getSettings().modelCatalogue, model);
    if (refusal) return text(refusal, true);
  }
  const input = {
    name,
    prompt,
    mountId: existing?.mountId ?? null,
    folder: existing?.folder ?? null,
    isolate: guards.isolate,
    permissionMode: guards.permissionMode,
    // Carried from the row rather than taken from an argument, and named here
    // for the reason every other field on this object is: the update replaces
    // the template wholesale, so a field this list forgets is a field the chat
    // silently deletes. There is deliberately no argument for it — which agent
    // a template names is one of the facts a person chose, and this tool may
    // write a prompt and nothing else.
    agentId: existing?.agentId ?? null,
    // The one field on this object an argument may move, and the sentence
    // above is why it can: a model decides what a run from this template
    // costs, which every cost guard already covers, and never what it may do.
    // Omitted leaves the row's own answer alone — this update replaces the
    // template wholesale, so a forgotten field is one the chat silently
    // deletes — and the empty string is a real answer that clears it, since
    // `normalizeTemplateInput` reads blank as "names no model".
    model,
    budget: guards.budget,
  };

  // Re-read through the same normaliser the form uses, so a prompt or name this
  // tool accepts is exactly one the operator could have typed.
  const normalized = normalizeTemplateInput(input, {
    agents: currentAgentKnowledge(),
  });
  if (!normalized.ok) return text(normalized.error, true);

  try {
    const saved = existing
      ? updateTemplate(existing.id, normalized.value)
      : createTemplate(normalized.value);
    if (!saved) return text("That template was deleted while saving.", true);
    // Said in the thread as well as the prompt, because it is the second saved
    // value this tool writes and the one the operator would otherwise meet on a
    // bill: a template that quietly changed price weeks ago is a fact nothing
    // else on the page reports. Said outside the guard sentence, which stays
    // exactly as true — the same separation the proposal card makes.
    const onModel = saved.model
      ? ` It runs on ${saved.model}.`
      : " It names no model, so runs from it use your default.";
    appendMessage(
      chatId,
      "system",
      existing
        ? `The chat rewrote the prompt of the “${saved.name}” template.${onModel} ` +
          "Its guards are unchanged."
        : `The chat saved a new template, “${saved.name}”, under your default ` +
          `guard set.${onModel}`,
    );
    return text(
      `${existing ? "Rewrote" : "Saved"} template “${saved.name}” (id ${saved.id}). ` +
        `Model: ${saved.model ?? "none, so the operator's default applies"}. ` +
        `Its guards are unchanged: ${saved.permissionMode}, ` +
        `${saved.isolate ? "own checkout" : "the operator's own folder"}, ` +
        `${saved.budget.maxIterations ?? "no"} work-cycle limit.`,
    );
  } catch (err) {
    // A duplicate name arrives here as the sentence the form would show.
    return text(err instanceof Error ? err.message : String(err), true);
  }
}

/**
 * Record one proposal, refusing anything that could not later be approved.
 *
 * Deliberately stricter than it has to be. `planProposal` and `createRun` both
 * check these again at approval time and only those checks guard anything —
 * but a proposal that cannot be approved is discovered by a person clicking
 * Approve on a list of twenty, which is the wrong moment and the wrong person.
 * The same reasoning `normalizeTemplateInput` gives for validating at the form.
 */
/**
 * The model decider's verdict for a proposal, or null where it is off or the
 * proposal is not its to answer. Reads the arguments `proposeRun` will
 * validate, without validating them: a proposal that is then refused costs one
 * wasted local call, which is cheaper than threading an await through the
 * checks.
 */
async function proposalModelDecision(args: Record<string, unknown>): Promise<ModelDecision | null> {
  // `proposeRun` refuses each of these by name before it reads the verdict, so
  // asking the decider about one read through `String()` is a local call spent
  // on a card that is never written.
  if (nonStringArg(args, "model", "templateId", "agentId", "provider", "title", "task")) return null;
  const templateId = String(args.templateId ?? "").trim();
  const template = templateId ? getTemplate(templateId) : null;
  const agentId = String(args.agentId ?? "").trim();
  const agent = agentId ? getAgent(agentId) : null;
  const provider = String(args.provider ?? "").trim() || null;
  const applies = deciderApplies({
    provider,
    named: modelArgument(args.model),
    templateModel: template?.model,
    agentModel: agent?.model,
  });
  const title = String(args.title ?? "").trim();
  const task = String(args.task ?? "").trim();
  if (!applies || !task) return null;
  return decideRunModel({
    task: title ? `${title}\n\n${task}` : task,
    agent: agent?.name ?? null,
    template: template?.name ?? null,
    provider,
  });
}

function proposeRun(args: Record<string, unknown>, chatId: string, decision: ModelDecision | null) {
  // Every text argument, asked before the first `String()` below reads any of
  // them: an object `task` was a card, and on approval a billed run, whose
  // whole brief was "[object Object]", and a one-element list `supersedes` or
  // `id` was quietly read as the label inside it.
  const notString = nonStringArg(
    args,
    "title",
    "task",
    "templateId",
    "agentId",
    "provider",
    "mountId",
    "folder",
    "supersedes",
    "id",
    "model",
  );
  if (notString) return notString;

  const templateId = String(args.templateId ?? "").trim();
  const template = templateId ? getTemplate(templateId) : null;
  if (templateId && !template) {
    return text(
      `No template with id "${templateId}". Call list_templates and use an id ` +
        "from it, or omit templateId to use the operator's default guard set.",
      true,
    );
  }

  // The agent, refused here as well as at approval for the reason the template
  // above it is: a proposal that cannot be approved is otherwise discovered by
  // a person clicking Approve on a list of twenty. It is the same
  // `agentRefusal` the run door, the template door and every workflow door use,
  // so an agent that has gone is one sentence wherever it is named — and it is
  // a refusal rather than a silent drop, because a run proposed "as the
  // reviewer" and started as nobody is bit-for-bit a run that was never given
  // one.
  const agentId = String(args.agentId ?? "").trim() || null;
  if (agentId !== null) {
    const refusal = agentRefusal(agentId, currentAgentKnowledge());
    if (refusal) return text(`${refusal} Call list_agents for the ids.`, true);
  }

  const title = String(args.title ?? "").trim();
  if (!title) return text("A proposal needs a title.", true);

  const task = String(args.task ?? "").trim();
  if (!task) {
    return text(
      "A proposal needs a task. It is the whole brief the agent gets besides " +
        "the template's own prompt.",
      true,
    );
  }

  // Null means "whatever the template says". "" is a real answer — the mount
  // root — so the two are never collapsed. See the same note in planProposal.
  const hasMount = args.mountId !== undefined && args.mountId !== null && args.mountId !== "";
  let mountId: string | null = null;
  let folder: string | null = null;

  if (hasMount) {
    mountId = String(args.mountId);
    if (!mountById(mountId)) {
      return text(
        `No workspace mount called "${mountId}". Call list_folders for the ids.`,
        true,
      );
    }
    // `propose_workflow`'s rule, for its reason: `""` is the mount root and a
    // real answer, where an omitted folder is not that answer, and reading one as
    // the other puts the run on the whole mount — the one folder claim that
    // blocks every other run under it, approved in a batch as a card that looks
    // like any other.
    if (args.folder === undefined || args.folder === null) {
      return text(
        "This names a mount and no folder. Pass the folder exactly as " +
          'list_folders gives it, or "" if you really mean the whole ' +
          "workspace, which blocks every other run under it.",
        true,
      );
    }
    folder = String(args.folder);
    try {
      resolveWorkspaceFolder(folder, mountId);
    } catch (err) {
      return text(
        `That folder cannot be used: ${err instanceof Error ? err.message : String(err)}. ` +
          "Use a folder exactly as list_folders gives it.",
        true,
      );
    }
  } else if (String(args.folder ?? "").trim() !== "") {
    // Refused rather than dropped, `list_tasks`' reason: a folder path alone
    // does not say which mount it is on, and a templated proposal would
    // otherwise run in the template's folder under a reply that never says the
    // one the model named was ignored.
    return text(
      `folder "${String(args.folder)}" needs mountId beside it — a folder path ` +
        "alone does not say which mount it is on. Call list_folders for both, " +
        "or leave both out to run where the template says.",
      true,
    );
  } else if (!template) {
    return text(
      "A proposal with no template has to name where it runs. Pass mountId " +
        "and folder from list_folders.",
      true,
    );
  } else if (template.mountId === null) {
    return text(
      `The "${template.name}" template does not name a folder, so this ` +
        "proposal has to. Pass mountId and folder from list_folders.",
      true,
    );
  }

  // The chat's own label, and what it says this run starts after. Checked here
  // rather than only at approval for the reason everything else in this
  // function is: a chain that cannot be wired is otherwise discovered by a
  // person clicking Approve on a list of twenty, and what they are shown then
  // is one proposal failing over a label they never saw.
  const proposals = listProposals(chatId);
  const labels = new Map<string, ChatProposalRow>();
  for (const p of proposals) {
    if (!p.spec_id) continue;
    // A replaced card does not hold its label: the replacement inherits it, and
    // the two can share a `created_at` — so insert order decides this on a uuid
    // tiebreak, and losing it refuses an edge onto a card that is still
    // waiting. `approveRunBatch` carries the same line for the same reason.
    if (p.status === "superseded" && labels.has(p.spec_id)) continue;
    labels.set(p.spec_id, p);
  }

  // The card this one replaces, resolved before anything below reads a label or
  // counts what is waiting: it frees the label it holds and it does not add a
  // card to the panel. The write itself is `createProposalReplacing`, at the
  // bottom, and only there is its status decided — everything here is read.
  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(proposals, supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  // The limit counts cards waiting for a decision, and a replacement does not
  // add one — the same transaction that writes it decides the one it replaces.
  // Counting it would make a chat at the ceiling unable to correct its own
  // cards, and the refusal would tell it to propose fewer, which is the one
  // thing it was already doing.
  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const ownSpecId = String(args.id ?? "").trim() || null;
  if (ownSpecId !== null) {
    if (!SPEC_ID.test(ownSpecId)) {
      return text(
        `"${ownSpecId}" is not a usable id. An id is 1–64 letters, digits, ` +
          "hyphens or underscores.",
        true,
      );
    }
    // Only against what is still undecided: a label reused after the first one
    // has become a run is unambiguous, because a dependency resolves against
    // the batch first and only then against what already started. The card
    // being replaced is undecided as this is read and decided by the time the
    // row is written, so it is excluded here — otherwise re-proposing the same
    // work under the same label, which is the ordinary correction, refuses
    // itself.
    const holder = labels.get(ownSpecId);
    if (holder && holder.id !== superseded?.id && holder.status === "pending") {
      return text(
        "Another proposal waiting for approval in this chat is already " +
          `labelled "${ownSpecId}". Give this one a different id.`,
        true,
      );
    }
  }

  // What the row will end up labelled: a replacement that names no label of its
  // own inherits the one it replaces, so an edge a sibling already wrote
  // against that label still points at a card the operator can approve. The
  // *write* of it is `createProposalReplacing`'s, which is the only caller-proof
  // place for it; this is the same value, read here because the checks below
  // need to know the label before the row exists.
  const specId = ownSpecId ?? superseded?.spec_id ?? null;

  // Absent is "starts at once" and anything else that is not a list is
  // refused, `planEmission`'s rule: the list sent as a JSON string, read as
  // absent, is a card with no "starts after" line and a run started on top of
  // the one it was told to wait for.
  if (args.dependsOn !== undefined && args.dependsOn !== null && !Array.isArray(args.dependsOn)) {
    return text(
      "dependsOn is not a list. It has to be a list of {id, edge} objects " +
        "naming other proposals in this chat, or left out for a run that " +
        "starts once approved.",
      true,
    );
  }
  const dependsOn: ProposalDependency[] = [];
  for (const [at, raw] of (Array.isArray(args.dependsOn) ? args.dependsOn : []).entries()) {
    const d = (raw ?? {}) as Record<string, unknown>;
    // `["first"]` was read as the label inside it: an edge onto a card the
    // model never named, which is a run told to wait for the wrong thing.
    const notEntryString = nonStringEntry(`dependsOn entry ${at + 1}`, d, "id", "edge");
    if (notEntryString) return notEntryString;
    const on = String(d.id ?? "").trim();
    if (specId !== null && on === specId) {
      return text("A proposal cannot start after itself.", true);
    }
    const target = labels.get(on);
    if (!target) {
      return text(
        `This is set to start after "${on}", which is not a proposal in this ` +
          "chat. Give the earlier proposal an id and name that one, or call " +
          "list_proposals for the ids already used.",
        true,
      );
    }
    // The card this call is replacing, named as something to wait for. Refused
    // here rather than left to approval, where it arrives as "superseded and
    // never became a run" about a row this same call decided: the label either
    // belongs to this proposal by inheritance — which is starting after itself
    // — or belongs to a card that is about to stop existing as a run.
    if (superseded && target.id === superseded.id) {
      return text(
        `This replaces "${on}", so it cannot also start after it. Drop it from ` +
          "dependsOn, or propose the two separately.",
        true,
      );
    }
    // A workflow or schedule card holds a label only by inheriting it from a
    // run card it replaced, and approving one saves something rather than
    // starting a run — so the click would refuse this card by name, in
    // `unresolvedDependency`'s words. Asked before the status checks, for that
    // function's reason: what the card is decides whether it could ever be a
    // run at all.
    if (target.kind !== "run") {
      const saves = target.kind === "workflow" ? "a graph" : "a schedule";
      return text(
        `"${on}" is a ${target.kind} proposal: approving it saves ${saves} ` +
          "rather than starting a run, so nothing can start after it. Name a " +
          "run proposal, or drop it from dependsOn.",
        true,
      );
    }
    if (target.status === "rejected" || target.status === "failed") {
      return text(
        `"${on}" was ${target.status} and never became a run, so nothing can ` +
          "start after it.",
        true,
      );
    }
    // A card that was replaced never becomes a run of its own, so an edge onto
    // it is one the operator's click would fail by name. The replacement
    // usually inherits the label, in which case `labels` resolved to the
    // replacement and this never fires; what reaches here is an edge onto a
    // label the correction deliberately dropped.
    if (target.status === "superseded") {
      return text(
        `"${on}" was replaced by another proposal and never became a run, so ` +
          "nothing can start after it. Name the proposal that replaced it — " +
          "call list_proposals for its id.",
        true,
      );
    }
    if (dependsOn.some((existing) => existing.specId === on)) {
      return text(
        `"${on}" is named twice, so it is unclear which condition applies.`,
        true,
      );
    }
    const edge = String(d.edge ?? "");
    if (!(DEPENDENCY_EDGES as readonly string[]).includes(edge)) {
      return text(
        `Starting after "${on}" needs a condition: ${DEPENDENCY_EDGES.join(" or ")}.`,
        true,
      );
    }
    dependsOn.push({
      specId: on,
      edge: edge as DependencyEdge,
      // `=== true` for the reason `POST /api/runs` reads it that way: it
      // decides which branch a billed agent commits to, so anything else off
      // the wire must fail safe.
      continueBranch: d.continueBranch === true,
    });
  }

  // Carrying a branch on needs a checkout at both ends, and at most one of
  // them. `admitDependencies` refuses both of these as well, but it does so
  // when the operator clicks and in terms of run ids they have never seen —
  // and the second one is not even a mistake the model can see it made, since
  // isolation is on a guard set it never chose.
  const continuing = dependsOn.filter((d) => d.continueBranch);
  if (continuing.length > 1) {
    return text(
      `This is set to carry on the branch of both "${continuing[0].specId}" and ` +
        `"${continuing[1].specId}". A run can only continue one branch.`,
      true,
    );
  }
  if (continuing.length === 1) {
    const predecessor = labels.get(continuing[0].specId)!;
    const flat = [
      { label: "This proposal", guards: template ?? chatGuards() },
      {
        label: `"${continuing[0].specId}"`,
        // An untemplated predecessor by the set its card froze, the one
        // `approveProposal` starts it under: today's default answers about a
        // run that will not exist if the operator changed it since.
        guards: predecessor.template_id
          ? (getTemplate(predecessor.template_id) ?? chatGuards())
          : (proposalGuards(predecessor) ?? chatGuards()),
      },
    ].find((end) => !end.guards.isolate);
    if (flat) {
      return text(
        `${flat.label} works directly in the folder rather than in a checkout ` +
          "of its own, so there is no branch to carry on. Both runs need guards " +
          "that isolate — a template that does, or ask the operator to change " +
          "the default guard set.",
        true,
      );
    }
    // The third condition `admitDependencies` refuses, and the one it is worst
    // at refusing: a rival is another *proposal*, so what the operator is shown
    // at the click is two run ids for two cards, and — since a proposal that
    // fails to start is terminal — one of the cards is gone. Asked here after
    // the guard check above, because with no branch at either end there is
    // nothing for a rival to be claiming. The card being replaced is no rival,
    // for the reason it does not count against the pending limit: it is
    // decided in the same transaction that writes this one, and counted it
    // refuses the correction of any card that carries a branch on.
    const rival = rivalContinuation(
      continuing[0].specId,
      continuing[0].edge,
      proposals.filter((p) => p.id !== superseded?.id).map((p) => ({
        specId: p.spec_id,
        title: p.title,
        status: p.status,
        dependsOn: proposalDeps(p),
      })),
    );
    if (rival) {
      const named = rival.specId ? `"${rival.specId}"` : `“${rival.title}”`;
      const instead = rival.specId
        ? `Start this one after "${rival.specId}" instead, or drop `
        : "That one carries no id, so nothing can be chained behind it: drop ";
      return text(
        `${named} is already waiting to carry on "${continuing[0].specId}"'s ` +
          "branch, and two runs cannot extend the same one unless one starts only " +
          `on success and the other only on failure. ${instead}` +
          "continueBranch so this one cuts a branch of its own.",
        true,
      );
    }
  }

  const notPrompt = nonStringArg(args, "promptOverride");
  if (notPrompt) return notPrompt;
  const promptOverride = String(args.promptOverride ?? "").trim() || null;

  // Checked against a list of models, unlike every version of this route before
  // `settings.modelCatalogue` existed. The objection that kept it free text was
  // that a list *this build* knows would refuse whatever ships next month, and
  // it stood for as long as the list would have been this build's; the one it
  // reads now is the operator's, and an id they have not got is a card that
  // starts a run which dies at its first spawn. What has not changed is what
  // this can refuse *for*: the model reaches `--model` and nothing else, so
  // this is validation and never a guard.
  //
  // Refused here and **not** again at the click. `docs/agent/chat.md` sorts a
  // proposal's fields by whether they decide something about the run: a model
  // switched off between the write and the press changes what the run costs,
  // which every guard on the card already measures rather than being set by,
  // and nothing about what it may do — so it sits with `task_ids` on the side
  // that never refuses an approval, not with `template_id` on the side that
  // does. Refusing there would be terminal for every member of the batch.
  //
  // Blank is "named none": whitespace must not become `--model "  "`.
  //
  // Judged against the list of the provider the card names, once that is
  // known below — a Codex slug is on the Codex list and never on the Claude
  // one, and the reverse.
  const model = modelArgument(args.model);

  // Narrowed against the list `POST /api/runs` narrows against, for its reason:
  // a value nothing recognises must not become a run that quietly spawned
  // Claude Code instead. Absent is the ordinary run and stays null.
  const providerRaw = String(args.provider ?? "").trim();
  if (providerRaw && !(RUN_PROVIDERS as readonly string[]).includes(providerRaw)) {
    return text(
      `Unknown provider "${providerRaw}". Use one of ${RUN_PROVIDERS.join(", ")}, ` +
        "or omit it for the ordinary Claude Code run.",
      true,
    );
  }
  const provider = (providerRaw || null) as RunProviderDTO | null;
  // Refused rather than dropped: `planProposal` would drop it, and a card
  // saying "on claude-opus-5-5" over a run that starts on Codex's default is
  // a card that says something false.
  // The same reason one field over: an agent's prompt reaches only Claude
  // Code's `--agent`, so a card saying "as the reviewer" over a Codex run is a
  // run that is not the reviewer, which the agent door refuses everywhere else.
  if (provider === "codex" && agentId) {
    return text(
      "A Codex run cannot be started as a saved agent — the agent's prompt " +
        "reaches Claude Code only. Drop agentId, or drop provider.",
      true,
    );
  }
  // Refused at the tool rather than left to the click, which refuses it too:
  // a card for a provider nobody is signed into is discovered by a person
  // pressing Approve.
  if (provider === "local" && !getLocalSignIn()) {
    return text(
      "The local provider is signed out, so a local run could not start. Ask " +
        "the operator to sign in under Settings, or drop provider.",
      true,
    );
  }
  if (provider === "local" && model) {
    return text(
      `A local run cannot take ${model}: its server knows none of the listed ` +
        "ids, and it runs the model the operator signed in with. Omit model.",
      true,
    );
  }
  if (provider !== "local") {
    const modelProblem =
      provider === "codex"
        ? modelRefusal(getSettings().codexModelCatalogue, model, "codex")
        : modelRefusal(getSettings().modelCatalogue, model);
    if (modelProblem) return text(modelProblem, true);
  }
  // Here as well as at the click, so the model can act on it while it is
  // still writing the card. The guards are the ones the run would start under
  // — the template's, or the default set this proposal is about to freeze.
  const terminus = providerTerminusRefusal(
    provider,
    template ? template.budget : chatGuards().budget,
  );
  if (terminus) {
    return text(
      `${terminus} ${template ? `The "${template.name}" template has` : "The operator's default guard set has"} ` +
        "neither. Name a template that does, or ask the operator.",
      true,
    );
  }

  // The board rows this run is for, refused here for the template's and the
  // agent's reason and gating nothing at the click, unlike either of them: a
  // proposal that named a task nobody can find is discovered by a person
  // reading a card, which is the wrong moment, but a task *deleted* between the
  // proposal and the press changes nothing about the run and must not refuse
  // the approval. `readTaskLinks` owns the rule and the wording so a chat and a
  // block say the same thing — including the refusal of a brief that names a
  // task this run would not be linked to, which is the one that keeps a run
  // from doing three tasks' work and closing one. A closed task is accepted —
  // see docs/agent/taskboard.md.
  //
  // Read on every proposal rather than only when ids were named, because the
  // failure is precisely the proposal that named none and put tasks in its text.
  //
  // `localRun` is the card's provider, for the orchestrator block's reason: a
  // task a frontier review marked needs-frontier is refused here by name, where
  // the chat can still act on it, and nothing at the click would stop the
  // local run claiming it.
  const board = currentTaskKnowledge();
  const links = readTaskLinks(
    args,
    [title, task, promptOverride ?? ""].join("\n"),
    board,
    { localRun: provider === "local" },
  );
  if (!links.ok) return text(`${links.reason} Nothing was proposed.`, true);
  const taskIds = links.taskIds;

  // The decider only ever answers where the chat named none, so this fills
  // the proposal's own rung rather than outranking anything on it; the note
  // goes on the card either way.
  const proposedModel = model ?? decision?.model ?? null;

  const input: ProposalInput = {
    templateId: template ? template.id : null,
    agentId,
    model: proposedModel,
    modelNote: decision?.note ?? null,
    provider,
    taskIds,
    title,
    task,
    promptOverride,
    mountId,
    folder,
    // Only the model's own. Null lets `createProposalReplacing` hand over the
    // label of the card being replaced, so one function decides it.
    specId: ownSpecId,
    dependsOn,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this run, and no change to that one. Say what " +
        "happened; if the work is still worth doing, propose it as a new run " +
        "saying what you would have changed.",
      true,
    );
  }
  const proposal = written.proposal;

  const guards = template
    ? `template "${template.name}"${promptOverride ? ", with a prompt you rewrote" : ""}`
    : "the operator's default guard set";
  // Said outside the guard clause, because an agent bounds nothing — the same
  // separation the run page and the workflow canvas make, so this app never
  // words it as though naming one narrowed anything.
  const asAgent = agentId
    ? ` It runs as ${currentAgentKnowledge().get(agentId)?.name ?? "the agent you named"}.`
    : "";
  // Outside the guard clause for the agent's reason, and said back at all
  // because what a named model displaces is the operator's own default — so it
  // is a fact the reply should carry rather than one the operator meets on a
  // bill. Silent where none was named: the card draws no row there either.
  const onModel = model
    ? ` It runs on ${model}.`
    : proposedModel
      ? ` It runs on ${proposedModel}, which the model decider picked; the card says so.`
      : "";
  const onProvider =
    provider && provider !== "claude"
      ? ` It is spawned as ${RUN_PROVIDER_LABEL[provider]}, and the card says so.`
      : "";
  // Said back for the model's reason and with the model's caveat: it is a fact
  // the operator should meet on the card rather than work out. Every title, so
  // a model that meant three tasks can see whether it linked three. Worded so
  // nothing reads as a close: the run claims them when it starts and closes each
  // itself, and a reply reading as though finishing closed them is what would
  // make a model stop filing the follow-up.
  const forTask =
    taskIds.length > 0
      ? ` It is for ${taskIds
          .map((id) => `“${board.get(id)?.title ?? id}”`)
          .join(", ")} on the board; the run claims ${
          taskIds.length === 1 ? "that task" : `all ${taskIds.length}`
        } when it starts and can close only ${
          taskIds.length === 1 ? "it" : "those"
        }.`
      : "";
  const after =
    dependsOn.length === 0
      ? ""
      : ` It starts after ${dependsOn
          .map(
            (d) =>
              `"${d.specId}" (${d.edge}${d.continueBranch ? ", on its branch" : ""})`,
          )
          .join(" and ")} — say so, because both have to be approved in the ` +
        "same click unless the earlier one has already started.";
  // Said back because the operator sees one card where the model wrote two, and
  // the model's reply is the only place the *first* one is accounted for at all
  // — a reply that describes this as a new proposal reads as work added rather
  // than work corrected. The inherited label is named for `after`'s reason: it
  // is what a sibling's dependsOn resolves against.
  const replacing = superseded
    ? ` It replaces “${superseded.title}”, which is no longer waiting` +
      (ownSpecId === null && specId !== null
        ? ` and whose id "${specId}" this one now carries.`
        : ".")
    : "";
  return text(
    `Proposed "${title}" (id ${proposal.id}) under ${guards}.${asAgent}${onModel}${onProvider}${forTask}${replacing}${after} ` +
      "It is waiting for the operator to approve it; nothing is running.",
  );
}
