/**
 * The run's event vocabulary and its one write path.
 *
 * Lifted out of `orchestrator.ts`: the `RunStatus` and `RunEvent` types,
 * the event bus, `emit` (persist-then-publish), the log line, the ops
 * projection `logLifecycle` performs on the life events, and
 * `noteUnknownStreamEvent`, the one sink a stream parser with no branch for a
 * type reports through. It touches the database and the bus and nothing else,
 * which is what makes it a seam in that file.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import { EventEmitter } from "node:events";

import { db } from "./db";
import { MAX_LOG_CHARS } from "./logLine";
import { notifyLifecycle } from "./notify";
import { opsLog, recordOpsEvent } from "./ops";
import type { IterationResult } from "./cycleInvocation";

export type RunStatus =
  /**
   * Waiting for the runs it was told to start after, and holding nothing while
   * it waits: no folder, no checkout slot, no concurrency slot, and absent from
   * `activeRuns()`. It becomes `queued` — and only then takes a claim on
   * anything — when `releaseDependents` decides its dependencies have settled.
   */
  | "waiting"
  | "queued"
  | "running"
  /** Stepped aside for a full 5-hour window; the sweeper will re-queue it. */
  | "paused"
  /**
   * Asked for a stack with `request_stack` and is parked until the operator
   * installs it or declines it.
   *
   * A park on `paused`'s model, and a park on a different clock: nothing here
   * clears on its own. Stacks are applied only at boot, from a read-only bind of
   * the host's `./stacks`, so the wait ends when a person writes a `stack.json`
   * and restarts the container — or presses Decline — and `releaseStackWaits`
   * re-queues the run through `promoteQueued` with a notice saying which. Like
   * a parked run it keeps its checkout and yields its folder, its waiting time
   * is closed into `paused_ms` rather than counted as worked, and the cycle that
   * asked is refunded within `MAX_STACK_WAITS_PER_RUN`. Unlike one it survives a
   * restart whatever its age, because the restart is what it is waiting for,
   * and it notifies, because only a person can end it.
   */
  | "waiting-for-stack"
  | "completed"
  /**
   * The agent judged it could not finish the task and said so.
   *
   * A fourth ending, and the only one in the ladder that is a statement about
   * the *task* rather than about the machine. `completed` is written both for a
   * run that replied DONE and for one that used up its cycle cap, and
   * `maxIterations` defaults to 1 — so before this existed a run that met a wall
   * it could not pass was filed green beside runs that did the job. Not
   * `failed`, which is where something went wrong; not `stopped`, which is a
   * person or a rule they configured deciding; not `blocked`, which is refused
   * before its first work cycle. This one worked, spent money, and reached a
   * judgement worth a person's attention.
   */
  | "needs-review"
  | "stopped"
  | "failed"
  | "blocked"
  /**
   * Set to start only if a run failed, and that run did not — or behind a run
   * that was itself not needed. Never started, spent nothing, and is not
   * `blocked`: nothing went wrong, and an instance with one reads finished.
   */
  | "not-needed";

export interface RunEvent {
  runId: string;
  ts: number;
  kind:
    | "status"
    | "log"
    /** The main thread's own words. A delegated turn is `subagent`. */
    | "assistant"
    /** A turn forwarded by `--forward-subagent-text`. See `handleStreamLine`. */
    | "subagent"
    | "tool"
    /** A tool call that came back an error. See `toolResultFailures`. */
    | "tool_error"
    /**
     * A tool call that failed for a sandbox reason. See `sandboxRefusal`, and
     * `RunEventDTO` for why it is beside the `tool_error` rather than on it.
     */
    | "sandbox"
    | "iteration"
    | "budget"
    | "result"
    | "handoff"
    | "land"
    // The other exit. `land` is work entering the operator's own
    // checkout; `deliver` is it leaving the machine for a remote.
    | "deliver"
    | "review"
    | "error";
  payload: Record<string, unknown>;
}

/**
 * An event as it exists once written: the same thing plus the row id.
 *
 * Read history and the live tail are the same type on purpose. The SSE route
 * puts this id on the frame's `id:` line, and a browser's `Last-Event-ID` only
 * advances on frames that carry one — so a live event published without an id
 * leaves the client pinned to the last *replayed* event, and the next reconnect
 * re-sends every live event it already showed.
 */
