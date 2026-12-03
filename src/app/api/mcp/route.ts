import { NextResponse } from "next/server";
// Relative, not "@/…", `health/route.ts`' reason: tsconfig.test.json emits plain
// CommonJS and nothing rewrites the alias at runtime, and `route.test.ts` loads
// this file to pin which tools each capability subject is handed.
import {
  listProposals,
  proposalDeps,
  proposedTemplateEditOf,
  subjectForCapability,
  type CapabilitySubject,
} from "../../../lib/chat";
import {
  RECENT_ROWS_DEFAULT,
  RECENT_ROWS_MAX,
  RECENT_ROWS_MIN,
} from "../../../lib/mcpLimits";
import {
  emitBlockRuns,
  emittedModelWork,
  proposedWorkflowRunOf,
  recordEmittedModels,
} from "../../../lib/workflows";
import { decideRunModel } from "../../../lib/modelDecider";
import { projectInventory } from "../../../lib/projects";
import { listTemplates } from "../../../lib/templates";
import { listAgents, listAmbientAgents } from "../../../lib/agents";
import {
  describeFolder,
  getRun,
  listRuns,
  providerRecordsSpend,
} from "../../../lib/orchestrator";
import { chatGuards, getSettings } from "../../../lib/settings";
import { enabledModels } from "../../../lib/modelCatalogue";
import { folderKey, githubRemotes, scanWorkspace } from "../../../lib/workspace";
import { MCP_SELF_URL, PUBLIC_URL } from "../../../lib/config";
import { fmtUSD } from "../../../lib/format";
import { isJsonObject, readCappedBody } from "../../../lib/http";
import { auditMutation, sourceAddress } from "../../../lib/requestLog";
import { opsLog } from "../../../lib/ops";
import { SHARED_TOOLS } from "../../../lib/mcpTools/shared";
import { CHECKED_COMPLETE_TASK, localReleaseTask, RUN_TOOLS } from "../../../lib/mcpTools/run";
import { CHAT_TOOLS } from "../../../lib/mcpTools/chat";
import { BLOCK_TOOLS } from "../../../lib/mcpTools/block";
import { text, type ToolSpec } from "../../../lib/mcpTools/common";
import {
  askOperator,
  proposalModelDecision,
  proposeRun,
  proposeSchedule,
  proposeWorkflow,
  proposeWorkflowRun,
  saveTemplate,
} from "../../../lib/mcpTools/proposals";
import {
  getRunDetail,
  getRunPatch,
  pastProposalsTool,
  proposedStartOutcome,
  recurringFailuresTool,
  usageReport,
  workflowReport,
} from "../../../lib/mcpTools/reads";
import {
  addTaskDependencyForChat,
  addTaskDependencyForRun,
  commentOnTaskForChat,
  commentOnTaskForRun,
  completeTaskForRun,
  createTaskForRun,
  createTaskTool,
  getMyTask,
  getTaskTool,
  listMyTasks,
  listTasksTool,
  releaseTaskForRun,
  requestStackForRun,
} from "../../../lib/mcpTools/taskboard";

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
 * afterwards opens nothing. Every tool this route serves is scoped to the subject it names.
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
 * of a run ordered behind another one, of a whole workflow, of a schedule for
 * a workflow a person saved, or of a press of Run on one with the text of its
 * inputs filled in. Approving a workflow *saves* a graph rather than starting
 * it, so the press of Run stays the operator's; approving a schedule hands
 * that press to a clock, which is why it can only name a workflow whose limits
 * a person already set; and approving a proposed press is the operator
 * pressing it, which is why it can only name a workflow that declares inputs —
 * one a person saved in the editor, never a graph a chat wrote. A block's most is a list of run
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
 * What this caller may see and call. See the note at the top of the file.
 *
 * A work cycle gets `RUN_TOOLS` and **not** `SHARED_TOOLS`, which is the one
 * asymmetry here: the two orchestrator subjects are deciding what work to start
 * and need to see the install to do it, where a run is already doing one piece
 * of work in one folder. `RUN_TOOLS`' docblock carries what that leaves out.
 */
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

/**
 * The enabled model ids onto the schema of every tool that takes one.
 *
 * Injected at `tools/list` rather than written into the static schemas in
 * `src/lib/mcpTools`, because the list is the operator's and moves without a
 * deploy. It is an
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

/**
 * The most one JSON-RPC message, or batch, may carry.
 *
 * This was `req.json()`, unbounded, in the process that runs every agent; the
 * capability bounds *who* can send one, not how much, and the holder is a model
 * running unattended. What legitimately arrives is a tool call whose largest
 * argument is model-written text — a brief, a prompt, a workflow draft — and
 * nothing in the app caps those, so the number is not derived from them. It is
 * the 4 MiB the OTLP ingest holds for one request from a run's exporter, which
 * is the other door a child of this app posts through, and a size no tool call
 * comes near: a brief is text a model wrote, kilobytes rather than megabytes.
 */
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

async function postHandler(req: Request, subject: CapabilitySubject) {
  const read = await readCappedBody(req, MAX_MCP_BODY_BYTES);
  if (!read.ok) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes` },
      },
      { status: 413 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(read.text);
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
            // A proposed start of a saved workflow: which one, the text this
            // chat wrote for its inputs and the folder it chose, off the row —
            // `workflowId` above is null until an approval settles there, and
            // a model correcting a value needs the ones it sent, so they are
            // whole here where another conversation's are clipped. `instance`
            // is what became of the press of Run an approval made, in
            // `list_past_proposals`' own terms: the chat that proposed a start
            // is the one asked how it went.
            ...(p.kind === "workflow-run" ? { workflowRun: proposedWorkflowRunOf(p) } : {}),
            // A proposed rewrite of a template: which one, and the text before
            // and after, whole for `workflowRun`'s reason — a model correcting
            // the card with supersedes needs what it sent.
            ...(p.kind === "template-edit" ? { templateEdit: proposedTemplateEditOf(p) } : {}),
            ...proposedStartOutcome(p),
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

    case "propose_workflow_run":
      return proposeWorkflowRun(args, chatId!);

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
        { setAside: args.setAside, workComplete: args.workComplete },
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
      if (outcome.accepted === 0 && outcome.workComplete) {
        return text(
          "Recorded that the work is complete. No runs will be created, and " +
            "the loop around this block will end as finished.",
        );
      }
      if (outcome.accepted === 0 && outcome.setAside > 0) {
        return text(
          `Recorded ${outcome.setAside} task(s) set aside and nothing to start. ` +
            "The loop around this block will end as finished, and blocks set to " +
            "start after it will not run.",
        );
      }
      const aside =
        outcome.setAside > 0 ? ` ${outcome.setAside} task(s) were set aside and recorded.` : "";
      return text(
        outcome.accepted === 0
          ? "Recorded that there is nothing to start. No runs will be created, " +
            "and any block set to start after this one will be stopped rather " +
            "than run with nothing to work on."
          : `Accepted ${outcome.accepted} run(s). They are created and queued ` +
            "when this turn ends — there is no approval step. You cannot emit " +
            `again; say anything else you would have started in your reply.${onModels}${aside}`,
      );
    }

    default:
      return text(`Unknown tool: ${name}`, true);
  }
}
