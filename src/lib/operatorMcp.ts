/**
 * The operator's MCP surface: what a Claude Code session outside this app — the
 * operator's own terminal, not a child this app spawned — may ask of it, and
 * which REST handler answers each question.
 *
 * **Every tool is a REST call the operator could already make**, and that is
 * the whole of the authorisation argument. The route that serves these tools
 * sits behind the ordinary gate, so the caller has already shown
 * `UF_AUTH_TOKEN` or a session cookie, and each tool is answered by the same
 * handler the board and the new-run form post to — the same validation, the
 * same refusal sentences, the same `request_log` row, and the actor
 * `operator` that those routes fix. Nothing here is a second implementation of
 * a rule; a tool that needed one would be a capability this surface invented,
 * and it would belong on `/api/mcp` with its own subject instead.
 *
 * Pure on purpose: this module decides which handler a call reaches and with
 * what, and the route does the reaching. Every way that mapping goes wrong is
 * silent — an argument dropped on the way to `POST /api/runs` is a billed run
 * started without the limit or the task link that was asked for — so the
 * mapping is what the test beside this file pins.
 */

/** The REST handlers a tool may reach, by the path they are mounted on. */
export type OperatorRoute =
  | "folders"
  | "agents"
  | "usage"
  | "runs"
  | "run"
  | "run.resume"
  | "run.diff"
  | "tasks"
  | "task"
  | "task.comments"
  | "task.deps";

export type OperatorMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface OperatorCall {
  route: OperatorRoute;
  method: OperatorMethod;
  /** The `[id]` segment, for the routes that have one. */
  id?: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

export type OperatorCallReading =
  | { ok: true; call: OperatorCall }
  | { ok: false; error: string };

type JsonSchema = Record<string, unknown>;

interface OperatorTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Arguments already checked against `inputSchema`'s property names. */
  toCall(args: Record<string, unknown>): OperatorCallReading;
}

const RUN_ID = { type: "string", description: "The run's full id, as list_runs gives it." };
const TASK_ID = {
  type: "string",
  description: "The task's full 36-character id, as list_tasks gives it. A prefix is not resolved.",
};
const TASK_STATUS = { type: "string", enum: ["open", "claimed", "done", "dropped"] };
const TASK_PRIORITY = { type: "string", enum: ["urgent", "high", "normal", "low"] };
const PAGE = {
  limit: { type: "number", description: "Rows to take; the route clamps it." },
  offset: { type: "number", description: "Rows to skip." },
};

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

/** The `[id]` a call names, or the sentence refusing it. */
function idArgument(
  args: Record<string, unknown>,
  key: string,
): { ok: true; id: string } | { ok: false; error: string } {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, error: `${key} is required and has to be a string id.` };
  }
  return { ok: true, id: value.trim() };
}

/**
 * The arguments a GET passes on as its query string.
 *
 * An object or a list is refused rather than stringified: `String({})` is
 * `[object Object]`, a filter that matches no row, and an empty list is the
 * answer that reads as "nothing there".
 */
function queryOf(
  args: Record<string, unknown>,
  keys: readonly string[],
): { ok: true; query: Record<string, string> } | { ok: false; error: string } {
  const query: Record<string, string> = {};
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "object") {
      return { ok: false, error: `${key} has to be a string, a number or a boolean.` };
    }
    query[key] = String(value);
  }
  return { ok: true, query };
}

/** Every argument but the path id, handed to the route as its JSON body. */
function bodyWithout(args: Record<string, unknown>, idKey: string): Record<string, unknown> {
  const { [idKey]: _id, ...rest } = args;
  return rest;
}

function get(route: OperatorRoute, keys: readonly string[] = []) {
  return (args: Record<string, unknown>): OperatorCallReading => {
    const read = queryOf(args, keys);
    return read.ok ? { ok: true, call: { route, method: "GET", query: read.query } } : read;
  };
}

