/**
 * One line of Claude Code's `stream-json` output, folded into the cycle's
 * totals, and what a running cycle is still inside.
 *
 * Lifted out of `orchestrator.ts`: `handleStreamLine` and the helpers only
 * it uses — the hook readers, the refusal and failure records off a `result`,
 * the cost fold of a `result` — plus the in-memory state of what a cycle has
 * not come back from, `liveTools`, and the background sub-agent roster,
 * `liveSubagents`, both `globalThis`-pinned and published on bus topics of
 * their own rather than written to `run_events`.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import { turnCostOf } from "./chat";
import { clipCliSentence, type IterationResult } from "./cycleInvocation";
import { cutTo, MAX_HOOK_FIELD_CHARS, clipHookEvent, clipToolInput, toolArgs } from "./logLine";
import { isJsonObject } from "./http";
import { sandboxRefusal } from "./sandbox";
import {
  NO_SUBAGENTS,
  backgroundSubagents,
  foldSubagentEvent,
  subagentSummary,
  type SubagentFold,
} from "./liveSubagents";
import type { LiveSubagentsDTO, RunToolActivityDTO } from "./apiTypes";
import { bus, emit, log, noteUnknownStreamEvent } from "./runEvents";

/**
 * What a hook printed on stdout, trimmed, and that parsed when it is a JSON
 * object — the part of a `hook_response` the CLI itself reads.
 *
 * `output` only where a reply carries no `stdout` at all, which the pinned
 * CLI's schema never sends; it is what this read before `stdout` was found to
 * be the part the CLI parses.
 */
function hookStdout(ev: { stdout?: unknown; output?: unknown }): {
  output: string;
  reply: unknown;
} {
  const printed = typeof ev.stdout === "string" ? ev.stdout : ev.output;
  const output = typeof printed === "string" ? printed.trim() : "";
  let reply: unknown = null;
  if (output.startsWith("{")) {
    try {
      reply = JSON.parse(output);
    } catch {
      // Not JSON after all, so it is plain text and the event decides.
    }
  }
  return { output, reply };
}

/**
 * What a hook put into the agent's context, off the `hook_response` the CLI
 * reports it with — or null when it put nothing there.
 *
 * Measured against the pinned CLI rather than read off its docs
 * (`docs/verification/run-lifecycle-hooks-and-endings.md`). Only `stdout`, and
 * only from a hook whose `outcome` is `success`: `output` is stderr and stdout
 * together, in arrival order, and a hook's stderr reached the model only
 * through a refusal (`hookRefusal` reads that), never as context. Which part of
 * that stdout reaches it depends
 * on the event: a JSON object's `hookSpecificOutput.additionalContext` reached
 * it from `PreToolUse` and `PostToolUse` alike, and plain text reached it from
 * `SessionStart` and `UserPromptSubmit` and did **not** from `PostToolUse`. So a
 * JSON reply is read for that one field whatever the event, and plain text
 * counts only for the two events that inject it.
 *
 * Pure and tested because every way of being wrong is silent: a reader of
 * `output` logs a hook's warnings as context, and breaks a JSON reply that has
 * any stderr beside it into text that injects nothing; a reader of plain text
 * alone prints a JSON envelope and misses that it injected anything.
 */
export function hookInjection(ev: {
  hook_event?: unknown;
  stdout?: unknown;
  output?: unknown;
  outcome?: unknown;
}): string | null {
  if (ev.outcome !== undefined && ev.outcome !== "success") return null;
  const { output, reply } = hookStdout(ev);
  if (!output) return null;
  if (isJsonObject(reply)) {
    const specific = reply.hookSpecificOutput;
    const context =
      isJsonObject(specific) && typeof specific.additionalContext === "string"
        ? specific.additionalContext.trim()
        : "";
    return context || null;
  }
  return ev.hook_event === "SessionStart" || ev.hook_event === "UserPromptSubmit"
    ? output
    : null;
}

/** How each event that feeds a refusal back to the model is told in the log. */
const HOOK_REFUSALS = {
  PreToolUse: "refused the tool call",
  PostToolUse: "objected to the tool call after it ran",
  Stop: "refused to let the agent stop",
} as const;

/**
 * A hook that refused something, said in words — or null when it did not, or
 * when the refusal did not reach the model.
 *
 * `hookInjection` reads what a hook added; this reads what it took away, and
 * the two never overlap: a deny is a JSON reply with no `additionalContext`,
 * and an exit-2 hook has `outcome: "error"`. It exists for `readGuard`, whose
 * `PreToolUse` deny was otherwise on the run only as a `system:` row that
 * `describeEvent` drops, so the guard firing was invisible.
 *
 * Measured against the pinned CLI, not read off its docs
 * (`docs/verification/run-lifecycle-hooks-and-endings.md`). Three events carry
 * a refusal to the model, each in two spellings: `PreToolUse`, `PostToolUse`
 * and `Stop`, by `{"decision":"block","reason":…}` on stdout with exit 0 — and
 * on `PreToolUse` by `hookSpecificOutput.permissionDecision: "deny"` with its
 * `permissionDecisionReason` — or by exiting 2, whose whole stderr is the
 * reason. Exit 2 is `outcome: "error"` and exit 1 is too, but an exit 1 never
 * reached the model, so `exit_code` is read rather than the outcome alone.
 * `UserPromptSubmit` and `SessionStart` are left out on purpose: a blocked
 * prompt makes no request at all and ends the cycle with the reason as its
 * `result`, and a `SessionStart` exit 2 never reached the model.
 *
 * Stdout is read only from a hook that succeeded, as `hookInjection` does.
 *
 * Pure and tested because every wrong answer is silent: a reader of `outcome`
 * logs an exit 1 as the agent having been told something, and a reader of
 * `permissionDecisionReason` alone misses the `PostToolUse` and `Stop` block.
 */
