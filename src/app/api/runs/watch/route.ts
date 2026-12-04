import { NextResponse } from "next/server";
// Relative, not "@/…": the wait route's test loads this file, and the test
// build emits plain CommonJS that nothing rewrites the alias in.
import { PUBLIC_URL } from "../../../../lib/config";
import { readJsonObject } from "../../../../lib/http";
import { getRun } from "../../../../lib/orchestrator";
import { auditMutation } from "../../../../lib/requestLog";
import {
  MAX_WAIT_RUNS,
  mintRunWait,
  readRunWait,
  runWaitCommand,
} from "../../../../lib/runWait";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HOW_TO =
  "Start command now as a background shell command (Bash with run_in_background), once, before startBy. " +
  "It prints one JSON line and exits as soon as any of these runs stops working: completed, needs-review, " +
  "stopped, failed, blocked, not-needed, or waiting-for-stack (parked until a person installs or declines a stack). " +
  "Its exit is what brings this session back. A non-zero exit means the wait was lost, usually to an app restart: " +
  "call watch_runs again. To keep waiting on the runs still working after it returns, call watch_runs again with those.";

/**
 * Where the caller reached this app, for a command the caller will run itself.
 *
 * `req.url` carries the server's own bind address in production (`0.0.0.0` in
 * the container), which a shell on the host cannot dial. `Host` is what the
 * caller dialled, and the operator MCP forwards it for this reason.
 */
function appOrigin(req: Request): string {
  if (PUBLIC_URL) return PUBLIC_URL.replace(/\/+$/, "");
  const host = req.headers.get("host");
  return host ? `http://${host}` : new URL(req.url).origin;
}

/**
 * Mint a wait on runs for an operator session to be woken by, which is
 * `watch_runs`. Behind the ordinary gate, so only a caller holding the token or
 * a session can mint one. `GET /api/runs/wait` takes what it answers with
 * instead of either. See `runWait.ts`.
 */
async function postHandler(req: Request) {
  const read = await readJsonObject(req);
  if (!read.ok) return read.response;

  const runIds = read.body.runIds;
  if (
    !Array.isArray(runIds) ||
    runIds.length === 0 ||
    runIds.some((id) => typeof id !== "string" || id.trim() === "")
  ) {
    return NextResponse.json(
      { error: "runIds has to be a non-empty list of run ids." },
      { status: 400 },
    );
  }
  const ids = [...new Set((runIds as string[]).map((id) => id.trim()))];
  if (ids.length > MAX_WAIT_RUNS) {
    return NextResponse.json(
      { error: `One wait takes at most ${MAX_WAIT_RUNS} runs; this one named ${ids.length}.` },
      { status: 400 },
    );
  }
  const missing = ids.filter((id) => getRun(id) === null);
  if (missing.length > 0) {
    return NextResponse.json(
      { error: `No run has the id ${missing.join(", ")}. A prefix is not resolved.` },
      { status: 404 },
    );
  }

  const { capability, expiresAt } = mintRunWait(ids, Date.now());
  return NextResponse.json({
    command: runWaitCommand(`${appOrigin(req)}/api/runs/wait`, capability),
    startBy: new Date(expiresAt).toISOString(),
    ...readRunWait(ids),
    howTo: HOW_TO,
  });
}

/** Wrapped so the request that minted a wait is on the audit log; the capability is in the body, never the path. */
export const POST = auditMutation(postHandler);