function onId(
  route: OperatorRoute,
  method: OperatorMethod,
  idKey: string,
  carries: "nothing" | "body" | "query" = "nothing",
) {
  return (args: Record<string, unknown>): OperatorCallReading => {
    const id = idArgument(args, idKey);
    if (!id.ok) return id;
    if (carries === "body") {
      return { ok: true, call: { route, method, id: id.id, body: bodyWithout(args, idKey) } };
    }
    if (carries === "query") {
      const read = queryOf(bodyWithout(args, idKey), Object.keys(bodyWithout(args, idKey)));
      if (!read.ok) return read;
      return { ok: true, call: { route, method, id: id.id, query: read.query } };
    }
    return { ok: true, call: { route, method, id: id.id } };
  };
}

const TOOLS: readonly OperatorTool[] = [
  {
    name: "list_folders",
    description:
      "Every workspace mount and the project folders under it. start_run and create_task take a mountId and a folder from here.",
    inputSchema: schema({}),
    toCall: get("folders"),
  },
  {
    name: "list_agents",
    description: "The saved agents a run can be started as (start_run's agentId), and the ambient ones from ~/.claude/agents.",
    inputSchema: schema({}),
    toCall: get("agents"),
  },
  {
    name: "get_usage",
    description: "What is left of each signed-in provider's 5-hour and weekly windows.",
    inputSchema: schema({}),
    toCall: get("usage"),
  },
  {
    name: "list_runs",
    description: "One page of runs, newest first unless order is \"queue\". Prompts are clipped; get_run has the whole row.",
    inputSchema: schema({
      status: {
        type: "string",
        description: "One status or a comma-separated set, e.g. \"running,queued,paused\". An unknown one is refused.",
      },
      q: { type: "string", description: "Text to search for in the runs." },
      order: { type: "string", enum: ["newest", "queue"] },
      ...PAGE,
    }),
    toCall: get("runs", ["status", "q", "order", "limit", "offset"]),
  },
  {
    name: "get_run",
    description: "One run: status, spend, guards, linked tasks, telemetry.",
    inputSchema: schema({ runId: RUN_ID }, ["runId"]),
    toCall: onId("run", "GET", "runId"),
  },
  {
    name: "get_run_diff",
    description: "What the run changed, as a unified diff. Long diffs are clipped in the reply.",
    inputSchema: schema({ runId: RUN_ID }, ["runId"]),
    toCall: onId("run.diff", "GET", "runId"),
  },
  {
    name: "start_run",
    description:
      "Start a run: a headless, billed agent working in a mounted folder. It is admitted or queued at once and works on in the background; poll get_run. " +
      "Limits left out of budget take the install's defaults; one with neither maxIterations (work cycles) nor maxDurationMinutes is refused. " +
      "Runs default to the install's permission mode, which writes files.",
    inputSchema: schema(
      {
        prompt: { type: "string", description: "The task the agent is given." },
        mountId: { type: "string", description: "The mount, from list_folders." },
        folder: { type: "string", description: "The folder within that mount, from list_folders." },
        model: { type: "string", description: "A model id the install has enabled. Leave out for the default." },
        provider: { type: "string", enum: ["claude", "codex", "local"] },
        permissionMode: { type: "string", enum: ["default", "acceptEdits", "bypassPermissions", "plan"] },
        isolate: { type: "boolean", description: "Work in a git worktree of its own. Leave out for the install's choice." },
        agentId: { type: "string", description: "A saved agent from list_agents." },
        knowledge: { type: "string", enum: ["default", "none"] },
        budget: {
          type: "object",
          description:
            "Limits: maxIterations, maxDurationMinutes, maxRunCostUSD, maxRunTokens, maxSessionFraction and maxWeeklyFraction (0–1), " +
            "maxRunCostFactor, enforcement (\"between-cycles\", \"live\" or \"live-resume\"), continueAfterDone.",
        },
        dependsOn: {
          type: "array",
          description: "Runs this one waits for.",
          items: {
            type: "object",
            properties: {
              runId: { type: "string" },
              edge: { type: "string", enum: ["on-success", "on-finish", "on-failure"] },
              continueBranch: { type: "boolean" },
            },
            required: ["runId", "edge"],
          },
        },
        taskIds: {
          type: "array",
          items: { type: "string" },
          description: "Board tasks this run works. It claims each one when it starts.",
        },
        relatedTaskIds: {
          type: "array",
          items: { type: "string" },
          description: "Board tasks the prompt mentions as context only. The run does not claim them.",
        },
      },
      ["prompt", "folder"],
    ),
    toCall: (args) => ({ ok: true, call: { route: "runs", method: "POST", body: args } }),
  },
  {
    name: "stop_run",
    description: "Stop a run. Between work cycles it is cancelled; mid-cycle the agent is signalled.",
    inputSchema: schema({ runId: RUN_ID }, ["runId"]),
    toCall: onId("run", "DELETE", "runId"),
  },
  {
    name: "resume_run",
    description: "Put a parked run back in the queue now. Its guards are read again before it spawns, so a full window parks it again.",
    inputSchema: schema({ runId: RUN_ID }, ["runId"]),
    toCall: onId("run.resume", "POST", "runId"),
  },
  {
    name: "list_tasks",
    description:
      "One page of the taskboard, across every mount. Briefs are clipped; get_task has the whole one. " +
      "folder matches the absolute folder a task carries, as this list returns it.",
    inputSchema: schema({
      status: TASK_STATUS,
      origin: { type: "string", enum: ["operator", "chat", "block", "run"] },
      priority: TASK_PRIORITY,
      mountId: { type: "string" },
      folder: { type: "string" },
      operatorOnly: { type: "boolean" },
      ...PAGE,
    }),
    toCall: get("tasks", ["status", "origin", "priority", "mountId", "folder", "operatorOnly", "limit", "offset"]),
  },
  {
    name: "get_task",
    description: "One task whole: its brief, the runs started for it, its comment count and its dependencies.",
    inputSchema: schema({ taskId: TASK_ID }, ["taskId"]),
    toCall: onId("task", "GET", "taskId"),
  },
  {
    name: "create_task",
    description: "File a task on the board, as the operator. It is always filed open.",
    inputSchema: schema(
      {
        title: { type: "string" },
        body: { type: "string", description: "The brief." },
        priority: TASK_PRIORITY,
        mountId: { type: "string", description: "Give both mountId and folder, or neither." },
        folder: { type: "string" },
        parentTaskId: TASK_ID,
        operatorOnly: { type: "boolean", description: "Only the operator can do this work; no run may claim it." },
      },
      ["title", "body"],
    ),
    toCall: (args) => ({ ok: true, call: { route: "tasks", method: "POST", body: args } }),
  },
  {
    name: "update_task",
    description:
      "Edit or move a task, as the operator: any of the fields given changes, an absent one is left alone. " +
      "status moves it (open, claimed, done, dropped); claimRunId names the run a claim is for, or null to claim it yourself.",
    inputSchema: schema(
      {
        taskId: TASK_ID,
        title: { type: "string" },
        body: { type: "string" },
        status: TASK_STATUS,
        priority: TASK_PRIORITY,
        claimRunId: { type: ["string", "null"] },
        mountId: { type: ["string", "null"] },
        folder: { type: ["string", "null"] },
        parentTaskId: { type: ["string", "null"] },
        operatorOnly: { type: "boolean" },
        needsFrontier: { type: "boolean" },
      },
      ["taskId"],
    ),
    toCall: onId("task", "PATCH", "taskId", "body"),
  },
  {
    name: "delete_task",
    description: "Delete a task and its comments. Cannot be undone; prefer update_task with status \"dropped\".",
    inputSchema: schema({ taskId: TASK_ID }, ["taskId"]),
    toCall: onId("task", "DELETE", "taskId"),
  },
  {
    name: "list_task_comments",
    description: "A task's comment thread, oldest first.",
    inputSchema: schema({ taskId: TASK_ID }, ["taskId"]),
    toCall: onId("task.comments", "GET", "taskId"),
  },
  {
    name: "comment_on_task",
    description: "Add a comment to a task, as the operator. Comments are append-only and move nothing.",
    inputSchema: schema({ taskId: TASK_ID, body: { type: "string" } }, ["taskId", "body"]),
    toCall: onId("task.comments", "POST", "taskId", "body"),
  },
  {
    name: "get_task_dependencies",
    description: "What a task waits for and what waits for it. depth 2 adds the neighbours' edges.",
    inputSchema: schema({ taskId: TASK_ID, depth: { type: "number", enum: [1, 2] } }, ["taskId"]),
    toCall: onId("task.deps", "GET", "taskId", "query"),
  },
  {
    name: "add_task_dependency",
    description: "Record that taskId waits for dependsOn. Advisory: nothing is blocked by it.",
    inputSchema: schema({ taskId: TASK_ID, dependsOn: TASK_ID }, ["taskId", "dependsOn"]),
    toCall: onId("task.deps", "POST", "taskId", "body"),
  },
  {
    name: "remove_task_dependency",
    description: "Remove the edge saying taskId waits for dependsOn.",
    inputSchema: schema({ taskId: TASK_ID, dependsOn: TASK_ID }, ["taskId", "dependsOn"]),
    toCall: onId("task.deps", "DELETE", "taskId", "body"),
  },
];

