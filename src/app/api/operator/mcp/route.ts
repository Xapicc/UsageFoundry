import { NextResponse } from "next/server";
import {
  operatorCall,
  operatorCallPath,
  operatorToolList,
  type OperatorCall,
  type OperatorMethod,
  type OperatorRoute,
} from "../../../../lib/operatorMcp";
import { isJsonObject } from "../../../../lib/http";
import { GET as listFolders } from "../../folders/route";
import { GET as listAgents } from "../../agents/route";
import { GET as usageRemaining } from "../../usage/remaining/route";
import { GET as listRuns, POST as startRun } from "../../runs/route";
import { POST as watchRuns } from "../../runs/watch/route";
import { GET as getRun, DELETE as stopRun } from "../../runs/[id]/route";
import { POST as resumeRun } from "../../runs/[id]/resume/route";
import { GET as runDiff } from "../../runs/[id]/diff/route";
import { GET as previewLand, POST as landAction } from "../../runs/[id]/land/route";
import { POST as deliverRun } from "../../runs/[id]/deliver/route";
import { POST as reopenRun } from "../../runs/[id]/reopen/route";
import { GET as listReviews, POST as startReview } from "../../runs/[id]/review/route";
import { POST as sendBack } from "../../runs/[id]/review/send-back/route";
import { POST as setAside, DELETE as clearSetAside } from "../../runs/[id]/set-aside/route";
import { GET as listBranches } from "../../branches/route";
import {
  GET as mergeQueue,
  POST as queueLandings,
  DELETE as cancelBatch,
} from "../../branches/queue/route";
import { GET as listTasks, POST as createTask } from "../../tasks/route";
import { GET as getTask, PATCH as updateTask, DELETE as deleteTask } from "../../tasks/[id]/route";
import { GET as listComments, POST as addComment } from "../../tasks/[id]/comments/route";
import {
  GET as getDeps,
  POST as addDep,
  DELETE as removeDep,
} from "../../tasks/[id]/deps/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * MCP for the operator's own Claude Code sessions: start runs, land, deliver
 * and review their branches, and work the taskboard from a terminal outside
 * this app.
 *
 * **Behind the ordinary gate, and that is the difference from `/api/mcp`.**
 * `middleware.ts` exempts `/api/mcp` because its credential is a per-turn or
 * per-run capability only this process can check; this path is not exempted,
 * so a request reaches it only holding `UF_AUTH_TOKEN` as a bearer or a session
 * cookie from the app's own pages. What it then grants is what those already
 * grant: each tool is answered by the REST handler the board and the new-run
 * form call, imported below, so no rule is restated here and every mutation
 * writes the `request_log` row that handler writes, under its own path.
 *
 * In this process rather than a stdio server beside it for the reason the note
 * on `/api/mcp` gives: `createRun`'s folder claim is atomic only inside one
 * event loop, and a second process writing the same SQLite file would permit
 * two agents in one directory.
 *
 * Never hand this endpoint to a child this app spawns. A work cycle carries a
 * capability scoped to its own run on `/api/mcp`; the master token here would
 * let it start, stop and close anything.
 */

const PROTOCOL_VERSION = "2025-06-18";
/** `/api/mcp`'s list and its reasoning: the core every one of these shares. */
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", PROTOCOL_VERSION];

/**
 * The most of one handler's answer a tool result carries.
 *
 * A diff can run to megabytes, and this is text the calling session pays for
 * by the token. Clipped with a sentence saying so, because a diff that simply
 * ends reads as a change that ends there.
 */
const MAX_REPLY_CHARS = 100_000;

type Ctx = { params: Promise<{ id: string }> };
type Handler = (req: Request, ctx: Ctx) => Promise<Response>;

const HANDLERS: Record<OperatorRoute, Partial<Record<OperatorMethod, Handler>>> = {
  folders: { GET: listFolders },
  agents: { GET: listAgents },
  usage: { GET: usageRemaining },
  runs: { GET: listRuns, POST: startRun },
  "runs.watch": { POST: watchRuns },
  run: { GET: getRun, DELETE: stopRun },
  "run.resume": { POST: resumeRun },
  "run.diff": { GET: runDiff },
  "run.land": { GET: previewLand, POST: landAction },
  "run.deliver": { POST: deliverRun },
  "run.reopen": { POST: reopenRun },
  "run.review": { GET: listReviews, POST: startReview },
  "run.sendBack": { POST: sendBack },
  "run.setAside": { POST: setAside, DELETE: clearSetAside },
  branches: { GET: listBranches },
  queue: { GET: mergeQueue, POST: queueLandings, DELETE: cancelBatch },
  tasks: { GET: listTasks, POST: createTask },
  task: { GET: getTask, PATCH: updateTask, DELETE: deleteTask },
  "task.comments": { GET: listComments, POST: addComment },
  "task.deps": { GET: getDeps, POST: addDep, DELETE: removeDep },
};

