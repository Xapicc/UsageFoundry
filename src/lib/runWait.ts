import crypto from "node:crypto";

import { getRun, TERMINAL_STATUSES, type RunStatus } from "./orchestrator";

/**
 * Waking the operator's own Claude Code session when a run it is waiting on
 * stops working.
 *
 * Claude Code takes a turn by itself when a background shell command it started
 * exits, and it documents no way for an MCP server reached over HTTP to start
 * one. So the wake is a command. `watch_runs` on the operator MCP mints a wait,
 * the session starts the `curl` it answers with in the background, and
 * `GET /api/runs/wait` holds that request open until one of the runs stops
 * working. The exit is the wake.
 *
 * **The wait carries a capability, never `UF_AUTH_TOKEN`.** The command runs in
 * the operator's shell and is written into the session's transcript, and the
 * operator MCP's registration keeps the master token out of both — a
 * `headersHelper`, or a variable Claude Code expands itself. A capability opens
 * the statuses of the runs it was minted for, once, and nothing else. It is
 * spent when the wait connects, so the copy in the transcript opens nothing
 * afterwards, and one never connected is dead after `RUN_WAIT_REDEEM_MS`. It is
 * module state rather than a row because a restart ends every held wait anyway:
 * the `curl` exits non-zero and the session is told to ask again.
 */

/** How long a minted wait may go unconnected. The session is told to start it at once. */
export const RUN_WAIT_REDEEM_MS = 10 * 60_000;

/** Most runs one wait may name. */
export const MAX_WAIT_RUNS = 50;

/** The header the capability travels in, so that it is never part of a URL a log records. */
export const RUN_WAIT_HEADER = "x-uf-run-wait";

interface MintedWait {
  runIds: string[];
  expiresAt: number;
}

// Keyed by the capability's digest, so the map never holds a value that opens a wait.
const g = globalThis as unknown as { __ufRunWaits?: Map<string, MintedWait> };
const minted = (g.__ufRunWaits ??= new Map<string, MintedWait>());

function digest(capability: string): string {
  return crypto.createHash("sha256").update(capability).digest("hex");
}

export function mintRunWait(
  runIds: readonly string[],
  now: number,
): { capability: string; expiresAt: number } {
  // Pruned here rather than on a timer: a wait nobody connected is only ever
  // looked up by its own capability, so the map need only stay bounded.
  for (const [key, wait] of minted) if (wait.expiresAt <= now) minted.delete(key);
  const capability = crypto.randomBytes(32).toString("base64url");
  const expiresAt = now + RUN_WAIT_REDEEM_MS;
  minted.set(digest(capability), { runIds: [...runIds], expiresAt });
  return { capability, expiresAt };
}

/** The runs a capability was minted for, or null. Either way it opens nothing again. */
export function redeemRunWait(capability: string, now: number): string[] | null {
  const key = digest(capability);
  const wait = minted.get(key);
  minted.delete(key);
  return wait !== undefined && wait.expiresAt > now ? wait.runIds : null;
}

/**
 * Whether a run in this status has stopped working until somebody acts.
 *
 * Every terminal status, and the one park only a person ends, which is the park
 * `notify.ts` sends a webhook for. `paused` is deliberately not one: a full
 * window parks a run and the sweeper picks it back up by itself, so a session
 * woken for it would find nothing to do but wait again.
 */
export function endsTheWait(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status) || status === "waiting-for-stack";
}

export interface RunWaitReading {
  /** A run no longer on the books reads `not-found`, and ends the wait like any ending. */
  finished: { runId: string; status: RunStatus | "not-found" }[];
  stillWorking: { runId: string; status: RunStatus }[];
}

/**
 * Ids and statuses only. Like the webhook body, this never carries a title, a
 * prompt or a folder: a title is model-writable text, and a capability is a
 * weaker credential than the token that reads those through `get_run`.
 */
export function readRunWait(runIds: readonly string[]): RunWaitReading {
  const reading: RunWaitReading = { finished: [], stillWorking: [] };
  for (const runId of runIds) {
    const status = getRun(runId)?.status;
    if (status === undefined) reading.finished.push({ runId, status: "not-found" });
    else if (endsTheWait(status)) reading.finished.push({ runId, status });
    else reading.stillWorking.push({ runId, status });
  }
  return reading;
}

/** `value` as one POSIX shell word. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function runWaitCommand(url: string, capability: string): string {
  return `curl -sS --fail-with-body -H ${shellWord(`${RUN_WAIT_HEADER}: ${capability}`)} ${shellWord(url)}`;
}