export function hookRefusal(ev: {
  hook_event?: unknown;
  hook_name?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  output?: unknown;
  outcome?: unknown;
  exit_code?: unknown;
}): string | null {
  const event = ev.hook_event;
  if (event !== "PreToolUse" && event !== "PostToolUse" && event !== "Stop") {
    return null;
  }
  const refused = HOOK_REFUSALS[event];
  const name = String(ev.hook_name ?? event);

  if (ev.outcome === "error") {
    if (ev.exit_code !== 2) return null;
    const printed = typeof ev.stderr === "string" ? ev.stderr : ev.output;
    const reason = typeof printed === "string" ? printed.trim() : "";
    return reason
      ? `${name} hook exited 2 and ${refused}. The agent was told:\n${cutTo(reason, MAX_HOOK_FIELD_CHARS)}`
      : `${name} hook exited 2 and ${refused}, printing nothing.`;
  }
  if (ev.outcome !== undefined && ev.outcome !== "success") return null;

  const { reply } = hookStdout(ev);
  if (!isJsonObject(reply)) return null;
  const specific = reply.hookSpecificOutput;
  let reason: unknown;
  if (
    event === "PreToolUse" &&
    isJsonObject(specific) &&
    specific.permissionDecision === "deny"
  ) {
    reason = specific.permissionDecisionReason;
  } else if (reply.decision === "block") {
    reason = reply.reason;
  } else {
    return null;
  }
  const said = typeof reason === "string" ? reason.trim() : "";
  return said
    ? `${name} hook ${refused}. The agent was told:\n${cutTo(said, MAX_HOOK_FIELD_CHARS)}`
    : `${name} hook ${refused}, giving no reason.`;
}

/** How much of a refused command is kept. Long enough to name it, not to log it. */
const DENIAL_COMMAND_CHARS = 60;

/**
 * Refused tool calls off a `result` event, as `Tool (what) ×N`, commonest
 * first.
 *
 * The command is part of the label because `tool_name` alone is `Bash` —
 * confirmed on the wire — and "Bash ×7" is the difference between a line an
 * operator acts on and one they scroll past. Grouped, because a refusal
 * repeats: the agent retries and rephrases, and seven near-identical entries
 * are one fact.
 *
 * Pure and tested, because it reads a shape captured from one CLI build and
 * every field of it is optional here: a build that stops sending it, or renames
 * it, must yield an empty list rather than break the cycle that carried it.
 */
export function permissionDenials(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];

  const counts = new Map<string, number>();
  for (const entry of raw) {
    const e = entry as { tool_name?: unknown; tool_input?: unknown } | null;
    const name = String(e?.tool_name ?? "").trim();
    if (!name) continue;

    const command = String(
      (e?.tool_input as { command?: unknown } | null)?.command ?? "",
    )
      .replace(/\s+/g, " ")
      .trim();
    const label = command
      ? `${name} (${command.slice(0, DENIAL_COMMAND_CHARS)}${command.length > DENIAL_COMMAND_CHARS ? "…" : ""})`
      : name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label));
}

/**
 * Which `Task` call a forwarded message belongs to, or null for the main thread.
 *
 * `--forward-subagent-text` marks every delegated message with the id of the
 * `tool_use` block that started it. The SDK's own types put that key on the
 * envelope; the message object is read as a fallback because the whole point of
 * this function is that a shape captured from one build must fail *towards*
 * treating a sub-agent's words as a sub-agent's, and a key that moved would
 * otherwise silently promote them to the main thread's.
 */
function parentToolUseId(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | undefined,
): string | null {
  for (const source of [ev, message]) {
    const raw = source?.parent_tool_use_id;
    if (typeof raw === "string" && raw) return raw;
  }
  return null;
}

/** What a `tool_use` block was, kept so the result answering it can name it. */
export interface ToolCall {
  name: string;
  /** `toolArgs`' one bounded line — the command, the path, the query. */
  command: string;
}

/** A tool call that came back an error, as the run's log records it. */
export interface ToolFailure {
  /** The call's own tool, or `tool` when the call was not seen this cycle. */
  name: string;
  command: string;
  /** What the tool said, flattened and clipped. */
  text: string;
  toolUseId: string;
  /** Present only for a delegated call — see `parentToolUseId`. */
  parentToolUseId?: string;
  subagent?: string;
}

/**
 * How much of a failed tool's output is kept.
 *
 * Enough to name the failure — a `403 … not accessible by personal access
 * token`, a compiler's first error — and not enough to be a log of the output.
 * `run_events` already grows without bound, so a tool result is recorded when
 * it failed and never otherwise.
 */
const TOOL_ERROR_TEXT_CHARS = 600;

/**
 * A `tool_result`'s own text. A string on the wire for most tools and an array
 * of content blocks for the ones that answer with several (a `Task`'s report,
 * anything returning an image beside its text) — both shapes measured against
 * the pin, which is why neither is inferred from the other.
 */