/**
 * The headers the inner request keeps: the credential and the source address,
 * so its audit row names the same actor and address the outer request had, and
 * `host`, because `watch_runs` answers with a command the caller runs itself
 * and the address the caller dialled is the only one that command can use.
 * `accept-encoding` is deliberately not one of them — this reply is read here,
 * as text, so nothing may ask for it to come back encoded.
 */
const FORWARDED_HEADERS = ["authorization", "cookie", "x-forwarded-for", "x-real-ip", "host"];

type JsonRpcRequest = {
  id?: string | number | null;
  method?: unknown;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
};

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 },
    );
  }
  if (Array.isArray(body) ? body.length === 0 : !isJsonObject(body)) {
    return NextResponse.json(invalidRequest(), { status: 400 });
  }

  const batch: unknown[] = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const msg of batch) {
    // Cast from any JSON object: `handle` reads every field through `??`,
    // `?.` or `String()`, so only a non-object could throw there.
    const reply = isJsonObject(msg) ? await handle(msg as JsonRpcRequest, req) : invalidRequest();
    if (reply) replies.push(reply);
  }
  if (replies.length === 0) return new Response(null, { status: 202 });
  return NextResponse.json(Array.isArray(body) ? replies : replies[0]);
}

/** No server stream and no session to end; `/api/mcp` answers both verbs the same way. */
export async function GET() {
  return NextResponse.json(
    { jsonrpc: "2.0", id: null, error: { code: -32601, message: "No server stream" } },
    { status: 405 },
  );
}

export async function DELETE() {
  return new Response(null, { status: 405 });
}

function invalidRequest() {
  return {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request: a message has to be a JSON object." },
  };
}

async function handle(msg: JsonRpcRequest, outer: Request): Promise<object | null> {
  if (msg.id === undefined || msg.id === null) return null;
  const id = msg.id;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const method = String(msg.method ?? "");

  switch (method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "usagefoundry-operator", version: "0.1.0" },
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: operatorToolList() });
    case "tools/call": {
      const reading = operatorCall(String(msg.params?.name ?? ""), msg.params?.arguments);
      if (!reading.ok) return ok(text(reading.error, true));
      try {
        return ok(await dispatch(reading.call, outer));
      } catch (err) {
        // Tool output rather than a protocol error, so the session can read it.
        return ok(text(`Error: ${err instanceof Error ? err.message : String(err)}`, true));
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
  }
}

function text(body: string, isError = false) {
  return { content: [{ type: "text", text: body }], isError };
}

async function dispatch(call: OperatorCall, outer: Request) {
  const handler = HANDLERS[call.route][call.method];
  if (!handler) {
    // A mapping in `operatorMcp.ts` naming a verb no import above serves: a
    // defect in this file, so it is said as one rather than answered as a 404.
    throw new Error(`No handler for ${call.method} ${call.route}.`);
  }

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = outer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let body: string | undefined;
  if (call.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(call.body);
  }

  const inner = new Request(new URL(operatorCallPath(call), outer.url), {
    method: call.method,
    headers,
    body,
  });
  const response = await handler(inner, { params: Promise.resolve({ id: call.id ?? "" }) });
  const raw = await response.text();

  if (!response.ok) {
    let message = raw;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isJsonObject(parsed) && typeof parsed.error === "string") message = parsed.error;
    } catch {
      // Not JSON: the body as it came is the most informative thing to say.
    }
    return text(`Refused (${response.status}): ${message}`, true);
  }

  if (raw.length <= MAX_REPLY_CHARS) return text(raw);
  return text(
    raw.slice(0, MAX_REPLY_CHARS) +
      `\n\n[Clipped: this reply is ${raw.length.toLocaleString("en")} characters and the first ` +
      `${MAX_REPLY_CHARS.toLocaleString("en")} are shown. The run page shows the rest.]`,
  );
}