/** What `tools/list` answers with. */
export function operatorToolList(): { name: string; description: string; inputSchema: JsonSchema }[] {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/**
 * Which handler a tool call reaches, with what — or the sentence refusing it.
 *
 * An argument the schema does not name is refused rather than dropped.
 * `additionalProperties: false` is what a model is *told*, and nothing on the
 * client enforces it: a misspelt `taskID` dropped on the way to
 * `POST /api/runs` is a run that claims nothing, admitted with a 200.
 */
export function operatorCall(name: string, rawArgs: unknown): OperatorCallReading {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) {
    return {
      ok: false,
      error: `Unknown tool: ${name}. The tools are ${TOOLS.map((t) => t.name).join(", ")}.`,
    };
  }
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return { ok: false, error: `${name} takes its arguments as an object.` };
  }
  const args = { ...((rawArgs ?? {}) as Record<string, unknown>) };
  const known = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    return {
      ok: false,
      error:
        `${name} has no argument ${unknown.map((key) => JSON.stringify(key)).join(", ")}. ` +
        (known.length > 0 ? `It takes ${known.join(", ")}.` : "It takes none."),
    };
  }
  return tool.toCall(args);
}

const ROUTE_PATHS: Record<OperatorRoute, (id: string) => string> = {
  folders: () => "/api/folders",
  agents: () => "/api/agents",
  usage: () => "/api/usage/remaining",
  runs: () => "/api/runs",
  run: (id) => `/api/runs/${id}`,
  "run.resume": (id) => `/api/runs/${id}/resume`,
  "run.diff": (id) => `/api/runs/${id}/diff`,
  tasks: () => "/api/tasks",
  task: (id) => `/api/tasks/${id}`,
  "task.comments": (id) => `/api/tasks/${id}/comments`,
  "task.deps": (id) => `/api/tasks/${id}/deps`,
};

/**
 * The path and query the handler is handed, which is what its audit row records.
 *
 * The id is encoded because it is a model's text: `../settings` spliced in raw
 * would write an audit line naming a route that was never called.
 */
export function operatorCallPath(call: OperatorCall): string {
  const path = ROUTE_PATHS[call.route](encodeURIComponent(call.id ?? ""));
  const search = new URLSearchParams(call.query ?? {}).toString();
  return search ? `${path}?${search}` : path;
}