function toolResultText(content: unknown): string {
  const parts = Array.isArray(content) ? content : [content];
  const text = parts
    .map((part) => {
      if (typeof part === "string") return part;
      const block = part as { text?: unknown } | null;
      return typeof block?.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return text.length > TOOL_ERROR_TEXT_CHARS
    ? `${text.slice(0, TOOL_ERROR_TEXT_CHARS - 1)}…`
    : text;
}

/**
 * The failed tool calls carried by one `user` event, matched to the calls that
 * produced them.
 *
 * A tool's *outcome* arrives on a later event than its call, and until this
 * existed the whole of it was dropped: a `git push` that a token does not reach
 * left a `tool` row saying the command was attempted, no record of the 403, and
 * a run that finished `completed`. The operator's evidence was identical to a
 * push that worked.
 *
 * Errors only, deliberately. `run_events` grows without bound and a full tool
 * log would multiply it, where a failure is the line somebody is looking for.
 *
 * Pure, and separated from `handleStreamLine` for `permissionDenials`' reason:
 * it reads a shape captured from one CLI build, every field of it is optional
 * here, and both ways of being wrong are silent — a build that renames
 * `is_error` must go back to recording nothing rather than filing every
 * successful result as a failure.
 */
export function toolResultFailures(
  ev: Record<string, unknown>,
  acc: {
    toolCalls: ReadonlyMap<string, ToolCall>;
    subagentNames: ReadonlyMap<string, string>;
  },
): ToolFailure[] {
  const message = ev.message as
    | (Record<string, unknown> & { content?: unknown })
    | undefined;
  const blocks = Array.isArray(message?.content) ? message.content : [];

  // Off the envelope with the message as a fallback, exactly as a forwarded
  // turn's text is: a sub-agent's failed command must not read as the main
  // thread's, and a key that moved has to fail towards attributing it.
  const parent = parentToolUseId(ev, message);
  const subagent = parent !== null ? acc.subagentNames.get(parent) : undefined;

  const failures: ToolFailure[] = [];
  for (const block of blocks) {
    const b = block as Record<string, unknown> | null;
    // `=== true` rather than truthiness, which is what keeps a renamed or
    // re-typed field quiet: an undefined here is every successful tool result
    // in the cycle, and the log would be nothing else.
    if (b?.type !== "tool_result" || b.is_error !== true) continue;

    const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
    // The call, when it was seen this cycle. A stream this app joined
    // mid-conversation names the tool `tool` rather than dropping the failure:
    // the result text is the half an operator acts on.
    const call = id ? acc.toolCalls.get(id) : undefined;

    failures.push({
      name: call?.name ?? "tool",
      command: call?.command ?? "",
      text: toolResultText(b.content),
      toolUseId: id,
      ...(parent !== null
        ? { parentToolUseId: parent, ...(subagent ? { subagent } : {}) }
        : {}),
    });
  }

  return failures;
}

/**
 * What the cycle has cost after one `result` event, given what it stood at.
 *
 * **The two figures on that one event disagree about what they measure, and
 * this is the half that is cumulative.** `total_cost_usd` is the *session's*
 * running total, so a second `result` from the same child already contains
 * everything the first reported; `usage` beside it is only that stretch's own
 * and is still summed at the call site. Adding both costs charges the first
 * stretch twice, and nothing says so — the run page, the log and the exit code
 * are those of a cycle that went well.
 *
 * One child emits two terminal results whenever a turn ends while a background
 * sub-agent is still running and the same session is woken again when it
 * answers. Measured on run `075f7959`: `$7.025419` and `$9.330155` arrived in
 * the same millisecond, the first equal to the session's cumulative telemetry
 * at the instant that turn ended and the second to its total over all 110
 * requests, and `spent_usd` was stored as their sum — 75% above what the
 * session actually cost, on the figure `maxRunCostUSD` is compared against.
 *
 * Scoped to one child and never to the run, because across children the figure
 * needs a different rule: a `--resume`d child restores the ledger the previous
 * one saved and reports the running total from there, while a child that
 * opened a new session starts again from zero — which a fold across the run
 * would swallow. `cycleSpendOf` is that rule.
 *
 * The larger rather than the last, and a non-positive reading ignored: a
 * running total does not go backwards, so the two agree on every well-formed
 * stream, and where they differ it is because the field was absent, unparseable
 * or zero — which must leave a figure already reported standing rather than
 * erase it.
 */
export function cycleCostAfterResult(prevUSD: number, reported: unknown): number {
  const cost = Number(reported ?? 0);
  if (!Number.isFinite(cost) || cost <= 0) return prevUSD;
  return Math.max(prevUSD, cost);
}

/**
 * What one work cycle adds to `runs.spent_usd`, and the figure the next cycle
 * is measured from.
 *
 * **A resumed cycle reports its session's running total, not its own cost.**
 * `--resume` restores the ledger the previous child saved in the transcript's
 * `cost-state` record, and `total_cost_usd` is read off that ledger — read off
 * the pinned binary and 138 transcripts, not run; see
 * `docs/verification/metering-and-cost-run-spend.md`. Added whole, three $4 cycles stored
 * $24, and every guard built on `spent_usd` — `maxRunCostUSD` before a cycle
 * and on the live tick, `--max-budget-usd`'s remainder, the install limit —
 * stopped the run at half the money it was given.
 *
 * So the increase is banked, on `turnCostOf`'s rules, which the chat already
 * uses for the same figure. The whole figure is banked when:
 * - this cycle resumed nothing: the first cycle, a fresh start, or a pick-up
 *   whose session is gone;
 * - the CLI answered under a session other than the one it was asked for;
 * - there is no earlier figure;
 * - or the total went down, which a restored ledger cannot do.
 *
 * A cycle that reported nothing banks nothing — `reconcileKilledCycle`
 * estimates it into its own column. If it resumed the ledger it was asked for,
 * the old figure stays as the baseline, because that ledger is still the one
 * the next cycle restores. If it opened another ledger, the baseline is
 * cleared, because nobody saw that ledger's total. The CLI saves its ledger at
 * exit, and a child stopped by `SIGINT` still exits that way. The next cycle's
 * increase then includes the stopped cycle, which `spent_usd_est` already
 * holds: the guard's figure over-counts, and a ceiling can afford that
 * direction. Only `SIGKILL` leaves the old ledger standing.
 *
 * Pure and unit-tested because both ways of getting it wrong are silent: too
 * much stops a run short of its limit, too little lets it run past one.
 */
export function cycleSpendOf(o: {
  /** The previous reporting cycle's figure: `runs.session_cost_usd`. */
  sessionCostUSD: number | null;
  /** The session this cycle was spawned to `--resume`, or null for a new one. */
  resumedSessionId: string | null;
  /** The session the stream named, or null if it named none. */
  reportedSessionId: string | null;
  /** `IterationResult.costUSD`: the child's own fold, 0 when it reported none. */
  reportedUSD: number;
}): { costUSD: number; sessionCostUSD: number | null } {
  const continued =
    o.resumedSessionId !== null && o.reportedSessionId === o.resumedSessionId;
  if (o.reportedUSD <= 0) {
    const sameLedger =
      o.resumedSessionId !== null && (o.reportedSessionId === null || continued);
    return { costUSD: 0, sessionCostUSD: sameLedger ? o.sessionCostUSD : null };
  }
  return {
    costUSD: turnCostOf(o.sessionCostUSD, o.reportedUSD, continued),
    // Nothing to measure the next cycle from when the figure came with no id to
    // pin it to — the chat's rule, and the over-count direction: that one cycle
    // is banked whole rather than every later one short.
    sessionCostUSD: o.reportedSessionId === null ? null : o.reportedUSD,
  };
}

/* ------------------------------------------------------------------ */
/* What a cycle is still inside                                        */
/* ------------------------------------------------------------------ */

/**
 * Tool calls the running cycle has not come back from, per run.
 *
 * **Held here and never persisted, which is the whole design.** Claude Code
 * restates a running tool every 30 seconds for as long as it runs — measured
 * against 2.1.266, a 95-second `Bash` produced heartbeats at 30, 60 and 90 and
 * then its result — so a twenty-minute build is forty statements of one fact
 * with a 30-day retention on them. `run_events` already carries one
 * high-frequency type this app had to start dropping by name, and the
 * `thinking_tokens` note in `handleStreamLine` has the measurement: 64% of the
 * rows on this install. A row per heartbeat would be that defect with a second
 * cause, in exchange for a fact worth nothing once the tool has answered.
 *
 * It leaves by the bus on a topic of its own rather than through `emit()`,
 * because `emit()` is persist-then-publish and its one subscriber may assume
 * every frame it is handed is a row with an id it can reconnect from.
 * `subscribeToolActivity` is the second door and `toolActivity` is the way a
 * page that joined mid-call learns what is open without waiting up to 30
 * seconds for the next heartbeat.
 *
 * `globalThis`-pinned under its own key, for the reason every long-lived
 * singleton here is: module state resets on every request under `next dev`.
 */
const liveTools = ((globalThis as unknown as {
  __ufLiveToolsV1?: Map<string, Map<string, RunToolActivityDTO>>;
}).__ufLiveToolsV1 ??= new Map<string, Map<string, RunToolActivityDTO>>());

/**
 * One `tool_progress` frame read as "this call is still open".
 *
 * Pure and exported for its test, because every way of getting the arithmetic
 * wrong is silent: a strip that says a build has been running for eleven
 * seconds when it has been running for eleven minutes reads as a healthy cycle,
 * which is the one reading this exists to correct.
 *
 * **The first heartbeat decides `startedAt` and no later one moves it.**
 * `elapsed_time_seconds` is whole seconds measured on the CLI's clock and each
 * frame crosses a pipe, so recomputing the start every 30 seconds would walk
 * the operator's duration backwards and forwards by a second or two forever.
 * What the later frames carry is `seenAt`.
 *
 * Null for a frame with no call to key on, rather than an entry under an empty
 * id — a strip that draws one anonymous row per heartbeat is worse than one
 * that draws nothing.
 */
export function toolProgressReading(
  ev: Record<string, unknown>,
  calls: ReadonlyMap<string, ToolCall>,
  live: ReadonlyMap<string, RunToolActivityDTO>,
  now: number,
): RunToolActivityDTO | null {
  // `parent_tool_use_id` is the running call's own id and `tool_use_id` is the
  // heartbeat's, `<id>-heartbeat-<n>`, minted afresh every 30 seconds. Keying
  // on the second would put one row per half minute on the strip, each of them
  // the same tool. The suffix strip is the fallback for the same reason the
  // parser prefers a flag to a heuristic everywhere else: it is what to do when
  // the field this reads moves, not the first thing to try.
  const parent =
    typeof ev.parent_tool_use_id === "string" ? ev.parent_tool_use_id : "";
  const own = typeof ev.tool_use_id === "string" ? ev.tool_use_id : "";
  const toolUseId = parent || own.replace(/-heartbeat-\d+$/, "");
  if (!toolUseId) return null;

  // The call this cycle already logged, which is where the command comes from:
  // a heartbeat carries a tool's name and never its arguments, and "Bash" alone
  // says less than the log line four screens up already said.
  const call = calls.get(toolUseId);

  // `Number` rather than a `typeof` test, which is the leniency the rest of
  // this parser deliberately refuses elsewhere: there, a coerced value would
  // change what a run is *recorded* as having cost or said. Here the only thing
  // downstream is a duration on a strip, and the two ways of being wrong are
  // not equal — a figure that arrives as a string still dates the call
  // correctly, where refusing it silently loses however long the tool had
  // already been running before this page was told about it.
  const elapsed = Number(ev.elapsed_time_seconds);
  const startedAt =
    live.get(toolUseId)?.startedAt ??
    now - (Number.isFinite(elapsed) && elapsed > 0 ? elapsed * 1_000 : 0);

  // A retry is the CLI waiting on a wall rather than a tool doing work, and it
  // is the one variant of this event that is not simply "still going". Read
  // defensively and dropped whole when either half is missing: half a retry
  // drawn as a retry is a claim about how many attempts are left.
  const r = ev.subagent_retry as Record<string, unknown> | undefined;
  const attempt = Number(r?.attempt);
  const maxRetries = Number(r?.max_retries);
  const retry =
    Number.isFinite(attempt) && Number.isFinite(maxRetries)
      ? { attempt, maxRetries }
      : null;

  return {
    toolUseId,
    // The log's name first. A `Task` call arrives here as `Agent` — the CLI's
    // internal name for that tool — and one page must not have two names for
    // one call. The CLI's word is the fallback for a stream this app joined
    // after the call was made.
    name: call?.name ?? (typeof ev.tool_name === "string" ? ev.tool_name : "tool"),
    command: call?.command || null,
    startedAt,
    seenAt: now,
    retry,
  };
}

/** Record one heartbeat and tell whoever is watching. */
function noteToolProgress(
  runId: string,
  ev: Record<string, unknown>,
  acc: IterationResult,
): void {
  const open = liveTools.get(runId) ?? new Map<string, RunToolActivityDTO>();
  const entry = toolProgressReading(ev, acc.toolCalls, open, Date.now());
  if (entry === null) return;
  open.set(entry.toolUseId, entry);
  liveTools.set(runId, open);
  publishToolActivity(runId);
}

/**
 * Forget the calls that have answered, or all of them when a cycle ends.
 *
 * The cycle-end sweep is not belt and braces: a cycle killed mid-call never
 * sends the result that would clear it, and an entry nothing removes is a strip
 * that says a run which stopped an hour ago is still inside `npm test`.
 */
function clearToolProgress(runId: string, answered?: readonly string[]): void {
  const open = liveTools.get(runId);
  if (open === undefined) return;
  if (answered === undefined) {
    liveTools.delete(runId);
  } else {
    let removed = false;
    for (const id of answered) removed = open.delete(id) || removed;
    if (!removed) return;
    if (open.size === 0) liveTools.delete(runId);
  }
  publishToolActivity(runId);
}

/**
 * Every call a `user` event answers, whether it worked or not.
 *
 * Deliberately not `toolResultFailures`, which is about the half of these that
 * the log records: a successful result is still the end of a call, and reading
 * only the failures would leave every call that worked on the strip until the
 * cycle ended.
 */
function answeredToolUseIds(ev: Record<string, unknown>): string[] {
  const message = ev.message as
    | (Record<string, unknown> & { content?: unknown })
    | undefined;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const ids: string[] = [];
  for (const block of blocks) {
    const b = block as Record<string, unknown> | null;
    if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
      ids.push(b.tool_use_id);
    }
  }
  return ids;
}

/**
 * What this run is inside right now, longest-running first.
 *
 * The order is the point: one strip may carry several calls — the CLI runs up
 * to ten tools at once — and the one an operator is deciding about is the one
 * that has been going longest.
 */
export function toolActivity(runId: string): RunToolActivityDTO[] {
  return [...(liveTools.get(runId)?.values() ?? [])].sort(
    (a, b) => a.startedAt - b.startedAt,
  );
}

/**
 * The live-only half of the run stream, on its own bus topic.
 *
 * The suffix cannot collide with a run's own topic: run ids are UUIDs and carry
 * no colon.
 */
export function subscribeToolActivity(
  runId: string,
  fn: (tools: RunToolActivityDTO[]) => void,
): () => void {
  const topic = `${runId}:tools`;
  bus.on(topic, fn);
  return () => void bus.off(topic, fn);
}

function publishToolActivity(runId: string): void {
  bus.emit(`${runId}:tools`, toolActivity(runId));
}

/**
 * The sub-agents each running cycle has started and not seen end, per run.
 *
 * `liveTools`' design for `liveTools`' reasons — in memory, never a row, on a
 * bus topic of its own, cleared whole by `finish()` — and a separate map rather
 * than more entries in that one, because the two sets answer different
 * questions about different spans: an open call leaves the strip at its
 * `tool_result`, and a background sub-agent's `tool_result` is its launch. The
 * fold and the reasons it is not read off `run_events` are `liveSubagents.ts`'s.
 *
 * Nothing here outlives the cycle that produced it, and nothing has to: in
 * `-p` mode the CLI holds its process open while a background agent runs and
 * kills the lot when it exits, so a sub-agent cannot be running in a cycle
 * whose child is gone.
 *
 * A new `globalThis` key rather than a second shape under `__ufLiveToolsV1`,
 * which a dev hot reload would hand back with the old shape.
 */
const liveSubagents = ((globalThis as unknown as {
  __ufLiveSubagentsV1?: Map<string, SubagentFold>;
}).__ufLiveSubagentsV1 ??= new Map<string, SubagentFold>());

/** Fold one stream line in, and tell whoever is watching if it moved anything. */
function noteSubagentEvent(runId: string, ev: Record<string, unknown>): void {
  const before = liveSubagents.get(runId) ?? NO_SUBAGENTS;
  const after = foldSubagentEvent(before, ev, Date.now());
  if (after === before) return;
  liveSubagents.set(runId, after);
  publishSubagentActivity(runId);
}

/** The cycle is over, and so is everything it had running. */
function clearSubagents(runId: string): void {
  if (!liveSubagents.delete(runId)) return;
  publishSubagentActivity(runId);
}

/** Background sub-agents the CLI has running for this run's cycle, for the silence deadline. */
function backgroundSubagentCount(runId: string): number {
  return backgroundSubagents(liveSubagents.get(runId) ?? NO_SUBAGENTS);
}

/** What `/runs/live` draws for this run's sub-agents right now. */
export function subagentActivity(runId: string): LiveSubagentsDTO {
  return subagentSummary(liveSubagents.get(runId) ?? NO_SUBAGENTS);
}

/** `subscribeToolActivity`'s door for the sub-agent roster. */
export function subscribeSubagentActivity(
  runId: string,
  fn: (subagents: LiveSubagentsDTO) => void,
): () => void {
  const topic = `${runId}:subagents`;
  bus.on(topic, fn);
  return () => void bus.off(topic, fn);
}

function publishSubagentActivity(runId: string): void {
  bus.emit(`${runId}:subagents`, subagentActivity(runId));
}

/** The `type` of a top-level `attachment` event's payload, or undefined when it has none. */
function attachmentSubtype(ev: Record<string, unknown>): unknown {
  const attachment = ev.attachment;
  return typeof attachment === "object" && attachment !== null && "type" in attachment
    ? attachment.type
    : undefined;
}

/**
 * The CLI's sentence off a result's `errors` array, or null when there is none.
 *
 * `errors` is `z.array(z.string())` on the error variants of the result schema
 * (`error_during_execution`, `error_max_turns`, `error_max_budget_usd`,
 * `error_max_structured_output_retries`) and absent on `success`, which carries
 * `result` instead, read out of the 2.1.319 binary. Its description calls it
 * the failure message of a known startup failure, which is the measured
 * refusal of a `--resume` of an unknown id: no `result` string, one entry.
 * More than one entry is unmeasured, so they are joined into one line rather
 * than the first taken and the rest lost, and anything that is not a string is
 * skipped rather than trusted, as a build that moves the field must not break
 * the cycle that carried it.
 */
function resultErrorsSentence(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const messages = raw.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
  );
  return messages.length === 0 ? null : messages.join(" ");
}