export type PersistedRunEvent = RunEvent & { id: number };

const bus = ((globalThis as unknown as { __ufBus?: EventEmitter }).__ufBus ??=
  new EventEmitter());
bus.setMaxListeners(0);

/* ------------------------------------------------------------------ */
/* Persistence helpers                                                 */
/* ------------------------------------------------------------------ */

function emit(e: RunEvent) {
  // Persist first, then publish — that ordering is what makes a reconnect and
  // a late page load lossless. It is also where the id comes from: the row is
  // what orders the log, so the subscriber is handed the id the insert just
  // assigned rather than a number invented before the write.
  const written = db()
    .prepare(
      "INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, ?, ?)",
    )
    .run(e.runId, e.ts, e.kind, JSON.stringify(e.payload));
  const published: PersistedRunEvent = { ...e, id: Number(written.lastInsertRowid) };
  bus.emit(e.runId, published);
  bus.emit("*", published);
  logLifecycle(published);
  // Third sink, same event, same position: after the publish and never before
  // it. It reads what `logLifecycle` reads on purpose — that projection is an
  // already-reviewed decision about what may leave this container — and it
  // starts no request at all unless `UF_WEBHOOK_URL` is set. **It must never
  // become an `await`.** This function is synchronous from the INSERT to here,
  // and a run ending waiting on a receiver's socket is the one way an outbound
  // notification can break the loop it reports on.
  notifyLifecycle(published);
}

/**
 * The statuses whose stdout line routes at `warn`, and its own constant.
 *
 * Deliberately **not** `TERMINAL_STATUSES`: that list carries `completed`,
 * which is the success nobody should be woken for, and it has five readers
 * deciding whether a dependency chain may start — a level is not one of them,
 * and joining the two is how the next person starts paging on success.
 *
 * `stopped` is deliberately absent. An operator's own cancel arrives as
 * `stopped`, and a run a guard took down already has its own `warn` line in
 * `run.guard_tripped` naming the code and the reason, so levelling this one up
 * would page a person for a press they had just made. Typed `RunStatus` at the
 * literal so a renamed member is a compile error here rather than a condition
 * that quietly stops being routed.
 */
const WARN_STATUSES: ReadonlySet<string> = new Set<RunStatus>([
  "needs-review",
  "blocked",
  "failed",
]);

/**
 * A second sink, after the publish and never before it.
 *
 * Persist-then-publish is what makes an SSE reconnect lossless, so this is an
 * addition at the end rather than a reordering. What it adds is a machine-
 * readable line for the handful of events that describe a run's *life* — it
 * started a cycle, a guard refused it, it finished, it broke — because at
 * twenty-five unattended runs the run page is not where anyone finds that out.
 *
 * It **projects** rather than serialising the payload, and that is the whole of
 * why it is a function and not `JSON.stringify(e)`: `iteration` carries the
 * entire prompt, the creation `status` carries the folder, and `assistant`
 * carries the model's own output. Container stdout is a different audience with
 * a different lifetime from `run_events`, and every one of those would be on it.
 *
 * The kinds left out are the noisy ones — `log`, `assistant`, `subagent`,
 * `tool` — which at this scale would be a stream nobody can read, defeating the
 * point. `run_events` still has all of them.
 *
 * Exported for `orchestrator.test.ts` and for nothing else, `tickSchedules`'
 * reason: what a line carries and what level it arrives at are two decisions
 * no pure function beside this one can be asked about, and both are silent.
 */
