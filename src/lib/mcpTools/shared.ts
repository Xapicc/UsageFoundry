import {
  FAILURES_LISTED_DEFAULT,
  FAILURES_LISTED_MIN,
  MAX_FAILURES_LISTED,
  RECENT_ROWS_DEFAULT,
  RECENT_ROWS_MAX,
  RECENT_ROWS_MIN,
} from "../mcpLimits";
import { MAX_REMOTES_READ } from "../workspace";
import { TASK_PRIORITIES } from "../tasks";

/**
 * The read-only tools both orchestrator subjects get, and the whole of the
 * shared list.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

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
export const SHARED_TOOLS = [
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
      "mentioning rather than duplicating. Each lists its variables: the " +
      "inputs a press of Run fills in, which replace {{name}} in its blocks' " +
      "tasks. A long defaultValue is clipped and says how much was cut, and " +
      "usedIn shows up to three places an input's value lands, each with the " +
      "text either side of it.",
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
          minimum: FAILURES_LISTED_MIN,
          maximum: MAX_FAILURES_LISTED,
          description: "How many of each list to return.",
        },
      },
      additionalProperties: false,
    },
  },
];