/** Interpret one line of Claude Code's `stream-json` output. */
function handleStreamLine(
  runId: string,
  line: string,
  acc: IterationResult,
  onSession: (sessionId: string) => void,
) {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line);
  } catch {
    log(runId, line, { stream: "stdout" });
    return;
  }

  const type = String(ev.type ?? "");

  // The CLI's own word that it refused to start, on a `result`. Read ahead of
  // the session id below because it decides whether that id is one.
  const startupFailureReason =
    type === "result" &&
    typeof ev.startup_failure_reason === "string" &&
    ev.startup_failure_reason !== ""
      ? ev.startup_failure_reason
      : null;

  // Announced on change rather than only latched, so the run's row learns its
  // session id while the cycle is still running. Every event carries the id, so
  // the change guard is what keeps this from being one callback per line; the
  // emptiness guard is load-bearing too, because `nextPrompt` and `--resume`
  // key on *having* a session and an empty string would claim one that is not
  // there.
  //
  // Not on a result that names a startup failure. Measured (2.1.319, a corrupt
  // `.claude.json`): its `session_id` is minted for that result alone — not the
  // id `--resume` was given, and no transcript is written under it. Adopted, it
  // replaces the run's real session on the row, so the pick-up after the
  // operator repairs the file finds no transcript, starts the task over, and
  // the conversation is gone.
  if (
    startupFailureReason === null &&
    typeof ev.session_id === "string" &&
    ev.session_id &&
    ev.session_id !== acc.sessionId
  ) {
    acc.sessionId = ev.session_id;
    onSession(ev.session_id);
  }

  // Ahead of every branch, because four of them return and each carries part
  // of a sub-agent's life: the `tool_use` that opens it, the `tool_result`
  // that ends a foreground one, the heartbeat, and the `system:task_*` events
  // that are the only word that a background one has ended.
  noteSubagentEvent(runId, ev);

  if (type === "assistant") {
    const message = ev.message as
      | (Record<string, unknown> & { content?: unknown[]; model?: unknown })
      | undefined;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    // Claude Code writes provider refusals — not logged in, credit exhausted,
    // usage limit reached — as an assistant turn attributed to `<synthetic>`
    // rather than to a model. Recorded on first sight only: `finalText` is
    // last-write-wins by design, so any later text would otherwise erase the
    // one message that says why the cycle ended.
    const synthetic = message?.model === "<synthetic>";

    // A delegated turn, forwarded by `--forward-subagent-text`. It is a
    // different voice and it is kept apart from the main thread's in all three
    // places that would otherwise absorb it:
    //
    //   `finalText`  — what the `DONE` test is run against, matched per line,
    //                  so a sub-agent reporting "DONE" would end a run whose
    //                  main thread had not finished. It is also the cycle's
    //                  stop reason and its report.
    //   `apiError`   — latched on first sight and never cleared except by the
    //                  CLI's own verdict, so a sub-agent that met a wall would
    //                  park a run whose cycle then completed normally.
    //   `kind`       — its own, so `cycleOutputs` cannot file it as the cycle's
    //                  report and the log can set it as somebody else speaking.
    //                  A report that silently interleaves two voices is worse
    //                  than one that omits the second.
    const parent = parentToolUseId(ev, message);

    // The window this turn was billed against, kept for `startsFresh`. The sum
    // is the whole of what a request carries — fresh input, what was written to
    // cache and what was read back from it — so it is the size of the
    // conversation at that moment rather than any one price band of it. Last
    // one wins: what the next cycle would resume into is the state the last
    // turn left, not the largest the cycle ever reached.
    //
    // Skipped for a forwarded sub-agent turn, whose usage is its own session's
    // and is discarded when it answers, and skipped for a zero, which is what a
    // `<synthetic>` refusal reports and is not a reading of anything.
    if (parent === null) {
      const usage = (message?.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      const window =
        n(usage.input_tokens) +
        n(usage.cache_creation_input_tokens) +
        n(usage.cache_read_input_tokens);
      if (window > 0) acc.contextTokens = window;
    }

    for (const b of blocks as Array<Record<string, unknown>>) {
      if (b.type === "text" && typeof b.text === "string") {
        if (parent !== null) {
          emit({
            runId,
            ts: Date.now(),
            kind: "subagent",
            payload: {
              text: b.text,
              parentToolUseId: parent,
              // The `subagent_type` off the `Task` call that opened it, when
              // that call was seen this cycle. A name is what makes the line
              // readable — "sub-agent" alone says only that it is not the main
              // thread, which the indent already says.
              ...(acc.subagentNames.get(parent)
                ? { name: acc.subagentNames.get(parent) }
                : {}),
            },
          });
          continue;
        }
        acc.finalText = b.text;
        if (synthetic && acc.apiError === null) acc.apiError = b.text;
        emit({
          runId,
          ts: Date.now(),
          kind: "assistant",
          payload: { text: b.text },
        });
      } else if (b.type === "tool_use") {
        // A `Task` call names the sub-agent it is handing work to, and its own
        // block id is what every forwarded message from that sub-agent carries.
        // Recorded so those messages can be labelled; per cycle, because the
        // ids are.
        const id = typeof b.id === "string" ? b.id : "";
        const subagentType = (b.input as { subagent_type?: unknown } | null)
          ?.subagent_type;
        if (id && typeof subagentType === "string" && subagentType) {
          acc.subagentNames.set(id, subagentType);
        }
        // What this call was, for the result that answers it: a `tool_result`
        // carries the id and nothing else, so a failure can only be reported as
        // the command it failed on by something that saw the command.
        if (id) {
          acc.toolCalls.set(id, {
            name: String(b.name ?? "tool"),
            command: toolArgs(b.input),
          });
        }
        // Bounded before it is stored. `b.input` for a `Write` or an `Edit` is
        // the file itself, and the log has only ever rendered one clipped line
        // of it, so the whole of the difference was storage — see
        // `clipToolInput`, which keeps the field that names the call.
        const stored = clipToolInput(b.input);
        emit({
          runId,
          ts: Date.now(),
          kind: "tool",
          payload: {
            name: b.name,
            input: stored.input,
            ...(stored.truncatedFrom !== undefined
              ? { truncatedFrom: stored.truncatedFrom }
              : {}),
            // A tool call a sub-agent made, rather than one the main thread
            // made. Same reasoning as the text above: unattributed, a `Grep`
            // between two of the main thread's lines reads as the main
            // thread's.
            ...(parent !== null
              ? {
                  parentToolUseId: parent,
                  ...(acc.subagentNames.get(parent)
                    ? { subagent: acc.subagentNames.get(parent) }
                    : {}),
                }
              : {}),
          },
        });
      }
      // Everything else — `thinking` above all — is deliberately dropped. The
      // flag forwards a sub-agent's reasoning as well as its text, and a run
      // that delegates twice would bury its own log in somebody else's working
      // out. Named here rather than left to fall through, because a shape that
      // arrives and is silently ignored is indistinguishable from one that
      // never arrived.
    }
    return;
  }

  // Tool output going back up — the main thread's own, and a sub-agent's when
  // `--forward-subagent-text` is on. A *successful* one is dropped by name for
  // the reason `thinking` is: these carry whole file reads and command output,
  // and the log already shows the call that produced them.
  //
  // A failed one is the exception and it is the whole of this branch. It is
  // still not the run's own report and must not be mistaken for one, so it
  // touches none of the three things a forwarded turn is kept out of:
  // `finalText`, which the `DONE` test is matched against per line; `apiError`,
  // which latches on first sight; and the `assistant` kind, which
  // `cycleOutputs` takes the last of as the cycle's report. It has its own
  // kind, like a delegated turn, rather than a flag on `tool`.
  // A tool the CLI has not come back from, restated every 30 seconds for as
  // long as that is true. Held in memory and published live rather than logged
  // — `liveTools` has the measurement and the reason — so this branch writes
  // no row and the feed below gains no line.
  //
  // Named here rather than left to `noteUnknownStreamEvent`, which is what used
  // to answer it: an event whose whole content is "still working" is the one
  // kind of event that must not be filed as a vocabulary the app has lost.
  if (type === "tool_progress") {
    noteToolProgress(runId, ev, acc);
    return;
  }

  // The provider's own reading of the account's two windows. Nothing consumes it
  // since the card that showed it was removed, and the provider emits it on most
  // turns, so it is named here only to keep the fallback below from filing a
  // routine event as a vocabulary this app has lost.
  if (type === "rate_limit_event") return;

  // The CLI's framing of one queued message (`state` is `started`, `completed`
  // or `cancelled` on the pin, with `queued`, `discarded` and `refused` in its
  // schema), written around the `result` it brackets. Measured on 2.1.319 on a
  // `--resume` of a deferred tool call, which is the only cycle that wrote any:
  // a `command_uuid`, a state and the session id, so no cost, no session change
  // and no stop reason that the `result` beside it does not state better. The
  // `refused` and `discarded` states are in the schema and were never seen; a
  // message that was not processed should show as a cycle with no `result`,
  // which `cycleDidNoWork` already reads, but that is inferred and not
  // measured. Stored, it would be a row per frame that `describeEvent` has no
  // line for. Dropped by name, like `rate_limit_event`, rather than left to be
  // filed as a vocabulary the app has lost on every resumed cycle.
  if (type === "command_lifecycle") return;

  // A hook's result a second time. With `--include-hook-events`, which
  // `buildArgs` passes on every cycle, the CLI writes the `system:hook_response`
  // the branch below stores and then yields this top-level event for the same
  // hook, carrying the same `stdout` and `stderr` (measured on 2.1.319, plan e4
  // cycle D4). It is not stored because `clipHookEvent` bounds the printed
  // fields of a hook event's own top level, and these sit under `attachment`: a
  // hook that prints on every call would be kept twice, the second time
  // unclipped. It is not read because the CLI describes `attachment` as an
  // internal union whose wire shape is still pending, while `hookInjection`
  // reads a `hook_response` whose fields were measured.
  //
  // One subtype, by name. Every other `attachment` — an at-mentioned file, a
  // hook that blocked — is unmeasured here and carries content, so it still
  // falls to `noteUnknownStreamEvent` below. A deny list that covered the whole
  // type would lose those silently, the way the `thinking_tokens` note says.
  if (type === "attachment" && attachmentSubtype(ev) === "hook_success") return;

  if (type === "user") {
    // Before the failures and over all of them: a call that answered is a call
    // that is no longer running, and the successful ones are the majority the
    // log deliberately does not record.
    clearToolProgress(runId, answeredToolUseIds(ev));

    for (const failure of toolResultFailures(ev, acc)) {
      emit({
        runId,
        ts: Date.now(),
        kind: "tool_error",
        payload: { ...failure },
      });

      // And, when the words say so, the second statement about the same
      // failure: that a *policy* refused it rather than the work being
      // impossible. Beside the row above and never instead of it — a
      // non-match must leave the tool failure exactly as it was, and a match
      // must not move it somewhere a reader looking for failed calls will not
      // look. The reason is carried verbatim: this recognises text read out of
      // one CLI build and never executed, so what it decided has to be
      // checkable against what the tool actually said.
      const sandbox = sandboxRefusal(failure.text);
      if (sandbox) {
        emit({
          runId,
          ts: Date.now(),
          kind: "sandbox",
          payload: {
            ...sandbox,
            name: failure.name,
            command: failure.command,
            toolUseId: failure.toolUseId,
          },
        });
      }
    }
    return;
  }

  if (type === "result") {
    // Authoritative per-iteration accounting from the CLI itself.
    acc.sawResult = true;
    // Assigned through `cycleCostAfterResult` rather than accumulated, and the
    // `+=` on tokens four lines down is deliberately not the same shape: see
    // that function for why one of these two fields is a session running total
    // and the other is not.
    const before = acc.costUSD;
    acc.costUSD = cycleCostAfterResult(acc.costUSD, ev.total_cost_usd);
    // What this stretch added, for the row below. A second result is measured
    // from this child's own first. The first is measured from the resumed
    // session's last total, on `cycleSpendOf`'s rules, because a `--resume`d
    // child reports its session's running total while `acc` starts at zero —
    // measured from zero, three resumed cycles of $3, $5 and $2 read $3, $8 and
    // $10 on rows a reader adds up.
    const ledger = acc.resumedLedger;
    const cost =
      before > 0
        ? acc.costUSD - before
        : turnCostOf(
            ledger?.costUSD ?? null,
            acc.costUSD,
            ledger !== null && acc.sessionId === ledger.sessionId,
          );

    const usage = (ev.usage ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" ? v : 0);
    acc.tokens +=
      n(usage.input_tokens) +
      n(usage.output_tokens) +
      n(usage.cache_creation_input_tokens) +
      n(usage.cache_read_input_tokens);

    // Recorded before it is judged. `isError` collapses every non-success
    // subtype into one boolean, which is the right shape for the exit-code
    // test and the wrong one for the loop's spend-limit branch — that has to
    // know *which* non-success this was.
    if (typeof ev.subtype === "string" && ev.subtype) acc.subtype = ev.subtype;
    if (ev.subtype && ev.subtype !== "success") acc.isError = true;
    if (startupFailureReason !== null) acc.startupFailureReason = startupFailureReason;
    // Read for `refusedWithoutApiCall`: the reason from the last result, the
    // API time from the largest, so a later refusal cannot hide an earlier
    // stretch that called the API.
    acc.terminalReason =
      typeof ev.terminal_reason === "string" && ev.terminal_reason ? ev.terminal_reason : null;
    if (typeof ev.duration_api_ms === "number" && Number.isFinite(ev.duration_api_ms)) {
      acc.apiDurationMs = Math.max(acc.apiDurationMs ?? 0, ev.duration_api_ms);
    }
    acc.resultTurns = typeof ev.num_turns === "number" ? ev.num_turns : null;
    if (typeof ev.result === "string" && ev.result) acc.finalText = ev.result;
    // The CLI's sentence for a result that says it failed, kept apart from
    // `apiError` (see `errorText`). Read from `is_error` and not from the
    // subtype: the measured refusal of a resume whose deferred tool is gone is
    // `subtype: "success"`, so the branch above filed it as a clean result and
    // the run ended on a bare exit code with the one sentence that says what to
    // change nowhere on the row. Only the text is taken. Whether such a result
    // fails the cycle stays the exit code's to say, which is 1 on every shape
    // measured; an exit-0 `is_error` result is unmeasured, and promoting it to
    // `isError` would change what ends a run on a guess.
    //
    // From `errors` when there is no `result` string, which is the shape of a
    // refused resume (`error_during_execution`, zero turns): the CLI's only
    // account of why sits there, and it was read by nobody.
    if (ev.is_error === true) {
      const said =
        typeof ev.result === "string" && ev.result.trim()
          ? ev.result
          : resultErrorsSentence(ev.errors);
      if (said) acc.errorText = clipCliSentence(said);
    }

    // Second-best source for a refusal, behind the `<synthetic>` message: the
    // CLI summarises the failure here too. `??=` because the summary can be
    // empty or generic where the assistant turn carried the real sentence.
    if (
      ev.subtype &&
      ev.subtype !== "success" &&
      typeof ev.result === "string" &&
      ev.result &&
      acc.apiError === null
    ) {
      acc.apiError = ev.result;
    }

    // A tool call the agent made and nothing could answer.
    //
    // `chat.ts` has read this since it shipped, on the grounds that a chat
    // which quietly could not run `gh` reads as a chat that found no issues.
    // The same argument is stronger here and was learned the expensive way: a
    // run whose every `git commit` was refused reads as a run that decided not
    // to commit, and it takes reading a transcript by hand to tell the two
    // apart. Counted by tool rather than listed, because a refusal repeats —
    // the agent retries, rephrases, and retries again.
    const denials = permissionDenials(ev.permission_denials);
    if (denials.length > 0) {
      log(
        runId,
        `Refused tool calls this cycle: ${denials.join(", ")}. The agent asked ` +
          "and nothing was there to approve, so those calls did not run.",
        { denials },
      );
    }

    emit({
      runId,
      ts: Date.now(),
      kind: "result",
      payload: {
        subtype: ev.subtype,
        // What this result *added*, not the number the CLI printed. The feed
        // renders one of these per stretch and a reader adds them up, so on the
        // two-result cycle `cycleCostAfterResult` describes the raw figure would
        // put the whole session's total on the second row and invite exactly the
        // double-count the field above no longer makes. A resumed cycle's first
        // row is the same double-count across children, which `cost` above
        // measures away.
        costUSD: cost,
        numTurns: ev.num_turns,
        durationMs: ev.duration_ms,
      },
    });
    return;
  }

  if (type === "system") {
    // Dropped by name, and only this one. The CLI emits `thinking_tokens`
    // several times per assistant turn carrying `{estimated_tokens,
    // estimated_tokens_delta, uuid, session_id}` and nothing else — no text, no
    // decision, nothing any reader of this log could act on — and `describeEvent`
    // drops every `system:` line from the feed anyway, so each one was a
    // synchronous SQLite insert and a bus publish for a row nothing would ever
    // read. Measured on this install: 72,307 of 113,073 `run_events` rows (64%)
    // and 16.4 MB of 47 MB of payload in eight days, against 2,898 for the next
    // largest `system` subtype. `eventRetentionDays` is 30, so the steady state
    // is roughly four times that.
    //
    // By name rather than by a shape test, and one subtype rather than a
    // category, because the rest of them do carry information — `init` holds the
    // tool list and the session id, `hook_response` is read four lines below,
    // and `task_progress` is three orders of magnitude rarer. A rule broad
    // enough to cover a future content-free subtype would be broad enough to
    // lose those, silently, the way a deny list fails open.
    //
    // `task_started`, `background_tasks_changed`, `task_updated` and
    // `task_notification` are now the source `runTasks.ts` reduces into the run
    // page's background-task panel, and these rows are the only record of them.
    // That the log feed drops the line is not evidence the row is unread.
    //
    // The hook lifecycle is the other exception, and it is a volume one too.
    // `--include-hook-events` makes the CLI report every hook it runs as a
    // `hook_started` and a `hook_response`, and this install's catch-all
    // `PostToolUse` hook fires on every tool call: two rows per call, against
    // roughly one per call the log holds today, so the median cycle's log would
    // have grown 2.7-fold with rows the feed never draws — rows that also take
    // the live tile's fifty-event tail and the run page's replay budget from
    // the lines that are drawn. What is dropped is a hook that succeeded and
    // printed nothing, and the `hook_started` before every response, which
    // carries nothing its response does not. Anything a hook printed is kept,
    // not only what `hookInjection` reads as context: a `PreToolUse` deny or a
    // `PostToolUse` block is a JSON reply with no `additionalContext` in it,
    // and it is the one record of a guard hook such as `readGuard` firing.
    // Kept clipped (`clipHookEvent`), because `output` repeats `stdout` and
    // `stderr` and a hook that prints on every call stored all of it twice.
    const hookNoise =
      ev.subtype === "hook_started" ||
      ev.subtype === "hook_progress" ||
      (ev.subtype === "hook_response" &&
        ev.outcome === "success" &&
        (typeof ev.output !== "string" || ev.output.trim() === ""));
    if (ev.subtype !== "thinking_tokens" && !hookNoise) {
      emit({
        runId,
        ts: Date.now(),
        kind: "log",
        payload: {
          message: `system:${ev.subtype ?? ""}`,
          raw: String(ev.subtype ?? "").startsWith("hook_") ? clipHookEvent(ev) : ev,
        },
      });
    }

    // A hook that wrote into the session's context, said in words.
    //
    // The event above already carries it, but only inside `raw` behind a
    // message that reads `system:hook_response` — and `describeEvent` drops
    // every `system:`-prefixed line, deliberately, to keep the CLI's own
    // chatter out of the feed. So what a plugin put in front of the agent was
    // on the run's log and invisible on it at the same time. That is the wrong
    // shape for the one kind of opening context this app does not otherwise
    // record: `iteration` holds the prompt, and hook output is the half of what
    // the session opened with that the prompt does not contain.
    //
    // Any event, because a tool hook injects too: `hookInjection` reads what
    // reached the model rather than what the hook printed, so a `PostToolUse`
    // hook that fires on every tool call and prints nothing the agent sees —
    // the case that used to justify naming two events here — still logs
    // nothing.
    if (ev.subtype === "hook_response") {
      const injected = hookInjection(ev);
      if (injected) {
        // Under `MAX_LOG_CHARS`, so this is the only cut and the line does not
        // arrive already shortened for storage and then shortened again.
        log(
          runId,
          `${String(ev.hook_name ?? ev.hook_event)} hook added this to the agent's context:\n${cutTo(injected, MAX_HOOK_FIELD_CHARS)}`,
        );
      }
      // The other half of what a hook can say to the agent: a refusal. Separate
      // from the injection above because the two never come from one reply.
      const refusal = hookRefusal(ev);
      if (refusal) log(runId, refusal);
    }
    return;
  }

  // A type none of the branches above claimed. `assistant`, `user`, `result`,
  // `system`, `tool_progress`, `rate_limit_event`, `command_lifecycle` and a
  // `hook_success` `attachment` are what
  // `--output-format stream-json` was measured to write, so anything here means
  // the pin has moved — and the symptom of missing that is a cycle with no cost,
  // no session id and no stop reason, which every page in this app renders as a
  // cycle that simply had nothing to say.
  noteUnknownStreamEvent(runId, "Claude Code", type, ev, acc);
}

export { toolResultText, clearToolProgress, clearSubagents, backgroundSubagentCount, handleStreamLine };