export function logLifecycle(e: PersistedRunEvent): void {
  const p = e.payload;
  const num = (k: string): number | null =>
    typeof p[k] === "number" ? (p[k] as number) : null;
  const str = (k: string): string | null =>
    typeof p[k] === "string" ? (p[k] as string).slice(0, 300) : null;
  // Same shape as the two above, and `null` means there what it means there:
  // the field is absent, which is not `false`. The `error` case below needs
  // all three — a refusal being retried, one that is not, and an event that is
  // not about a refusal at all and carries neither field.
  const bool = (k: string): boolean | null =>
    typeof p[k] === "boolean" ? (p[k] as boolean) : null;

  switch (e.kind) {
    case "status": {
      // Level is a *routing* decision — the field a shipper filters on to
      // decide whether a person is woken — and one `info` line for all nine
      // statuses makes an ending that asks for somebody indistinguishable
      // from an ordinary completion. Field set and event name unchanged.
      const status = str("status");
      const level = status !== null && WARN_STATUSES.has(status) ? "warn" : "info";
      opsLog(level, "run.status", { run_id: e.runId, status });
      return;
    }
    case "iteration":
      opsLog("info", "run.cycle_started", { run_id: e.runId, cycle: num("n") });
      return;
    case "budget":
      if (p.allowed === true) return; // an allowed guard is the ordinary case
      // A refusal nothing ended the run on. `warn` and `run.guard_tripped` are
      // what a shipper routes to a person and what an alert counts, and this
      // one stopped nothing: the run's next cycle started. On a stock install
      // whose provider percentage is unavailable it fires every cycle, so left
      // as a tripped guard it is a stopped fleet reported for as long as the
      // outage lasts, against a fleet that is working. Its own name rather than
      // a level change, so the two are separable by an alert rule; and no
      // `disposition`, because there was no disposition anything acted on.
      // `!== false` rather than `=== true` for `notifiableEvent`'s reason: two
      // of the three stop emits omit the field entirely.
      if (p.enforceable === false) {
        opsLog("info", "run.guard_unreadable", {
          run_id: e.runId,
          code: str("code"),
          reason: str("reason"),
        });
        return;
      }
      opsLog("warn", "run.guard_tripped", {
        run_id: e.runId,
        code: str("code"),
        disposition: str("disposition"),
        reason: str("reason"),
      });
      return;
    case "result":
      opsLog("info", "run.cycle_finished", {
        run_id: e.runId,
        subtype: str("subtype"),
        cost_usd: num("costUSD"),
        duration_ms: num("durationMs"),
      });
      return;
    case "error":
      // The 429 ladder is the most expensive wait in the app — roughly 17-26
      // minutes holding the folder, the worktree slot and one of
      // `maxConcurrentRuns` — and it changes no status, so the run reads
      // `running` everywhere state is read and every rung arrives here at the
      // same level as a run that has actually died. These two are what tell
      // the two apart. Two *named* booleans and not a spread of the payload,
      // for the docblock's reason: `apiError`, `exitCode` and `waiting` sit
      // beside them and a spread is how the next field added to an emit site
      // reaches stdout without anybody deciding it should.
      opsLog("error", "run.error", {
        run_id: e.runId,
        message: str("message"),
        retrying: bool("retrying"),
        usage_limit: bool("usageLimit"),
      });
      return;
    case "sandbox":
      // The one tool failure that reaches stdout, and it is here for the
      // reason a tripped guard is: a policy that refuses the work fails inside
      // tool calls, and at twenty-five unattended runs the run page is not
      // where anyone finds that out. Ordinary `tool_error` rows stay off, which
      // is what keeps this line worth reading.
      opsLog("warn", "run.sandbox_refusal", {
        run_id: e.runId,
        sandbox: str("kind"),
        tool: str("name"),
        matched: str("matched"),
        reason: str("reason"),
      });
      return;
    default:
      return;
  }
}

function log(runId: string, message: string, extra: Record<string, unknown> = {}) {
  // Bounded before it is stored, never after: this is where an agent's whole
  // build output arrives, one stderr chunk per row. `truncatedFrom` rides
  // alongside so the line can say it was cut — a shortened message that reads
  // as a short one is the failure the read-side `dropped` count already avoids.
  const cut = message.length > MAX_LOG_CHARS;
  emit({
    runId,
    ts: Date.now(),
    kind: "log",
    payload: {
      message: cut ? `${message.slice(0, MAX_LOG_CHARS)}…` : message,
      ...(cut ? { truncatedFrom: message.length } : {}),
      ...extra,
    },
  });
}

/**
 * Write to a run's log from outside the loop.
 *
 * Landing a branch and reviewing a diff are operator actions that happen after
 * a run is over, and both belong in that run's history rather than only in the
 * response to the request that triggered them. Persist-then-publish is what
 * makes the stream lossless for a page that reconnects, so it stays the one
 * write path.
 */
export function emitRunEvent(e: RunEvent): void {
  emit(e);
}

/**
 * Distinct `${cli}:${type}` pairs this *process* has already filed an ops event
 * for.
 *
 * A second guard beside `acc.unknownEventTypes`, because the two answer
 * different questions and need different lifetimes. The per-cycle set keeps the
 * run's own log to one line per type, which is what the operator reading *that
 * run* needs. This one keeps `ops_events` to one row per type per boot, which is
 * what the operator who has only noticed that runs look thinner than they used
 * to needs: a dated first sighting they can find without opening every run.
 *
 * Per boot rather than forever, so a restart re-files it — the table is capped
 * at 500 rows and a sighting evicted months later must not read as "this stopped
 * happening". Per cycle would be catastrophic here: `ops_events` is written a
 * handful of times per boot by design, so a renamed high-frequency type would
 * evict every restart and reconciliation record on the box within minutes.
 *
 * `globalThis`-pinned for the reason every long-lived singleton here is, under
 * its own key: module state resets on every request under `next dev`, and a
 * dedupe that forgets is the flood it exists to prevent.
 */
const unknownEventTypesReported = ((globalThis as unknown as {
  __ufUnknownStreamEvents?: Set<string>;
}).__ufUnknownStreamEvents ??= new Set<string>());

/**
 * Say, once, that a CLI sent an event type this build has no branch for.
 *
 * Shared by both parsers rather than written twice, because the whole of what
 * this fixes is that it *was* written once: the Codex parser announced its
 * unknowns and the Claude parser — the one on every run whose `provider` is
 * null, which is every run not created through `POST /api/runs` — dropped them
 * silently. Two copies is how that asymmetry came back a second time.
 *
 * **Never fatal.** An unrecognised type is a provider moving under a pin, and a
 * parser that threw on one would turn a cosmetic rename into every run on the
 * box failing. It is reported and then ignored, exactly as before.
 *
 * Two sinks with two lifetimes, per `unknownEventTypesReported`: the run's log,
 * where the reader of the odd run finds it, and one `ops_events` row per boot,
 * which outlives the run and its 30-day event retention.
 */
function noteUnknownStreamEvent(
  runId: string,
  cli: string,
  type: string,
  ev: Record<string, unknown>,
  acc: IterationResult,
): void {
  if (acc.unknownEventTypes.has(type)) return;
  acc.unknownEventTypes.add(type);

  log(
    runId,
    `This work cycle's CLI sent an event this app does not recognise: ` +
      `"${type}". ${cli}'s event vocabulary has moved, and whatever that ` +
      `event carried — a session id, a cost, a stop reason — is not being ` +
      `read. Reported once per event type per cycle.`,
    { stream: "stdout", raw: ev },
  );

  // The type and the CLI and nothing else. `ops.ts` forbids handing this a
  // payload object, and an unrecognised event's body is the one place a prompt
  // or a folder path could be hiding — it is unparsed by definition.
  const seen = `${cli}:${type}`;
  if (unknownEventTypesReported.has(seen)) return;
  unknownEventTypesReported.add(seen);
  recordOpsEvent("warn", "stream.unknown_event", { cli, type, runId });
}

/**
 * One line of a CLI's stdout as the event object it should be, or null once the
 * line has been logged as the bytes it is.
 *
 * Shared by the three parsers for `noteUnknownStreamEvent`'s reason: a guard
 * written three times is a guard one of them loses. The object test is what
 * it adds. `JSON.parse` answers `null`, a number, a string or an array for a
 * line that is valid JSON and not an event, and each parser reads `ev.type`
 * next, which throws on `null` inside the stdout handler. The rest are not
 * events either, so they go the way a line that is not JSON goes, rather than
 * being filed as an event type with no name.
 */
function parseStreamEvent(runId: string, line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    // A JSON object's keys are strings, so this is what `parsed` is.
    return parsed as Record<string, unknown>;
  }
  log(runId, line, { stream: "stdout" });
  return null;
}

export { bus, emit, log, noteUnknownStreamEvent, parseStreamEvent };
