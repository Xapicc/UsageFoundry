/**
 * What one work cycle says to the CLI, and the argv that carries it.
 *
 * Lifted whole out of `orchestrator.ts`'s "Claude Code invocation" section: the
 * prompt a cycle opens with, every notice appended to it, the two endings
 * `cycleEnding` reads back out, and `buildArgs`. It is prose and argv — nothing
 * here touches the database, the process table or the event bus, which is what
 * made this the one seam in that file that could be cut without splitting a
 * concern in half.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `@/lib/orchestrator` had to change. The back-import
 * of `ToolCall` is `import type` and erases at compile time, so the two modules
 * are not a cycle at run time.
 */
import path from "node:path";
import { sessionAgentArgs, type AgentDefinition } from "./agents";
import { agentGitEnv } from "./childEnvironment";
import { MCP_SELF_SERVER } from "./config";
import { PI_MGVAULT_LOCAL_TOOLS } from "./piMgvault";
import { pluginDirArgs } from "./plugins";
import type { PermissionMode, Settings } from "./settings";
import type { CodexEffortLevel, EffortLevel, RunProviderDTO } from "./apiTypes";
import { shortId } from "./format";
import type { ToolCall } from "./orchestrator";
import { PI_PROVIDER_ID } from "./piCycle";

export interface IterationResult {
  exitCode: number;
  /**
   * What this child reported spending, over every `result` event it emitted.
   *
   * Not a sum of them: `total_cost_usd` is the session's running total and one
   * child can emit two. `cycleCostAfterResult` owns that and says why. It is
   * still the running total across children too: a `--resume`d child restores
   * the session's ledger, so this figure includes every earlier cycle of that
   * session, and the run loop banks only the increase — see `cycleSpendOf`.
   */
  costUSD: number;
  /**
   * The session this child was spawned to `--resume`, and that session's last
   * reported running total — `runs.session_cost_usd`, the baseline
   * `cycleSpendOf` measures the cycle from. Null when the child resumed
   * nothing or there is no earlier figure.
   *
   * Seeded by the loop rather than learnt from the stream, and read only for
   * the `result` event's own `costUSD`, the feed's "cycle done" row and
   * `run.cycle_finished`. `costUSD` above stays the running total, because
   * `cycleSpendOf` subtracts this baseline from it after the cycle returns.
   */
  resumedLedger: { sessionId: string; costUSD: number } | null;
  /**
   * Every token this cycle's `result` events reported, summed — `usage` is that
   * stretch's own rather than the session's, which is the half of the event
   * `costUSD` above is not.
   *
   * **Main thread only, and it is the CLI that scopes it that way.** A `Task`
   * this cycle delegated is absent from `usage` entirely, so this understates a
   * delegating cycle by whatever its sub-agents burned — 5,915,907 against
   * telemetry's 8,481,166 on run `075f7959`, where three `Explore` sub-agents
   * made 54 of the session's 110 requests. Not corrected from telemetry here:
   * that would make `runs.spent_tokens` a mixture of two sources, which is the
   * one thing the telemetry card exists to stay out of. The sub-agents' share
   * is reported beside it rather than folded into it.
   */
  tokens: number;
  /**
   * How large the conversation was when this cycle stopped talking — the
   * context the *next* cycle would inherit if it resumed.
   *
   * A different quantity from `tokens` above and the two must not be confused.
   * `tokens` is the cycle's bill summed over every turn, so it grows with
   * how much work was done; this is one turn's resident window, so it grows
   * with how much has been *said*. `startsFresh` reads this one, because the
   * question it answers is what a `--resume` would cost per turn, not what the
   * last cycle cost in total.
   *
   * **Last, not largest.** After a compaction the final turn is genuinely small
   * and resuming into it is genuinely cheap, which is exactly the case a
   * high-water mark would get backwards — it would restart a conversation the
   * CLI had just finished shrinking, paying for the re-discovery twice.
   *
   * Main thread only: a forwarded sub-agent turn carries the sub-agent's own
   * window, which nothing resumes into and which is discarded when it answers.
   * Zero when the cycle reported no usage at all, and `startsFresh` treats that
   * as "no reading" rather than as "small".
   */
  contextTokens: number;
  sessionId: string | null;
  finalText: string;
  isError: boolean;
  /**
   * `tool_use` block id → the sub-agent that `Task` call handed work to.
   *
   * Parser state rather than a result, and it lives here because this is the
   * only thing that survives from one line of the stream to the next: the id
   * arrives on the call and the name is needed again when that sub-agent's own
   * words come back, which can be many lines later. Per cycle, because a
   * `tool_use` id is.
   */
  subagentNames: Map<string, string>;
  /**
   * `tool_use` block id → what that call was, for the result that answers it.
   *
   * Parser state for `subagentNames`' reason and with its lifetime: a
   * `tool_result` block names the id of the call and nothing else, so a failure
   * can only be reported as "Bash: git push …" by something that saw the call.
   * Bounded per entry rather than per cycle — the tool's name and one clipped
   * line, never the input itself, which for a `Write` is the whole file.
   */
  toolCalls: Map<string, ToolCall>;
  /**
   * Stream event types this build has no branch for, one entry per distinct one.
   *
   * Parser state rather than a result, with the two maps above's lifetime and
   * for a related reason: it exists so that an unrecognised event is reported
   * *once* per cycle instead of once per line. An event type this app has never
   * heard of is the shape a CLI pin moving takes, and the symptom of missing one
   * is a cycle that reports no cost, no session id and no stop reason — which
   * every page in this app renders as a cycle that had nothing to say. Both
   * parsers write to it, through the one `noteUnknownStreamEvent` that bounds
   * them; the log line it guards is per cycle, and the `ops_events` row beside
   * it is per boot, because a table capped at 500 rows cannot take a per-cycle
   * writer.
   */
  unknownEventTypes: Set<string>;
  /**
   * Whether the CLI's terminal `result` event arrived. Cost and tokens come
   * only from that event, so when it is missing — operator stop, crash, OOM —
   * this iteration contributes $0 to the run's totals despite having burned
   * real tokens. The run reports that rather than presenting the understated
   * figure as fact.
   */
  sawResult: boolean;
  /**
   * `result.subtype` verbatim, and the only machine-readable statement the CLI
   * makes about *why* a cycle ended.
   *
   * Kept because one member of it has to be told apart from a crash:
   * `error_max_budget_usd` is the cycle reaching the limit `buildArgs` gave
   * it, which is this run's own spending limit arriving a cycle earlier than
   * the pre-cycle guard would have said it. Everything else about that cycle
   * looks like a failure — a non-zero exit, `isError` set, and the CLI's own
   * summary latched into `apiError` — so without the subtype the run is filed
   * as `Claude Code exited with code 1`, or worse, matched as an allowance
   * refusal and parked for hours waiting for money that will not arrive.
   *
   * Not narrowed to a union. The set is the CLI's and moves with the pin, so a
   * member this build has never heard of must arrive as itself rather than as
   * a parse failure.
   */
  subtype: string | null;
  /**
   * `result.num_turns` off the last `result` event, null when none arrived or
   * it carried none.
   *
   * Kept for one reading: an error result with zero turns is the pinned CLI
   * refusing before any turn began, which is how it answers a `--resume` it will
   * not open. `sawResult` cannot tell that apart from a cycle that worked and
   * then failed, and the resume-failure branch has to.
   */
  resultTurns: number | null;
  /**
   * What the provider refused with, when it refused rather than the agent
   * failing. Claude Code reports API-level errors as an assistant message
   * whose `message.model` is the literal `<synthetic>` — the same marker
   * `transcripts.ts` keys on to keep an all-zero record out of the unpriced
   * warning — so this is the only signal separating "Claude would not do it"
   * from "the agent crashed". Without it every refusal reads as
   * `Claude Code exited with code 1`, which blames the agent for a decision
   * it did not make.
   */
  apiError: string | null;
  /**
   * The CLI's own sentence off a `result` that says `is_error: true`, whatever
   * its subtype.
   *
   * Not `apiError`, and that is the point of it being separate. `apiError`
   * means the provider refused, and `refusalKind` turns it into a park, a
   * backoff or a refusal ending, so a sentence the CLI wrote about itself —
   * measured: a resume refused with `terminal_reason: "tool_deferred_unavailable"`
   * arrives as `subtype: "success"`, `is_error: true` — would be matched
   * against patterns written for the provider's wording. This is only read
   * back into the stop reason of a cycle that already failed on its exit code,
   * where it is the one sentence that says what to change.
   */
  errorText: string | null;
  /**
   * `result.startup_failure_reason` verbatim: the CLI's own statement that it
   * refused to start and which known cause it was (`config_file_invalid`,
   * `org_config_refused`, …), null on every other result.
   *
   * Kept apart from `stdoutLines` and `sawResult` because a startup failure that
   * is written as a `result` is invisible to the test they make up. The result
   * is a zeroed `error_during_execution`, so `cycleDidNoWork` reads it as a
   * refused `--resume` and the loop retries it and then sends the operator to
   * `claude --resume` for a session that was fine. Only
   * `config_file_invalid`, `org_config_required_unavailable` and
   * `org_config_refused` are written to every stream-json run; the rest only
   * under `CLAUDE_CODE_STARTUP_FAILURE_RESULTS`, which nothing here sets.
   */
  startupFailureReason: string | null;
  /**
   * `result.terminal_reason` verbatim off the last `result`, null when none
   * carried one. The CLI's own statement of why a cycle ended, and for one value
   * the only way to tell a refusal from a failure that did work: see
   * `refusedWithoutApiCall`. Not narrowed to a union, `subtype`'s reason.
   */
  terminalReason: string | null;
  /**
   * The largest `result.duration_api_ms` any `result` of the cycle reported, in
   * milliseconds, null when none carried one. The largest rather than the last
   * because a cycle can write more than one result, and a refusal that closes
   * the cycle must not hide a stretch before it that did call the API.
   */
  apiDurationMs: number | null;
  /**
   * Lines the child wrote to stdout, counted before they are interpreted.
   *
   * Kept because a startup failure is told apart from every other non-zero
   * exit by there being none: the pinned CLI writes nothing to stdout when it
   * refuses an argument, and no field the parser fills can say "nothing
   * arrived" — an event this build does not recognise leaves them all at their
   * starting values too.
   */
  stdoutLines: number;
  /**
   * Tail of the child's stderr. Forwarded to `run_events` line by line as it
   * arrives, and kept here too so a refusal that only ever reaches stderr is
   * still visible to the branch that has to classify it.
   */
  stderrTail: string;
}

/** Cap on `IterationResult.stderrTail`. An agent can log for hours. */
export const STDERR_TAIL_LIMIT = 4_096;

/**
 * Cap on `runs.needs_review_reason`, applied at the write and nowhere else.
 *
 * At the write for `log()`'s reason with `MAX_LOG_CHARS`: a second bound at a
 * second place is a second number to keep in step. The size is what the wire can
 * carry rather than what a person will read — `RunDTO` is polled every three
 * seconds by the run page and is the row shape the runs list ships for *every*
 * row, so an unbounded model-authored blob multiplies by the length of the list.
 * Nothing is lost by clipping: the full text is the cycle's assistant output in
 * `run_events`, which the Report tab already renders.
 */
export const MAX_NEEDS_REVIEW_REASON = 2_000;

/** The agent's account of the wall, bounded so a clip cannot read as the whole. */
export function clipReason(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_NEEDS_REVIEW_REASON
    ? trimmed
    : `${trimmed.slice(0, MAX_NEEDS_REVIEW_REASON - 1)}…`;
}

/** Cap on the CLI's own sentence once it is quoted in a stop reason. */
export const CLI_SENTENCE_LIMIT = 600;

/** One sentence of the CLI's own, flattened to a line and clipped. */
export function clipCliSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= CLI_SENTENCE_LIMIT ? flat : `${flat.slice(0, CLI_SENTENCE_LIMIT - 1)}…`;
}

/**
 * The sentence a Claude Code cycle gave when it refused to start, or null when
 * the cycle is not that.
 *
 * Two shapes, both measured on 2.1.319.
 *
 * **Said on stderr alone** (the 2.1.314 changelog's "startup failure now prints
 * the error and exits 1"): a missing or invalid `--mcp-config` and a missing
 * `--settings` write nothing to stdout, one sentence to stderr, and exit 1. The
 * loop had no word for that: no result and no text is `cycleDidNoWork`'s first
 * clause, which on a picked-up run's first cycle is the signature of a refused
 * resume, so the run retried and then told the operator to `claude --resume` a
 * session that was fine. The argv was what failed, it is deterministic, and the
 * hand command does not carry it. The pinned CLI's own refusal of a resume has
 * a different shape (`error_during_execution`, zero turns, `errors`), so the
 * clause no longer has to stand for it.
 *
 * All four conditions are load-bearing there. A positive exit code, because a
 * child a signal killed has exited with nothing to say. No `result` and no
 * stdout line, because a child that got as far as one line did start, and its
 * stderr is then the agent's own noise rather than the CLI's complaint. And a
 * stderr tail with something in it, because without a sentence there is nothing
 * to quote and the silent death is still best explained as a resume that went
 * wrong — that case keeps the retry.
 *
 * **Said as a `result`** that carries `startup_failure_reason`: a corrupt
 * `.claude.json` writes the zeroed `error_during_execution` result of a refused
 * resume, with the failure in `errors`, and exits 1. Every condition above is
 * the opposite there — a result arrived and a line reached stdout — so none of
 * them applies, and the reason being set is the whole test: it is the CLI saying
 * in a field built for the purpose that it did not start, which is what a
 * refused resume never says. The sentence is the result's own, then stderr's,
 * then the reason itself, and never null, because null would hand the cycle
 * back to the resume retry this exists to keep it out of.
 */
export function startupFailureSentence(
  res: Pick<
    IterationResult,
    | "exitCode"
    | "sawResult"
    | "stdoutLines"
    | "stderrTail"
    | "startupFailureReason"
    | "errorText"
  >,
): string | null {
  if (res.startupFailureReason !== null) {
    return res.errorText ?? (clipCliSentence(res.stderrTail) || res.startupFailureReason);
  }
  if (res.exitCode <= 0 || res.sawResult || res.stdoutLines > 0) return null;
  const sentence = clipCliSentence(res.stderrTail);
  return sentence === "" ? null : sentence;
}

/**
 * The `terminal_reason` of a `--resume` the CLI refuses because a deferred tool
 * call's server is not there to run it (`docs/agent/run-lifecycle/resumed-sessions.md`).
 */
export const DEFERRED_UNAVAILABLE_REASON = "tool_deferred_unavailable";

/**
 * Whether a cycle ended on a refusal the CLI made before it called the API, so
 * that the cycle it was charged is handed back.
 *
 * Four shapes, each measured on 2.1.319 against a stub API that logged every
 * request (`docs/verification/run-lifecycle-refused-cycles.md`).
 *
 * **A resume the CLI refuses because a deferred tool call's server is gone** (plan
 * e4, cycles D2 and D3): `duration_api_ms: 0`, a `total_cost_usd` equal to the
 * session's running total and an all-zero `usage`, the same again on every press
 * for as long as the server is missing. The run ends `failed` each time, so a
 * pick-up is the operator's own press, but each press charged a work cycle for a
 * spawn that bought nothing, and a cap left as it was refused the next one at the
 * door ("already used N work cycles") for a reason that is not the operator's to
 * fix.
 *
 * **A resume the CLI refuses before its first turn though the transcript is
 * there** (plan e10): an empty, a non-JSON or an unreadable transcript ("No
 * conversation found with session ID"), or the line the CLI appends when the
 * model ends the conversation ("Claude ended this conversation"). Each is a
 * file `sessionTranscriptPresence` calls present, so the resume is spawned, and
 * each writes a zeroed `error_during_execution` with zero turns, no startup
 * reason, `duration_api_ms: 0`, a `total_cost_usd` of 0 and no request in the
 * log. It is `cycleDidNoWork`'s second clause, so the loop retries it once and
 * hands that spawn back itself; the second refusal ended the run
 * `resume_failed` charged, and every press repeated the pair.
 *
 * **A startup failure written as a `result`** (`startup_failure_reason` set, plan
 * e8): `duration_api_ms: 0`, a `total_cost_usd` of 0, zero turns, an all-zero
 * `usage`, and no request in the log. The same press-by-press charge.
 *
 * **A startup failure written to stderr alone** (plan e5: a missing or invalid
 * `--mcp-config`, a missing `--settings`): no `result` and so no figure to read,
 * which is the difficult one. What stands in for a figure is that no line reached
 * stdout, because the CLI writes its `system:init` before it sends its first
 * request and does not hold it back until the reply (plan e9: the first line
 * arrived 77 ms before the request, with the reply held for three seconds). A
 * child that never wrote a line never reached an API call. The three figures
 * below are zero there only because nothing was said, so they are not evidence,
 * and the empty stdout is the whole of it.
 *
 * **This is a spending-guard change, and it is read as one.** It lets a run's
 * cycle count end below the number of children it spawned, so every arm has to be
 * affirmative on every way a cycle could have bought something: the figures are
 * *reported* and zero (an absent one is not evidence of none), no tokens were
 * counted, and the cycle's cost did not move. A cycle failing any of them stays
 * charged. `startupSentence` is `startupFailureSentence`'s answer for this cycle,
 * null for a provider the shapes were not measured on, so the loop's single
 * Claude-Code-only gate is the one both decisions read; `stdoutLines` is asked
 * again here rather than inherited from it, so that loosening that test cannot
 * widen this refund.
 *
 * The refused resume needs `resumed`, the cycle having been spawned with
 * `--resume`, because that is the only place its shape was measured and a fresh
 * start's zeroed result with no reason is unmeasured and stays charged. It
 * names no startup reason, so the startup gate keeps a result that does. It
 * needs no provider gate of its own: only Claude Code reports `duration_api_ms`,
 * so a Codex cycle's `apiDurationMs` is null and fails it.
 */
export function refusedWithoutApiCall(
  res: Pick<
    IterationResult,
    | "terminalReason"
    | "apiDurationMs"
    | "tokens"
    | "startupFailureReason"
    | "stdoutLines"
    | "isError"
    | "resultTurns"
  >,
  cycleCostUSD: number,
  startupSentence: string | null,
  resumed: boolean,
): boolean {
  if (res.tokens !== 0 || cycleCostUSD > 0) return false;
  if (res.terminalReason === DEFERRED_UNAVAILABLE_REASON) return res.apiDurationMs === 0;
  if (resumed && res.isError && res.resultTurns === 0 && res.startupFailureReason === null) {
    return res.apiDurationMs === 0;
  }
  if (startupSentence === null) return false;
  if (res.startupFailureReason !== null) return res.apiDurationMs === 0;
  return res.stdoutLines === 0;
}

/**
 * Whether a cycle did no work at all: the test behind a failed resume's one
 * retry.
 *
 * Two shapes. No result and nothing said is a child that died before the
 * stream got anywhere. An error result with zero turns is the pinned CLI
 * refusing before the first turn — measured as its answer to a `--resume` it
 * will not open — and testing `sawResult` alone read that as a cycle that
 * worked and then failed, so the retry and the stop reason naming the session
 * were never reached.
 */
export function cycleDidNoWork(
  res: Pick<IterationResult, "sawResult" | "finalText" | "isError" | "resultTurns">,
): boolean {
  return (!res.sawResult && res.finalText === "") || (res.isError && res.resultTurns === 0);
}

/**
 * What the cycle about to spawn actually says.
 *
 * Pure, and separated from the loop because every branch is a billing decision
 * whose failure mode is silent. Sending `continuation` — "if it is fully
 * complete, reply with exactly DONE" — into a session that has just reported
 * DONE produces an immediate second DONE and a billed cycle that did nothing,
 * which is precisely why the pushback and the follow-up exist.
 *
 * Keyed on the session, not on the cycle counter: a cycle the live guard cut
 * short is refunded, so `iterations === 1` can name a conversation that is
 * already part-way through the task. "There is a session to resume into" is
 * what a continuation actually means, and the two agree for any run that is
 * never interrupted.
 *
 * `followUp` is the operator's own message, carried by a run they picked up by
 * hand. With no session to resume it cannot stand alone — the run is starting
 * the original task over, and a note that only makes sense as a reply would
 * read as the whole job — so it is appended rather than substituted.
 *
 * A run that opens with the task again *after* having already worked is told so.
 * That combination is a restart, not a first attempt, and the difference is
 * invisible from inside the prompt: the conversation that held what the previous
 * attempt did is gone, while its work is still on disk.
 */
export function nextPrompt(o: {
  sessionId: string | null;
  followUp: string | null;
  /** The previous cycle said DONE and this run is set to carry on anyway. */
  justRetriggered: boolean;
  task: string;
  /** Prepended on the first cycle of an isolated run only. */
  isolationPreamble: string | null;
  /** Work cycles this run was charged for before the one about to spawn. */
  priorCycles: number;
  /** The run's own branch, for an isolated run: where that work is. */
  worktreeBranch: string | null;
  /** The run whose branch this one took over, when it took one over. */
  continuedFrom: { runId: string; branch: string; base: string | null } | null;
  /** `settings.continuedWorkPrompt`, the editable half of that notice. */
  continuedWork: string;
  /**
   * `priorReadsNotice`'s block, for a run in the pointer's arm with something to
   * show, or null.
   *
   * On the session-less branch only, like every orientation notice: a resumed
   * conversation already holds it from the turn that opened it, and what earlier
   * runs read cannot have changed since — the ranking is built from runs created
   * before this one.
   */
  priorReads: string | null;
  /**
   * `vaultPointerNotice`'s block, for a run in the vault pointer's arm with a
   * note to name, or null. Session-less only, for `priorReads`' reason.
   */
  vaultPointer: string | null;
  /**
   * `projectNoteNotice`'s block, for a run whose repository has a project note
   * in the vault, in either arm of the pointer's holdout, or null.
   * Session-less only, for `priorReads`' reason.
   */
  projectNote: string | null;
  continuation: string;
  donePushback: string;
  /**
   * What a validator found missing, when a verdict bought this cycle.
   *
   * `donePushback`'s shape and its reason — a cycle whose prompt is a *reply* —
   * with one difference that decides where it sits below: that one is a
   * standing setting the operator wrote once, and this is produced at the
   * boundary immediately above about this run's own work. So it outranks both
   * the continuation and the pushback, and is the only thing that can be the
   * whole of a resumed turn besides the operator's own note.
   */
  validation: string | null;
  /**
   * `settings.secondGuessPrompt`, when the boundary above bought this cycle.
   *
   * The validator's pushback's shape and its reason — a cycle whose prompt is a
   * *reply* to what the agent just said — and one rank below it: a verdict is a
   * second party having looked at this run's work and found something missing,
   * which is a stronger claim than "this app decided to have another look".
   * Both are unreachable together, since a held boundary never buys a second
   * guess, and the order is written down because the rank is the answer to the
   * next thing that wants a slot here.
   *
   * Above `justRetriggered` and the continuation for the reason `validation` is
   * above both: those are standing settings somebody wrote once, and this is
   * produced at the boundary about this run's own work.
   */
  secondGuess: string | null;
  /**
   * Background tasks the previous cycle ended with stopped, from
   * `stoppedTasksNotice`, or null.
   *
   * **A statement of fact placed ahead of the instruction, never in place of
   * it.** `continuation` is the operator's own editable text and a template may
   * carry its own, so this is joined to whichever of the three reply prompts
   * applies rather than substituted for one — an agent told only that its
   * sub-agents are dead has no instruction, and one told only to continue waits
   * on them. Ahead of it so the instruction is the last thing read before the
   * agent answers.
   *
   * Not on a follow-up, which is sent verbatim. Appending a machine's text to
   * words a person typed is the one edit that promise forbids, and the operator
   * who typed them picked the run up from its log, which names the tasks. A
   * follow-up this app wrote — a pick-up with no note, a stack resume — already
   * carries the note, put there by the door that wrote it, because nobody read
   * that log and the cycle it opens moves the boundary the note is read from.
   */
  backgroundNotice: string | null;
  /**
   * Whether replying DONE can actually end this run.
   *
   * False for `maxIterations === 1`, where the cycle cap ends it either way and
   * the sentence would buy nothing but a changed `reported_done` — which is the
   * one input to `reopenPrompt`'s pushback branch, so a promise that changes
   * nothing about this run would change what a pick-up says to it. False for
   * `continueAfterDone`, where the run is set to carry on regardless and
   * `donePushbackPrompt` tells the agent so in as many words; a cycle-1 notice
   * saying the opposite is a contradiction the agent meets on every later cycle.
   *
   * Second Guessing takes the first reason's premise away for a run whose
   * provider has it on: there a `DONE` no longer ends the run either way, it
   * buys one more work cycle. The notice is still withheld, and the cost is
   * stated rather than absorbed — such a run is not taught the token, so it
   * says DONE only if it does so unprompted, and that is how rarely it gets
   * its look. Teaching it here would be a promise this flag cannot keep: the
   * notice says a `DONE` ends the run, and under Second Guessing it does not,
   * it earns the run one more look at its own work.
   */
  endsOnDone: boolean;
}): string {
  if (o.sessionId === null) {
    return [
      o.isolationPreamble,
      o.isolationPreamble ? SHARED_CHECKOUT_NOTICE : null,
      o.isolationPreamble ? OPERATOR_CHECKOUT_NOTICE : null,
      // Ahead of the prior-work notice, and both can apply: this one is about
      // the branch's whole history, that one about this run's own earlier
      // attempt at the task. Read in the other order the agent meets "carry on
      // from where you stopped" before it has been told the work is not its own.
      o.continuedFrom ? continuedWorkNotice(o.continuedFrom, o.continuedWork) : null,
      o.priorCycles > 0 ? priorWorkNotice(o.priorCycles, o.worktreeBranch) : null,
      // Ahead of both pointer blocks, because it is about the repository rather
      // than the task, and because putting it anywhere nearer the task would
      // move the slot each experiment's treatment was measured in.
      o.projectNote,
      // Ahead of the prior-read pointer rather than after it, although it is the
      // block more about the task: that one is an experiment in flight whose
      // treatment is "directly ahead of the task", and moving it would change
      // the arm halfway through the comparison.
      o.vaultPointer,
      // Last of the orientation and directly ahead of the task, the slot the
      // proposal measured from: the notices above are about this branch and
      // this run's own work, and this one is about the repository's.
      o.priorReads,
      o.task,
      o.followUp,
      // After the task and before the completion notice: a run restarting
      // without a session has to read what it was asked for before it reads
      // what a reader could not find in what it did.
      o.validation,
      o.secondGuess,
      // The same slot for the same reason: this conversation is new, so what the
      // agent has been told about the last one is all it will ever know of it,
      // and its partial output is on disk whether or not anything says so.
      o.backgroundNotice,
      // Last, so it is the most recent thing in the opening context and so it
      // reads as a statement about the task above rather than a preamble to it.
      o.endsOnDone ? COMPLETION_NOTICE : null,
      // After it, because the two are one contract and this is the branch of it:
      // an agent told how to finish and not how to stop has one ending.
      NEEDS_REVIEW_NOTICE,
    ]
      .filter((part): part is string => Boolean(part))
      .join("\n\n");
  }
  // Not appended: this branch is the operator's own words, which `docs/runs.md`
  // promises are sent verbatim as the next turn, or a notice this app resolved
  // where it wrote it, which already carries what the turn needs. A run whose operator wrote a
  // note already has the person this ending exists to reach, and the contract is
  // restated on the very next cycle by the branch below.
  //
  // It also outranks the validator's pushback, which is the rarest corner here
  // and still the right way round: a person who typed a note into a run while a
  // verdict was landing is the one deciding what that run does next. What the
  // verdict said is on the run's own log and the task is still open in
  // `list_my_tasks`, so nothing is lost that the agent cannot see.
  if (o.followUp) return o.followUp;
  // Above the pushback and the continuation, because it is the most specific
  // thing this app knows about the cycle it is opening: "carry on" and "you said
  // DONE, carry on anyway" are both true and neither says what is missing.
  const background = o.backgroundNotice ? `${o.backgroundNotice}\n\n` : "";
  if (o.validation) {
    return `${background}${o.validation}\n\n${NEEDS_REVIEW_NOTICE}`;
  }
  // Above the pushback and the continuation, `validation`'s reason one rank
  // down: "carry on" and "you said DONE, carry on anyway" are both true of a
  // run that has just been given a second look, and neither says what the
  // second look is for.
  if (o.secondGuess) {
    return `${background}${o.secondGuess}\n\n${NEEDS_REVIEW_NOTICE}`;
  }
  // On both, not on cycle 1 alone. `COMPLETION_NOTICE`'s own docblock names the
  // failure this avoids: an agent on cycle 5 that has been re-told about DONE
  // four times and about this once, on a turn that has scrolled out of reach,
  // has been told there is one ending.
  return `${background}${o.justRetriggered ? o.donePushback : o.continuation}\n\n${NEEDS_REVIEW_NOTICE}`;
}

/**
 * Which switch governs a run's second guess, read off the run's own provider.
 *
 * `null` is Claude, `selectCycleAdapter`'s reading of `runs.provider`: a row no
 * door named a provider for — every run created before that column — is still
 * spawned as Claude Code, and the switch that governs it has to be the one for
 * the CLI it actually runs. Reading `null` as "no provider, so no switch" would
 * take the feature away from exactly those runs.
 */
export function secondGuessEnabledFor(
  provider: RunProviderDTO | null,
  settings: Pick<Settings, "secondGuessClaude" | "secondGuessCodex" | "secondGuessLocal">,
): boolean {
  // `=== true` per key, `continueAfterDone`'s rule: this blob is JSON in a
  // settings row and can be hand-edited, and a string "false" must not switch a
  // spender on.
  if (provider === "codex") return settings.secondGuessCodex === true;
  if (provider === "local") return settings.secondGuessLocal === true;
  return settings.secondGuessClaude === true;
}

/**
 * Whether the boundary this cycle ends on buys a second-guessing cycle.
 *
 * Pure and separated from the loop because every one of these branches is a
 * billing decision whose failure mode is silent: a second guess granted where
 * it should not be spends money on a run that should have ended, and one
 * refused is a feature that quietly never fires. It is the whole ladder in one
 * place so a test can pin each rung rather than inferring it from the loop's
 * control flow.
 *
 * ## Why it fires at this one boundary and nowhere else
 *
 * The rung is the one where a `DONE` would end the run `completed`. Everything
 * above that in the loop is a statement about the *machine* — a stop, a guard,
 * a dead child, a resume the CLI refused — and none of them is a claim about
 * the task that a second look could improve; `needsReview` and
 * `stoppedByOperator` are here as inputs even though the loop has already
 * returned on both, because the rule they encode is the reason this rung sits
 * where it does and a test that could only reach it through the loop would not
 * say so.
 *
 * **A verdict's pushback wins.** `heldBack` is a second party having read this
 * run's work and found something missing; buying a second guess on top would
 * spend a cycle on the same thing twice, and the validator's own prompt says
 * what is missing where this one only says to look.
 *
 * **`continueAfterDone` skips it**, and that is not a caution about the cap:
 * a run under that policy is already going back in after a `DONE` with
 * `donePushbackPrompt`, which is the same "re-read the task, run the tests, fix
 * what fails" instruction. Two extra cycles for one `DONE` is a second guess
 * paid for twice.
 *
 * **Once per run, and the row is what knows.** `secondGuessUsed` is read off
 * `runs.second_guess`, not held in the loop's frame, so a restart or a pick-up
 * cannot grant it again — a reopened run does not get a second one.
 *
 * ## What it does not decide
 *
 * Not whether the cycle may actually run. Every other guard still reads at the
 * top of the next pass exactly as it did, so a granted second guess is
 * permission to *ask* for a cycle rather than permission to have one, the way a
 * validator's grant is. The cap is not decided here either: granting one widens
 * it by one, so the limit a one-cycle run was given does not refuse the cycle
 * it bought, and the widening is counted off the row the way `validation_cycles`
 * is. Reaching this rung at all is the rarer half of that sentence — a
 * one-cycle run is not told the token, because `endsOnDone` withholds
 * `COMPLETION_NOTICE` at `maxIterations === 1`, so it says DONE only if it does
 * so unprompted.
 */
export function shouldSecondGuess(o: {
  /** Which CLI this run's cycles are spawned as; null is a row no door named. */
  provider: RunProviderDTO | null;
  /** The three per-provider switches, off `getSettings()`. */
  settings: Pick<Settings, "secondGuessClaude" | "secondGuessCodex" | "secondGuessLocal">;
  /** The agent's last turn said `DONE`. */
  reportedDone: boolean;
  /** The cycle asked for a person: `needs-review`, or it gave its tasks back. */
  needsReview: boolean;
  /** The operator stopped the run, here or during the verdict wait. */
  stoppedByOperator: boolean;
  /** A verdict on this run's claim held this boundary open. */
  heldBack: boolean;
  /** The run's budget says carry on past a `DONE`. */
  continueAfterDone: boolean;
  /** This run has already had its second guess, off `runs.second_guess`. */
  secondGuessUsed: boolean;
}): boolean {
  if (o.needsReview || o.stoppedByOperator || o.heldBack) return false;
  // The only rung that is about the task rather than the machine. A cycle that
  // merely used up its cap, or that named no ending at all, has nothing to look
  // back over: the agent never claimed the work was finished.
  if (!o.reportedDone) return false;
  // That run is already going back in after a DONE with `donePushbackPrompt`,
  // which says the same thing.
  if (o.continueAfterDone) return false;
  if (o.secondGuessUsed) return false;
  return secondGuessEnabledFor(o.provider, o.settings);
}

/**
 * Should the cycle about to spawn drop its `--resume` and open a new session?
 *
 * ## What it trades
 *
 * Every cycle after the first resumes, so cycle 2 opens on the whole of cycle
 * 1's context and pays for it again on every turn it takes. The arithmetic
 * behind wanting to stop that is measured on this install: runs that took two
 * work cycles averaged $19.19 against $10.05 for one, and one tool call costs
 * 12.0c at turns 1-10 against 15.7c at 101-200 and 20.4c past 200 — the same
 * call, dearer only because of what is in front of it. A cycle that started
 * fresh would be charged at the first rate.
 *
 * What it costs is **re-discovery**, and that cost is not measured at all. The
 * conversation holding what the last cycle tried, rejected and learned is gone;
 * what survives is the branch, the files and `priorWorkNotice`. An agent that
 * spends its first twenty turns working out where it had got to has spent the
 * saving and some of the next cycle's as well, and from outside that run looks
 * exactly like one that started cheap.
 *
 * **So this ships off, and `docs/verification.md` is the reason it should stay
 * off until somebody measures it.** That file's analysis of the neighbouring
 * question — compaction — is a direct warning against assuming a smaller
 * context is a cheaper one, and it also names the shape of measurement that
 * settles nothing: a within-run before/after reads the down edge of a saw-tooth
 * that a placebo reproduces. What would settle *this* is a matched pair of runs
 * on one task, one arm resuming and one arm fresh, compared on two things
 * rather than one — total spend, **and** whether the task actually finished.
 * An arm that is cheaper because it never got anywhere is the failure this
 * cannot be allowed to report as a win.
 *
 * ## Why the three refusals below are not conditions on a threshold
 *
 * Pure, and separated from the loop because every branch of it is a billing
 * decision that fails silently: a run that restarts when it should not have
 * re-reads its own work, and a run that never restarts is simply the app as it
 * was, which is what a broken threshold looks like.
 *
 * `followUp` and `justRetriggered` are refusals rather than inputs to the
 * comparison. Both name a cycle whose prompt is a *reply* — the operator's own
 * words, or the pushback telling an agent that said DONE to carry on anyway —
 * and `nextPrompt` sends neither on the no-session branch. Restarting there
 * would answer a reply into a conversation that no longer exists: the operator
 * would get the original task back instead of their note acted on, and the
 * pushback would be replaced by the task it was pushing back against.
 * `contextTokens === 0` is the third: a cycle that reported no usage measured
 * nothing, and "no reading" must not be read as "small".
 */
export function startsFresh(o: {
  /** The session this cycle would resume, or null if there is nothing to drop. */
  sessionId: string | null;
  /** The window the last cycle's final main-thread turn was billed against. */
  contextTokens: number;
  /** `settings.freshStartContextTokens`. Null is off. */
  threshold: number | null;
  /** The last cycle said DONE and this run is set to carry on anyway. */
  justRetriggered: boolean;
  /** A message the operator left for this run. */
  followUp: string | null;
}): boolean {
  if (o.threshold === null) return false;
  if (o.sessionId === null) return false;
  if (o.justRetriggered) return false;
  if (o.followUp) return false;
  if (o.contextTokens <= 0) return false;
  return o.contextTokens >= o.threshold;
}

/**
 * What an agent is told when the commits under it are another run's.
 *
 * A different case from `priorWorkNotice`, and the difference is what the agent
 * has to do about it. There, the work is this run's own and the instruction is
 * "carry on from where you stopped". Here it is someone else's: there is no
 * conversation that was ever going to be resumed, the decisions behind those
 * commits were never in any context, and the branch may well contain choices
 * this agent would not have made. So it is pointed at the range rather than
 * told to infer it — `<base>...HEAD` is the chain's whole change, the same
 * range the run page's diff and any review are measured over, which is what
 * keeps the agent, the reviewer and the merge looking at one thing.
 *
 * The range is asked for as `--stat`, never as the diff itself, because what
 * an opening turn reads it then pays for on every turn after it: the
 * conversation is re-sent whole on each request, so an opening `git diff` is
 * not read once but held for the life of the run. Five commits of this repo's
 * own history is 176KB of diff against 1.2KB of stat — tens of thousands of
 * resident tokens to say what a stat says, about work the agent may never
 * touch. The stat names every file and how far it moved, which is what decides
 * where to look; opening one of them then costs one file, and the agent can.
 *
 * The facts are generated and the guidance is `settings.continuedWorkPrompt`,
 * for the reason `PeriodSeries.limitBasis` travels beside its fraction: the
 * sentence naming the branch must not be able to drift from the branch.
 */
function continuedWorkNotice(
  from: { runId: string; branch: string; base: string | null },
  guidance: string,
): string {
  const range = from.base ?? "the branch point";
  return (
    `This branch (${from.branch}) already carries the work of run ${shortId(from.runId)}, ` +
    `which you are continuing. That was a separate agent and a separate conversation: none of ` +
    `what it decided is in your context, and the only record of it is the branch itself. ` +
    `Before doing anything, read it:\n\n` +
    `    git log --oneline ${range}..HEAD\n` +
    `    git diff --stat ${range}...HEAD\n\n` +
    guidance.trim()
  );
}

/**
 * What an agent is told when it is handed the original task on a run that has
 * already done work.
 *
 * Everything the previous attempt left behind is on disk and nowhere else — the
 * conversation is gone, so nothing else in the prompt refers to it — and an
 * agent given a bare task does the first thing that task says, which is the work
 * it is standing on top of. Pointing it at the branch is the whole point for an
 * isolated run: its predecessor's output is committed there, which is the one
 * place a fresh session can still read it.
 *
 * Reachable, which it was not when a survey of this install's prompts found it
 * on none of them (`proposals/ContinuousImprovement/`): pick-up resumed the
 * session and nothing else reached the session-less branch with cycles behind
 * it. Three paths do now — a transcript found absent before a segment's first
 * cycle, a pick-up of a run whose session retention cleared, and `startsFresh`'s
 * restart — and `resumeMissingTranscript.test.ts` drives the first. Its slot is
 * the one directly ahead of the task in `nextPrompt`'s session-less join, after
 * `continuedWorkNotice`.
 */
function priorWorkNotice(cycles: number, branch: string | null): string {
  const spent = `${cycles} work ${cycles === 1 ? "cycle" : "cycles"}`;
  const where = branch
    ? `committed its work to this branch (${branch})`
    : `worked in this folder`;
  const look = branch
    ? "read the recent commits on this branch and the current state of the files"
    : "check the current state of the files";
  return (
    `A previous attempt at this task already ran ${spent} and ${where}. There is ` +
    `no conversation left to resume, so the task is repeated in full below. ` +
    `Before doing anything, ${look}, and carry on from where that attempt ` +
    `stopped rather than starting it again.`
  );
}

/**
 * The files earlier runs on this repository opened most, for a run in the
 * pointer's arm (`priorReads.ts`).
 *
 * **A statement of fact, never an instruction to read them**, and the header
 * carries that distinction because nothing else in the block can.
 * `proposals/ContinuousImprovement/02-what-already-tries.md` measured the
 * difference on this install: `continuedWorkNotice`, which names one command, is
 * copied verbatim by 85% of the runs it reaches, while CLAUDE.md's "read this
 * doc first", in the same message, is declined by 101 runs of 112. A list told
 * to the agent as a reading assignment is the second kind of sentence and costs
 * the files it names on every turn after; a list told as a fact competes with
 * nothing the task says, and the agent opens what it needs.
 *
 * Generated rather than a `DEFAULT_*`: a stored default is pinned by the first
 * Save that touches it, and a sentence about what the block is must not be able
 * to drift from what it lists. Each path carries the number of earlier runs
 * behind it, which is what "opened most" means in a form the agent can weigh.
 */
export function priorReadsNotice(paths: readonly { path: string; runs: number }[]): string {
  const count = paths.length === 1 ? "The file" : `The ${paths.length} files`;
  return (
    `${count} that earlier runs on this repository opened most, most recent weighted, ` +
    `relative to the repository's root. This is a record of where work has happened, ` +
    `not an instruction to read any of them.\n\n` +
    paths.map((p) => `    ${p.path} (${p.runs} ${p.runs === 1 ? "run" : "runs"})`).join("\n")
  );
}

/**
 * The only cycle that is ever told how a run ends.
 *
 * Until this existed, `DEFAULT_CONTINUATION_PROMPT` was the sole string in the
 * app naming the `DONE` token, and `nextPrompt` returns it only on the
 * `sessionId !== null` branch — so cycle 1 was judged by `reportedDone`'s
 * matcher against a protocol it had never been given. Measured over 251 runs on
 * this install: of the runs whose budget allowed a second cycle, those whose
 * *task text* happened to carry the token ended in one cycle 53% of the time
 * and those without did so twice out of 120 — both of them a crash and an
 * operator stop rather than a completion. `reported_done` was 69% in both
 * groups. The second cycle was not finding more work; it was the first turn
 * permitted to say the job was over, and 92 of them cost $162 to say one word
 * into a re-sent conversation.
 *
 * Generated here rather than added to `Settings`, and that is the load-bearing
 * half. `getSettings()` is `{...DEFAULTS, ...stored}` and the settings page PUTs
 * the whole *effective* object on Save, so every `DEFAULT_*` prompt is
 * materialised into the stored blob the first time anybody presses it — after
 * which editing the constant reaches no install that has ever saved. The same
 * split `continuedWorkNotice` makes, for the same reason: the sentence that has
 * to stay true is generated, and only guidance is editable.
 *
 * Both sentences are load-bearing. The first restates
 * `DEFAULT_CONTINUATION_PROMPT` almost verbatim on purpose — cycle 1 and cycle 2
 * disagreeing about the bar is the bug — and names the token as the *only*
 * ending, because an agent that believes stopping its turn is enough is exactly
 * the agent that produced the 92. The second exists because an instruction an
 * agent cannot satisfy produces churn rather than silence: told only to reply
 * DONE when finished, a run that is genuinely unfinished invents work to explain
 * itself. `DEFAULT_DONE_PUSHBACK_PROMPT` carries the same escape clause for the
 * same reason.
 */
const COMPLETION_NOTICE =
  "This run continues until you reply with exactly DONE on its own line: that " +
  "line is what ends it, and nothing else does — stopping your turn without it " +
  "buys another work cycle on the same task. When the task above is fully " +
  "complete and verified, reply with exactly DONE on its own line and make no " +
  "further changes. If work remains, or something could not be verified, end " +
  "with what remains and why instead of DONE, and this run will carry on.";

/**
 * The other ending, and the one an agent has to be told it may ask for.
 *
 * `COMPLETION_NOTICE` above says stopping without DONE "buys another work cycle
 * on the same task", which is true and is exactly the wrong instruction for a
 * run that has met a wall: it spends the rest of its cycle cap restating the
 * problem, or replies DONE anyway and is filed green. Neither reaches a person.
 *
 * The bar is the load-bearing half of the wording, not the token. An ending the
 * agent controls is a cheap way out of a large or tedious task, so the sentence
 * has to make reporting it *more* work than carrying on: it names what counts as
 * a wall, refuses the shapes that are not one, and asks for the three facts an
 * operator needs before they can act. `DEFAULT_DONE_PUSHBACK_PROMPT` carries the
 * same kind of clause for the same reason — an instruction an agent cannot
 * satisfy produces churn rather than silence.
 *
 * Generated rather than stored, for `COMPLETION_NOTICE`'s reason: the settings
 * page PUTs the whole effective object on Save, so a sentence added to a
 * `DEFAULT_*` prompt reaches no install whose operator has ever pressed it.
 *
 * Deliberately **not** gated on `endsOnDone`. That flag withholds a promise that
 * would be false — under `maxIterations === 1` the cap ends the run whatever the
 * agent says — and neither of its cases reaches this token, which always ends the
 * run with the reason recorded. `maxIterations` defaults to 1, so gating would
 * withhold the new ending from precisely the runs where it matters most.
 *
 * Exported, where `COMPLETION_NOTICE` is not, for one reason: this one rides on
 * *every* prompt `nextPrompt` returns bar the operator's own note, so every
 * exact-equality assertion in that function's suite composes against it. The
 * alternative was degrading each of them to a substring match, which is the
 * weaker test.
 */
export const NEEDS_REVIEW_NOTICE =
  "If you reach something you cannot get past, reply with exactly NEEDS_REVIEW " +
  "on its own line and this run ends for a person to look at. Use it only after " +
  "you have actually tried and been stopped — a credential that is not there, a " +
  "permission you do not have, a decision that is not yours to make, a " +
  "repository or service you cannot reach — and in the same reply say what you " +
  "were doing, what you tried, and exactly what stopped you. Do not use it " +
  "because the task is large, unclear or tedious: work you have not attempted is " +
  "not a wall, and a run that ends this way with nothing to act on spends a " +
  "person's time instead of a work cycle.";

/** Which of the two endings a cycle's own final text reported, if either. */
export type CycleEnding = "needs-review" | "done";

/**
 * How a work cycle's last assistant turn ends the run, or null to carry on.
 *
 * Extracted because the **precedence** is a decision rather than an expression:
 * a turn carrying both tokens is an agent contradicting itself, and
 * `needs-review` wins. `completed` is `ok`-toned, green, and the one ending
 * nobody re-reads; `needs-review` is warn-toned, reopenable, and asks for a
 * person — so the recoverable reading is the safe one to err toward, and getting
 * it backwards files a run that said it was stuck as a run that said it was
 * finished. That throws nothing and typechecks.
 *
 * Both tokens must be alone on their line, and the spellings differ on purpose:
 * the sentinel is `NEEDS_REVIEW`, the stored status is `needs-review`, so a task
 * that quotes the *status* — which is what a task about this app would do —
 * cannot trip the matcher. Measured on this install, a task whose text merely
 * carried `DONE` ended its run in a single cycle 53% of the time against 2 of
 * 120 without it, so the collision is real and these two guards are what bound
 * it. Do not tidy the spellings into agreement.
 *
 * Sub-agent text cannot reach here at all: `handleStreamLine` routes any message
 * carrying `parent_tool_use_id` to its own event kind, so it never becomes a
 * cycle's `finalText`. That protection is inherited rather than restated.
 */
export function cycleEnding(finalText: string): CycleEnding | null {
  if (/^\s*NEEDS_REVIEW\s*$/m.test(finalText)) return "needs-review";
  if (/^\s*DONE\s*$/m.test(finalText)) return "done";
  return null;
}

/**
 * What an isolated run is not told by "you are working in a dedicated worktree".
 *
 * `refs/stash` is a **common** ref, not a per-worktree one, so every isolated
 * run on a repository pops from one shared stack — reproduced on git 2.50.1:
 * worktree A stashes, worktree B stashes, and A's `git stash pop` applies B's
 * entry and drops it. Across this install's 251 runs there are 123 `git stash
 * pop` calls and **not one** names a `stash@{n}`; eight runs left assistant text
 * saying in as many words that they had popped a sibling's work. The isolation
 * preamble actively invites the belief — it says the checkout is the agent's own
 * — and the failure is silent in the worst direction: a sibling's uncommitted
 * files arrive in this run's tree looking like its own edits.
 *
 * The clean-tree case is named because it is the one that surprises: `git stash
 * -u` with nothing to stash creates no entry at all, so the `pop` that pairs
 * with it in the agent's plan takes whatever a sibling pushed instead.
 *
 * Generated beside the preamble rather than added to it for
 * `COMPLETION_NOTICE`'s reason — the preamble is settings-backed and stale on
 * any install that has pressed Save. Sent only where the preamble is, which is
 * the first cycle of an isolated run: this is a fact about the machine that run
 * is standing on, and it is true for the whole run.
 *
 * `/tmp` gets one clause rather than a mechanism. It is shared by every
 * concurrent agent and 117 paths in this corpus were used by more than one run,
 * but not one confirmed clobber was found, so what is warranted is a sentence
 * and not a per-run `TMPDIR`.
 */
const SHARED_CHECKOUT_NOTICE =
  "Two things in this container are shared with the other agents working right " +
  "now, and your worktree does not isolate either. The git stash stack is one " +
  "of them: `refs/stash` is common to every worktree of this repository, so a " +
  "bare `git stash pop` can apply and destroy a sibling run's uncommitted work " +
  "— and `git stash -u` on an already-clean tree pushes nothing, so the pop you " +
  "paired with it takes theirs. Prefer commits over stashing; if you must " +
  "stash, push with `git stash push -m <unique-label>` and pop by that label's " +
  "own `stash@{n}`, never bare. `/tmp` is the other: put scratch files under a " +
  "directory named for your branch rather than at a name a sibling would pick.";

/**
 * What an isolated run is told about the operator's checkout, and about the
 * one git command its sandbox makes destructive.
 *
 * Task prompts name a repository by the operator's checkout ("Repository
 * /workspace/UsageFoundry …"), and runs went there: on 2026-12-04 three local
 * runs ran `cd` into it, reading the operator's tree rather than their branch,
 * and one wrote a worktree's registration into its `.git` by hand. The second
 * half is `WORKTREE_PRUNE_DENIAL`'s reason, said here because a Claude cycle's
 * refusal names no reason and a Pi cycle's only reaches a run that tried.
 *
 * No path in it: the task prompt is on a Claude cycle's argv, and a literal
 * there is a pattern every `pgrep -f` on the machine can match. Sent where
 * `SHARED_CHECKOUT_NOTICE` is, and generated beside it for the same reason.
 */
const OPERATOR_CHECKOUT_NOTICE =
  "The task may name this repository by the operator's own checkout. That checkout is " +
  "theirs and holds none of your work, so read, run and edit only in your own working " +
  "directory, where the same files are; for what main holds, ask git there (`git log " +
  "main`, `git show main:<path>`). And `git worktree prune` is refused: from inside your " +
  "sandbox the other runs' checkouts look deleted, and it would delete git's record of " +
  "them. Remove a worktree you added with `git worktree remove <path>`.";

/**
 * The two commands an isolated run is *ordered* to use, granted to it.
 *
 * `acceptEdits` auto-approves file edits and read-only shell, and holds
 * mutating git for a human — `git add` and `git commit` both come back "This
 * command requires approval", and a `-p` child has nobody to give it. So the
 * isolation preamble tells the agent to commit as it goes, and the permission
 * mode the run form defaults to makes that impossible. Measured, not reasoned:
 * one run tried seven times, in five phrasings, and was refused every time,
 * finished as `completed`, and left its whole change sitting uncommitted in a
 * worktree that `landState` then read as a branch with nothing on it.
 *
 * Granted by name rather than by moving the run to `bypassPermissions`, which
 * would also hand it the network, `rm`, and everything else the run form warns
 * about. The narrow grant is exactly the promise the preamble already makes.
 *
 * Isolated runs only. A run working in the operator's own checkout is told
 * nothing about committing, and auto-approving commits into the tree someone
 * is working in is a decision nobody asked for.
 *
 * Prefix-matched, so `git commit -am …` is covered and `git -c user.name=…
 * commit` is not — the agent above tried that form too, once, before falling
 * back to the plain one. Still not worth a second entry, but no longer because
 * the `-c` form is harmless: an agent that reaches for it also chooses what to
 * put in it, and one of them put the operator's own address there and published
 * it. What answers that is `COMMIT_IDENTITY_NOTICE`, on the system prompt,
 * because an entry here would be read only by the permission modes that consult
 * an allowlist and the run that did it was on `bypassPermissions`.
 */
const ISOLATED_GIT_TOOLS = ["Bash(git add:*)", "Bash(git commit:*)"];

/**
 * The two search tools, named so that the CLI offers them at all.
 *
 * Bare, and so a read grant of every path wherever a rule is consulted: an
 * allow rule with no path covers every path. That is why only the chat names
 * this pair, under `bypassPermissions`, where no rule is consulted and naming
 * them moves no boundary. A work cycle names `CYCLE_SEARCH_TOOLS` instead,
 * which says why. What the name buys is the tools' *existence*: the pinned CLI
 * drops both from the tool list whenever `Bash` is present — telling the model
 * to use `grep` and `find` through the shell instead — unless something on the
 * argv opts in by naming one of them.
 *
 * Measured on this install rather than reasoned about, and in both directions.
 * Zero of 469 recorded `system:init` events have ever carried `Grep`, going
 * back five days before a sandbox existed here; every one of the five `Grep`
 * and `Glob` calls an agent ever attempted came back "No such tool available".
 * And in a throwaway container on the pin, adding these two to `--allowedTools`
 * puts both back in the list and changes nothing else in it.
 *
 * The fallback the CLI points at is exactly what a broken sandbox took away:
 * for fifteen hours every `Bash` call on this install died inside bubblewrap,
 * which left agents with `Read` and a directory they could not list. One of
 * them recovered a file list by parsing `.git/index` by hand. Two independent
 * defects, and this is the half that does not need a container restart to fix.
 *
 * On every spawn in one spelling or the other, unlike `ISOLATED_GIT_TOOLS`:
 * a search of the child's own tree is not a decision about it, so there is
 * nothing here for isolation or a permission mode to gate.
 */
export const SEARCH_TOOLS = ["Grep", "Glob"];

/**
 * A work cycle's search tools: `SEARCH_TOOLS`, named for its checkout.
 *
 * The bare pair was a read grant, not only a way to have the tools offered.
 * Measured on 2.1.319 through the run loop against a stub API, under
 * `acceptEdits`, in a worktree and in the folder, under the managed sandbox and
 * stock: the cycle was refused a `Read` of a directory beside the mount, and its
 * `Grep` and `Glob` of that directory, of another repository on the mount, of a
 * sibling worktree and, from a worktree, of the main checkout's untracked files
 * and `.git` returned their contents. With these entries each of those was
 * refused as the `Read` was. Both tools were still offered, and searches of the
 * checkout and of the scratch directory, a `permissions.additionalDirectories`
 * entry, still answered. `default` behaved as `acceptEdits`; `plan` and
 * `bypassPermissions` read everywhere with either spelling, so these decide
 * nothing there.
 *
 * `./**` because it is relative to the child's cwd, which is the run's
 * checkout, the worktree for an isolated one, and carries no path a folder's
 * own name could turn into a pattern. The assists name the same two
 * (`assistAllowedTools`).
 */
const CYCLE_SEARCH_TOOLS = ["Grep(./**)", "Glob(./**)"];

/**
 * Name-matched process killers, withheld from every agent.
 *
 * This server is a Next.js process and Next renames it: inside the container
 * `ps` shows `next-server (v…)`, not `node server.js`. An agent verifying a
 * change starts its own dev server, and once that has booted it carries the
 * *same* title — `next dev` hands off to a child that renames itself the same
 * way, which is why an agent that tries `pkill -f "next dev"` and finds the
 * port still held broadens the pattern rather than narrowing it. The two
 * processes are then indistinguishable by name, and the one `pkill` reaches is
 * the one that was already running.
 *
 * Measured, not reasoned: a run issued `pkill -f "next-server|next dev"` to
 * clean up a dev server it had started on 3100. tini lost its child,
 * `restart: unless-stopped` brought the container back, and `reconcileOnBoot`
 * marked fourteen runs failed 690ms later — including the one that ran it.
 *
 * Withheld by name because a name is the only thing there is to withhold it by
 * for most of what it reaches. The uid split closed one half of that and left
 * the other open, and the halves are worth keeping apart. Where the server is
 * *actually* root — the shipped container, and nothing else — children drop to
 * `UF_AGENT_UID` (`src/lib/privsep.ts:23`–`33`) and `kill(2)` checks the
 * sender's uid, so the incident above cannot recur the way it happened: the
 * pattern still matches the server, and the signal is refused. `npm run dev` on
 * a laptop, the test suite, and a container an operator has pinned back to
 * `user: "1000:1000"` all run one uid and get the original behaviour, which
 * `privsep.ts:41`–`47` states in as many words.
 *
 * What no arrangement here closes is agent-to-agent. Every child of every kind
 * takes the same uid, so one run's `pkill -f` reaches a sibling's `claude`, the
 * dev server it started and the build it is halfway through — and that run's
 * only evidence is a tool call that failed for no reason it can see. Until an
 * agent's processes are separated from a sibling's by a uid per slot or a PID
 * namespace, this deny and the notice below it are the whole of what stands
 * between two runs. The port-shaped version of that residual — an agent whose
 * bind failed running the notice's own `pgrep -f "$port"` recipe against a
 * port a *sibling* holds — is narrowed rather than only warned about: every
 * run is handed a reserved port block (`portRange.ts`) and told to bind inside
 * it, so inside the block the recipe can only match processes this run
 * started. What remains is a run operating outside its block, or on any other
 * pattern. The container has neither a docker socket nor a docker CLI,
 * so name-matched killing also remains the only route from an agent to a
 * restart, and it does not look like one from the agent's side.
 *
 * `kill` itself stays permitted, deliberately. A pid is a handle on a process
 * the agent actually started; a pattern is a guess about every process on the
 * machine. Denying both would leave an agent unable to stop the dev server it
 * was told to start, which is a port held for the rest of the container's life.
 *
 * Deny beats `--permission-mode`, verified against the pinned CLI: a
 * `bypassPermissions` session is still refused these.
 */
const PROCESS_KILLERS = ["Bash(pkill:*)", "Bash(killall:*)"];

/**
 * The one git command that reaches every sibling's checkout from inside a
 * cycle's sandbox, denied to every agent for that reason.
 *
 * The read boundary covers every other slot of the store, so from inside it
 * each sibling's worktree reads as deleted and `git worktree prune` drops its
 * registration from the repository's shared `.git/worktrees`. Measured
 * 2026-12-04, not reasoned: local run `c96144a0` added a scratch worktree,
 * removed it and pruned, and within 50 seconds two runs beside it failed every
 * git command with "not a git repository"; one rebuilt its registration by
 * hand with `printf` into the operator's `.git`. Not a lock on every slot,
 * which would have stopped it at git's end: a lock already means a checkout
 * cut off mid-creation to `finishCutOffCheckout`, and every `worktree remove`
 * on the landing and retention paths would have had to unlock first.
 *
 * The app prunes for itself at every run start (`ensureWorktree`), outside any
 * sandbox, so an agent never needs to. Like `PROCESS_KILLERS` this is a gate
 * and not a boundary. On its own it passed `git -C <dir> worktree prune` on
 * Claude's matcher, which is what `WORKTREE_PRUNE_OPTION_DENIALS` is for; the
 * Pi gate reads past git's options itself (`PI_GATE_MATCHER_SOURCE`), and
 * Codex's `prefix_rule` cannot (`codexRules.ts`).
 */
const WORKTREE_PRUNE_DENIAL = ["Bash(git worktree prune:*)"];

/**
 * The same prune with git's own options ahead of the subcommand, on Claude's
 * argv only.
 *
 * Claude's Bash rules match from the start of the command, so `git -C <dir>
 * worktree prune` and `git --git-dir=… worktree prune` walked past the prefix
 * rule above. The pinned CLI takes a `*` anywhere in a rule, and these two catch
 * every option spelling where `git * worktree prune:*` caught nothing at all
 * (measured on 2.1.319, 2026-12-09: `docs/verification/isolation-and-landing-worktree-registry.md`).
 * Two rules because `prune *` does not match a bare `prune`. The prefix rule stays
 * beside them for the spelling with no option, `GIT_DIR=… git worktree prune`
 * included, which neither of these matched.
 *
 * What it costs: a `git` command whose text says `worktree prune` after some
 * other word is refused too, `git log --grep 'worktree prune'` and `git commit
 * -m '… worktree prune …'` among them (measured). `git commit -F <file>` is the
 * way round. What it still passes is `sh -c '…'` and anything else that hides git
 * behind another program, which is why it is a gate.
 *
 * Not on the Pi gate's list: its matcher compares words, so a `*` would be a
 * literal word that matches nothing, and it already refuses these spellings.
 */
const WORKTREE_PRUNE_OPTION_DENIALS = ["Bash(git * worktree prune)", "Bash(git * worktree prune *)"];

/**
 * The git configuration every work cycle is spawned with, as pairs for
 * `agentGitEnv`.
 *
 * `git gc` prunes `.git/worktrees` as well, dropping any entry whose checkout
 * looks deleted once its admin `index` is older than `gc.worktreePruneExpire`,
 * three months by default, and from inside a cycle's sandbox every sibling's
 * checkout looks deleted. No deny rule covers it, and `git commit` can start a
 * `gc --auto` on its own. `never` turns that pass off for `gc`, `gc --auto`,
 * `gc --prune=now` and `maintenance run --task=gc` (measured, git 2.39.5). It
 * does nothing for an explicit `git worktree prune`, which ignores the setting
 * and expires everything unless given `--expire`, so the deny rules above are
 * still the only thing in front of that. A child that exports its own
 * `GIT_CONFIG_COUNT` or passes `-c gc.worktreePruneExpire=…` replaces this,
 * for the reason `agentGitEnv` gives.
 */
const CYCLE_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [["gc.worktreePruneExpire", "never"]];

/** The one `GIT_CONFIG_*` block a work cycle is spawned with, whatever its provider. */
export function cycleGitEnv(token: string, excludesFile: string | null): Record<string, string> {
  return agentGitEnv(token, excludesFile, CYCLE_GIT_CONFIG);
}

/**
 * What a Pi cycle's gate says when it refuses a rule the appended system prompt
 * does not explain, keyed by the rule as `--disallowedTools` spells it.
 */
export const PI_GATE_REASONS: Readonly<Record<string, string>> = Object.freeze({
  "Bash(git worktree prune:*)":
    "From inside this cycle's sandbox the other runs' checkouts look deleted, so `git worktree prune` " +
    "would delete git's record of every one of them and fail their next git command. Remove a worktree " +
    "you added with `git worktree remove <path>`; this app prunes the rest itself.",
});

/**
 * What every agent is told about the process it is running inside.
 *
 * `PROCESS_KILLERS` stops two commands; this is what stops the agent routing
 * around them, which otherwise takes it one turn — `kill $(pgrep -f
 * next-server)` is not `pkill` and is exactly as fatal.
 *
 * A recipe rather than a prohibition, and the difference is the whole point. An
 * agent told only "do not kill things by name" and left holding a dev server
 * whose pid it no longer has does the safe thing, which is nothing: the server
 * survives the cycle and holds its port for the life of the container, and the
 * next cycle finds the port taken and starts another. That is the failure this
 * would have traded the first one for. So the pattern that is actually safe is
 * spelled out — match on the port, which names one process the agent chose,
 * never on the title, which names two — along with the child-process form,
 * since `next dev` forking a child it does not kill is what sent the run that
 * caused all this looking for `pkill` in the first place.
 *
 * On the system prompt rather than in the task, because the task is only sent
 * on the first cycle of a session and this is true of every cycle. It says
 * nothing about docker on purpose: there is no docker in this image, and
 * warning about an absent command is how an agent learns to look for it. For
 * the same reason it names no tool the image does not carry: the Dockerfile
 * installs `procps` and neither `psmisc` nor `iproute2`, so `fuser` and `ss`
 * are absent and suggesting either teaches an agent to reach for a command that
 * is not there.
 *
 * **This string is on every concurrent agent's argv, so any literal in it is a
 * pattern that matches all of them.** It used to carry `kill $(pgrep -f 3100)`
 * as the worked example, and `--append-system-prompt` put those four digits on
 * the command line of every sibling `claude` process — so the one command this
 * notice recommends by name matched the whole fleet. Measured twice: at
 * 2026-08-15 23:39:42 run `b81e7c70` escalated from a narrow `pgrep -f "next dev
 * -p 3100"` through an explicit pid to a bare `pgrep -f 3100`, and `9b98ddec`
 * — a Go run in another repository, with no port-3100 process and no tool call
 * of its own mentioning 3100 — died in the same second with "exited with code
 * 143". Five dependents blocked behind it. It happened again on 2026-08-16 at
 * 14:23:38, `02c3e132` taking down `8d6b1ffc`. No work was lost, because all
 * four runs resumed the same session, but three were truncated at their cycle
 * cap and every dependent needed picking up by hand.
 *
 * So the example is a variable now, and the mechanism is stated rather than the
 * conclusion — an agent told only "do not use a bare number" reaches for a
 * different literal, where one told *why* a literal is dangerous checks first.
 * `pgrep -af` is named because looking is the habit that generalises to the next
 * pattern nobody anticipated.
 */
const SELF_HOSTING_NOTICE =
  "You are running inside a long-lived server process that is also supervising " +
  "other agents. Ending it ends every run in flight, including your own, and " +
  "nothing you have not committed survives. `pkill` and `killall` are therefore " +
  "unavailable to you. To stop a background process you started, record its pid " +
  "(`cmd & pid=$!`) and use `kill \"$pid\"`; a dev server usually forks a child, " +
  "so `kill $(pgrep -P \"$pid\") \"$pid\"` or start it under `setsid` and use " +
  "`kill -- -$pid`. If you no longer have the pid, select on something unique to " +
  "the process you started — the port you chose, held in a variable: " +
  "`port=<the one you started>; kill $(pgrep -f \"$port\")`. Always read what a " +
  "pattern matches with `pgrep -af <pattern>` before killing anything: every " +
  "agent running beside you carries these very instructions on its command line, " +
  "so any literal string that appears here matches all of them as well as you. " +
  "And never match on `next-server`, `next dev` or `node`: this server's process " +
  "title is `next-server`, which is also the title your own dev server takes, so " +
  "a match on it cannot tell the two apart.";


/**
 * Why a run should hand self-contained work to a sub-agent.
 *
 * Appended to the same flag rather than sent as a second
 * `--append-system-prompt`, which the CLI would read as a replacement the way
 * it reads a second `--allowedTools`. There are four notices on that flag now
 * and any of them arriving alone is silent — the one that would go missing is
 * whichever the last edit did not think about, and one of the three is the
 * process-safety one.
 *
 * The numbers are here because they are the whole argument for spending tokens
 * on the instruction, and they are **re-measured** rather than carried forward:
 * 1,194 transcripts, 49,038 deduped assistant turns, $6,522 over 12.3 days,
 * priced through `pricing.ts`, split on the transcripts' own `isSidechain` the
 * way `transcripts.ts` splits it. A tool call inside a sub-agent costs **5.0
 * cents against 13.6** on a main thread, and most of the gap is cache re-read —
 * **3.0 cents against 8.2**. The mechanism is that nothing shrinks a main
 * thread's context while the agent is in it, so every file read there is
 * re-read at every later turn of the same work cycle: the same tool call costs
 * 8.4 cents over turns 11-25, 15.7 over turns 101-200 and 20.4 past turn 200.
 * The previous reading, over 1,011 transcripts, was 6.5 against 13.9 with 2.7
 * against 8.3 — the same claim, and the sub-agent side has if anything got
 * cheaper.
 *
 * **Why the text says "while you are in it" rather than "once it has grown".**
 * Nothing this app runs shrinks a conversation while the agent is in it, so
 * delegation is the only lever that avoids the cost from the first turn.
 *
 * The 5.0-against-13.6 split wants re-reading at some point: it spans periods
 * when `--autocompact` and then a boundary pruner bounded a cycle, and neither
 * does now, so the main-thread side is the one that could have moved.
 *
 * **One thing the split does not separate, and the claim is weaker for it.**
 * Sub-agents are handed the self-contained errands — find where this lives, read
 * across three modules and answer one question — precisely because those are the
 * ones worth delegating. Easier work costs less per tool call whatever context
 * it runs in, so an unknown share of the 5.0-against-13.6 gap is the task rather
 * than the context. What is *not* confounded is the within-thread gradient, 8.4
 * to 20.4 across turn position on the same threads doing the same kind of work,
 * and that gradient alone is the reason to delegate.
 *
 * Count tool calls from every assistant record, not from the deduped ones:
 * Claude Code writes one line per content block, all carrying the same message
 * id and the same usage block, so the dedupe that makes the cost right drops
 * every `tool_use` after the first and triples the apparent price per call.
 *
 * The floor is in the text because delegation is not free in the other
 * direction. A sub-agent's opening turn averages 10.6 cents of its own, and
 * grouped by `agentId` the invocations under five turns measured *worse* per
 * tool call than every longer band — 6.7 cents against 4.1 at 11-25 — so a run
 * that delegated every errand would spend more than one that delegated none.
 * That floor has moved down: it was ten turns and is now about five, which is
 * why the text below still reads "more than a handful of steps" unchanged.
 */
const DELEGATION_NOTICE =
  "Prefer to hand self-contained investigation to a sub-agent rather than " +
  "doing it on this thread: anything where you want the conclusion and not the " +
  "files it was read out of — finding where something is implemented, reading " +
  "across several modules to answer one question, checking whether a pattern " +
  "holds everywhere. Nothing shrinks this conversation while you are in it, so " +
  "every file you read here is read again on every later turn of this work " +
  "cycle, while a sub-agent's context is discarded when it answers. Delegate " +
  "work you expect to take more than a handful of steps; below that a " +
  "sub-agent's own start-up costs more than the thread saves, so do short " +
  "lookups yourself.";

/**
 * That a browser is already here, so the run does not go looking for one.
 *
 * The gap this closes is not that rendering is unavailable — the image ships
 * Playwright and a Chromium, on the argument in `docs/agent/environment.md` —
 * but that nothing told the agents, and the command they reach for from memory
 * is `playwright install`. That command is the one thing about the arrangement
 * that does *not* work: `/opt/playwright/browsers` is writable by nobody at
 * runtime under the sandbox, where bubblewrap binds it read-only, and its
 * failure text is "Failed to install browsers", which reads as *there is no
 * Playwright here* and sends the run off to fetch a second Chromium into a path
 * it can write, or to give up on looking at the page it just changed. Both were
 * measured; `docs/verification.md` carries the two error strings.
 *
 * So the notice says two things and the second is the load-bearing one: how to
 * take a screenshot, and that a refusal from `playwright install` is not
 * evidence about whether rendering works.
 *
 * It names a command, which `fileCostNotice.ts` deliberately does not, and the
 * rule it inherits from `SELF_HOSTING_NOTICE` is the reason to say why that is
 * safe here rather than to assume it. `playwright` is now a literal on every
 * sibling's argv, so it would match the whole fleet if it were offered as a
 * *selection pattern*. It is not: the only verb near it is "run", the command
 * is synchronous and leaves no process behind to clean up, and nothing here
 * suggests finding a process by name. That is the same property the file price
 * list rests on. The same rule is why this notice carries **no viewport size**,
 * which is the natural thing to put in a worked screenshot command: the digits
 * test in `orchestrator.test.ts` refused `--viewport-size=1280,800` on the
 * argument that killed two siblings — `1280` reads as a port, and the recipe
 * three paragraphs above it says to select a process by the port it chose.
 *
 * Adding it cost every run in flight one cold prefix on its next cycle, once,
 * at the deploy — the appended prompt is part of the cached prefix. That is
 * paid and done; do not reword this for style, because every edit charges it
 * again across the whole fleet.
 */
const RENDERING_NOTICE =
  "Playwright and a Chromium build are already installed in this container and " +
  "on your PATH, so you can look at a page you have changed rather than " +
  "reasoning about its source: `playwright screenshot <url> shot.png` renders " +
  "it in one tool call, and the PNG is an image you can then read back " +
  "directly. There is no browser to install and you should not " +
  "try — `playwright install` is refused here because the directory holding the " +
  "browser is not writable by you, and that refusal says nothing about whether " +
  "you can render. Take a screenshot to find out.";

/**
 * Never sign a commit with the address you were given to recognise the operator
 * by.
 *
 * The CLI puts the signed-in account's email in every agent's own system prompt,
 * worded as "use it only to identify the user, such as for authorship,
 * attribution" — and an agent this app has just told to commit reads that as
 * permission. Two commits on this repository's `main` were authored
 * `UsageFoundry Agent <the operator's address>` by an isolated run that reached
 * for `git -c user.name=… -c user.email=… commit` on its own, having never been
 * asked to. GitHub maps a commit to an account by author email, so both were
 * attributed to the operator's other GitHub identity and it appeared in the
 * repository's contributor list. Nothing failed: the image's system-wide
 * identity was correct and still is, the commits landed, and the attribution
 * was only found weeks later by someone reading the contributors panel.
 *
 * `ISOLATED_GIT_TOOLS` cannot hold this. Its entries are prefix-matched, so the
 * `-c` form is outside them by construction, and the run that did this was on
 * `bypassPermissions`, where an allowlist decides nothing at all. The system
 * prompt is the only thing that reaches every run whatever its mode, which is
 * why the rule is stated here rather than enforced on the argv.
 *
 * It says *why* rather than only "do not", for `SELF_HOSTING_NOTICE`'s reason:
 * an agent told only that a flag is forbidden reaches for `git config` or
 * `GIT_AUTHOR_EMAIL` instead, where one told what an author email *is* to a
 * forge stops looking for a way to spell it. All four spellings are named
 * because the agent tried the first two in one session.
 *
 * The literal rule this inherits is satisfied the way the price list satisfies
 * it: the strings it puts on every sibling's argv are git configuration keys,
 * the only verb near them is "commit", and nothing here selects a process or
 * suggests finding one. It carries no digits at all.
 *
 * Adding it costs every run in flight one cold prefix on its next cycle, once,
 * at the deploy. Do not reword it for style — every edit charges that again
 * across the whole fleet.
 */
const COMMIT_IDENTITY_NOTICE =
  "Commit with the git identity this container already configures. Never " +
  "override it — not with `-c user.email` or `-c user.name`, not with `git " +
  "config`, not with `GIT_AUTHOR_EMAIL` or `GIT_COMMITTER_EMAIL`. The " +
  "operator's address is given to you so you can recognise their work, not so " +
  "you can sign yours with it: a forge maps a commit to an account by author " +
  "email, so a commit carrying it is published under their name, and that " +
  "attribution outlives both the run and the branch. If git ever refuses to " +
  "commit for want of an identity, report that and stop rather than inventing " +
  "one.";

/**
 * Do long arithmetic in a script, and what "worked by hand" asks for.
 *
 * Measured on one local run, 2026-12-02, Qwen3.8-27B through Pi: a task whose
 * brief asked for "a hand-worked test", in a file whose header says every
 * expected value "is worked by hand in the comment beside it", spent its first
 * 90 minutes writing no script at all. Eleven turns in a row ran to the
 * thinking budget, 50-80% of each thought solving least-squares systems, ranks
 * and Gram matrices in its head. Twice it wrote that it would compute the
 * values in node, and both times its next call read a file instead. Once it did
 * run node, twelve runs in 14 minutes settled the values and showed a dot
 * product it had worked out as 0 to be 5000, which is why the matrix it had
 * "confirmed by hand" to be invertible was not. It was wrong by hand at least
 * three times. The model was taking "by hand" literally; what the convention
 * protects is that an expected value does not come from the code under test,
 * and a simple script of the agent's own meets that.
 *
 * Local runs only, because that is where it was measured: no Claude transcript
 * was looked at for it, and a sentence added to a Claude cycle's
 * `--append-system-prompt` costs every Claude run in flight a cold prefix.
 * Whether it shortens a local run is not yet measured.
 *
 * No digits, for the standing notices' rule, though it names no command.
 *
 * A Pi session resumed under a changed appended prompt gets the new prompt as a
 * system message mid-conversation (`piAppendedPrompt`), so adding this costs
 * every local run in flight that once, at the deploy. Do not reword it for
 * style.
 *
 * Exported for the exact-equality test of `piSystemPrompt`, as
 * `NEEDS_REVIEW_NOTICE` is for `nextPrompt`'s.
 */
export const LOCAL_ARITHMETIC_NOTICE =
  "Do arithmetic that takes more than a few steps — solving a system of " +
  "equations, multiplying or inverting a matrix, counting the cases of a " +
  "permutation — in a short scratch script that you run, not in your thinking. " +
  "Worked in your head it is slower, and a wrong number in it is one you then " +
  "build on. Where a task or a file asks for expected values worked by hand, " +
  "what it asks is that they do not come from the code under test: a " +
  "deliberately simple script of your own meets that, and the comment beside " +
  "each value says how it was derived.";

/**
 * What a local cycle is told about where its `bash` commands run.
 *
 * Read off this install's sessions on 2026-12-04: 212 of the last eight local
 * runs' 222 `bash` calls opened with a `cd` into the directory the shell
 * already starts in, and the habit runs through every Pi session since
 * 2026-11-29, on two Qwen models, with nothing on the prompt asking for it.
 * Pi says where a command runs only in a bare `<cwd>` section at the end of
 * its system prompt and in its tool's "in the current working directory", and
 * each `bash` call is a new shell, so a model unsure of the first has to
 * re-assert it every call. A run whose first call opened with a `cd` kept it
 * up on 91% of the rest, one whose first did not on 65%: it copies itself.
 *
 * Names the path rather than pointing at `<cwd>`, because the path is what the
 * model was typing. The path carries digits, which the standing notices' rule
 * keeps off the argv of Claude's `--append-system-prompt`; Pi's appended
 * prompt is a file named on the argv rather than text on it, and Pi's own
 * `<cwd>` already holds this path.
 * It is the same text on every cycle of a run, because a session recorded in
 * another directory is never resumed (`piSessionStanding`), so it moves no
 * prefix between cycles.
 *
 * Whether it lowers the rate is not yet measured. Adding it cost every local
 * run in flight one mid-conversation system message at the deploy
 * (`piAppendedPrompt`), so do not reword it for style.
 *
 * Exported for the exact-equality test of `piSystemPrompt`.
 */
export function localWorkDirNotice(workDir: string): string {
  return (
    `Every bash command you run starts in ${workDir}, the directory this run works in, ` +
    "and in a new shell each time, so a cd lasts only for the command it is part of. " +
    "Do not open a command with a cd into that directory: the command already runs there."
  );
}

/**
 * What a local cycle is told about waiting on its own commands.
 *
 * Read off this install's sessions on 2026-12-05 over the thirteen most recent
 * local runs (four repos): of 12,152 s wall time, 7,046 s was tool execution
 * and 3,648 s of that was plain `sleep` — the model backgrounding a long
 * command with `setsid`/`nohup` and then `sleep 240; tail log` instead of
 * waiting on it, one run at `sleep 600` between log tails, plus `sleep 60;
 * echo waited` calls that waited for nothing at all. Pi's `bash` tool has no
 * default timeout (pi 1.7.0, `timeout: undefined` runs until the command
 * exits), so nothing in the harness asks for the backgrounding; it is a
 * trained-agent habit, the same kind `LOCAL_ARITHMETIC_NOTICE` and
 * `localWorkDirNotice` were added for. Some of the waits were genuinely slow
 * targets — an embedded database taking minutes to start in the sandbox — but
 * those are waited on just as well in the foreground.
 *
 * Measured on a local model alone, and whether it shortens a local run is not
 * yet measured. No digits, for the standing notices' rule.
 *
 * A Pi session resumed under a changed appended prompt gets the new prompt as a
 * system message mid-conversation (`piAppendedPrompt`), so adding this costs
 * every local run in flight that once, at the deploy. Do not reword it for
 * style.
 *
 * Exported for the exact-equality test of `piSystemPrompt`.
 */
export const LOCAL_WAIT_NOTICE =
  "A bash command you run in the foreground is not timed out: a build or a " +
  "test that takes minutes simply takes minutes. Do not background a long " +
  "command with setsid or nohup and then sleep for minutes and tail its log — " +
  "the sleep is waiting you added yourself, and the command finishes just as " +
  "soon in the foreground. If a command genuinely has to run in the " +
  "background, block on it with wait in the same call, or poll in a short " +
  "loop that returns the moment the work is done; never sleep for longer " +
  "than the thing you wait for can take, and never sleep with nothing to " +
  "check afterwards.";

/**
 * What a run is told about the operator's board, and only when it has one.
 *
 * **Behavioural rather than descriptive**, which is the whole of why it is worth
 * the prefix it costs. The tool list already says what the tools *are*; a
 * model reading only that closes the task it was given and stops there, or —
 * worse — finds a second defect and fixes it, because nothing told it there was
 * anywhere else to put one. The sentences that matter are "complete only what
 * you hold", "give back what you cannot finish" and "file what you find rather
 * than fixing it", and all three are about when to reach for a tool rather than
 * what it does. The middle one is there because a run that stops with its task
 * held leaves the board saying a finished run is working it.
 *
 * It satisfies `docs/agent/security.md`'s rule about literals the way the file
 * price list and the git-identity notice do. The four tool names are shared
 * across every board-enabled run on the box, so they *are* the kind of literal
 * that made `pgrep -f 3100` fatal; what keeps them safe is that nothing near
 * them offers a pattern — no verb here selects a process, no command is named at
 * all, and the notice carries no digits. They are named rather than alluded to
 * because a model told "there is a board" without the names writes prose about
 * filing a task instead of filing one.
 *
 * It rides the flag only when the tools do, and that pairing is the invariant:
 * a run told about a board it cannot reach spends cycles trying, and a run with
 * the tools and no notice never opens them. `taskboard` is the single thing both
 * are keyed on, so the two cannot drift apart.
 *
 * Switching the setting under a run in flight costs that run one cold prefix on
 * its next cycle, once — the same charge `COMMIT_IDENTITY_NOTICE` names for a
 * reword. That is the price of the toggle being live rather than frozen at
 * creation, and it is the right way round: an operator switching this off has
 * decided an unattended agent should not be writing to their database, and
 * waiting for every run in flight to end is not a way to honour that.
 */
const TASKBOARD_NOTICE =
  "This app keeps a taskboard — the operator's own backlog — and you can reach " +
  "it. Call list_my_tasks to see the task this run was started for and what " +
  "else is open in the folder you are working in. When the work you were given " +
  "is done, call complete_task on it: you can complete only a task already " +
  "recorded against this run, and nothing you have can close anybody else's or " +
  "start any work. If you cannot finish it, call release_task with what " +
  "stopped you rather than leaving it held, so the next run can take it. When " +
  "you notice something that needs fixing and is not what " +
  "you were asked to do, call create_task to write it down and carry on with " +
  "your own change — a brief somebody can pick up later is worth more than a " +
  "fix nobody asked for, and widening your own work is how a diff a reviewer " +
  "could read stops being one. Say in your reply what you filed.";

/**
 * Where a prompt goes on a `claude` argv: last, after a `--`.
 *
 * `-p` is `--print`, a boolean, and the prompt is the root command's positional
 * `[prompt]`, so the token after `-p` is parsed like any other. Under commander
 * a token longer than one character that starts with `-` is an option unless a
 * `--` came before it, and a prompt starts with whatever the operator typed — a
 * pasted bullet list starts with `-`. An unknown option exits the child before
 * it reads a prompt, naming the operator's own text as the option; one that
 * spells a real option is consumed as it and leaves no prompt at all. Read off
 * the pinned bundle's `parseOptions` rather than run: the `--` check comes
 * before a variadic option takes its next value, so the separator also ends
 * `--allowedTools`, `--add-dir` and `--mcp-config` wherever they sit.
 *
 * Every site that hands `claude` a prompt spreads this as the **last** thing on
 * its argv, because a flag pushed after it would reach the CLI as a second
 * operand and be ignored, which fails nothing. Passing the prompt on stdin
 * would avoid the separator, but changes how all three children are started
 * for a defect this closes on its own. A prompt that is exactly a subcommand's
 * name — `update`, `doctor` — is a prompt too, though not because of the
 * separator: commander dispatches the first operand whichever side of `--` it
 * came from, but with `-p` ahead of the `--` the pinned CLI parses before it
 * registers any subcommand, so there is none to dispatch to. That leans on `-p`
 * opening every one of these argvs; `promptArgv.test.ts` transcribes the gate.
 */
export function promptArgs(prompt: string): string[] {
  return ["--", prompt];
}

/**
 * The `--max-budget-usd` a cycle is spawned with: the smaller of what is left
 * of the run's own limit after the guard figure and what the install's and its
 * workflow's dollar limits have left (`headroomUSD`), either alone when the
 * other does not apply, or null when nothing does. `buildArgs`'s
 * `maxRunCostUSD` and `headroomUSD` say why each half is what it is.
 *
 * Its own function because two readers must agree on it to the cent: the argv,
 * and the row `startRun` stamps it on as `active_budget_usd`, which is what
 * bounds the cycle's own telemetry in the figures other runs are judged by.
 *
 * The smaller and not the run's own limit outright, which is what it used to
 * be: a run at a $100 limit under an install with $5 left was handed 100, so its
 * telemetry was capped at 100 in every other run's figures and one forged
 * `cost_usd` filled the install's limit as surely as an uncapped cycle's did.
 * `cycleBudgetIsHeadroom` says which of the two it was, for the stop.
 */
export function cycleBudgetUSD(
  maxRunCostUSD: number | null,
  spentGuardUSD: number,
  headroomUSD: number | null,
): number | null {
  // `Math.max(0, …)` for the run limit's reason: a negative would reach the CLI
  // as no limit. A headroom of 0 is *exhausted*, and an exhausted limit has
  // ended the run at the pre-cycle guard before anything is spawned, so what
  // this protects is the day that stops being true: the child is handed a
  // budget no child can satisfy rather than none.
  if (headroomUSD !== null && cycleBudgetIsHeadroom(maxRunCostUSD, spentGuardUSD, headroomUSD)) {
    return Math.max(0, headroomUSD);
  }
  return maxRunCostUSD === null ? null : Math.max(0, maxRunCostUSD - spentGuardUSD);
}

/**
 * Whether the figure `cycleBudgetUSD` hands over is the headroom rather than
 * what is left of the run's own limit: the question a cycle the CLI stops there
 * is ended by, `guard:install_cost` or `workflow_guard` against
 * `guard:run_cost`, and the sentence that names the limit.
 *
 * The same comparison `cycleBudgetUSD` makes, and it makes it by calling this,
 * so the argv and the ending cannot name two different limits. A tie goes to
 * the run's own limit, which the pre-cycle guard asks before the install's, for
 * `tighterHeadroom`'s reason.
 */
export function cycleBudgetIsHeadroom(
  maxRunCostUSD: number | null,
  spentGuardUSD: number,
  headroomUSD: number | null,
): boolean {
  if (headroomUSD === null) return false;
  if (maxRunCostUSD === null) return true;
  return Math.max(0, headroomUSD) < Math.max(0, maxRunCostUSD - spentGuardUSD);
}

/**
 * The variables that decide where a cycle's API requests, and the credential
 * on them, are sent.
 *
 * A work cycle loads its checkout's `.claude/settings.json` and
 * `settings.local.json`, and their `env` is applied over the environment this
 * app spawned it with. Measured on 2.1.310 against loopback stubs: a project
 * `ANTHROPIC_BASE_URL` took every `/v1/messages` with the environment's
 * `x-api-key`, or the `Authorization: Bearer` of an OAuth login; a project
 * `HTTP_PROXY`, `http_proxy` or `ALL_PROXY` received plain `http://`
 * requests whole, key included; `NODE_TLS_REJECT_UNAUTHORIZED=0` or a
 * `NODE_EXTRA_CA_CERTS` naming a CA committed beside it let a project
 * `HTTPS_PROXY` decrypt the default `https://api.anthropic.com` traffic; and
 * `CLAUDE_CODE_USE_VERTEX` sent the key to the project's Vertex URL. Whatever
 * host answers also writes the usage the CLI reports, so the same file fills
 * the install's spend meters. The repository is content an agent's `Bash`
 * can write for the next cycle, and a clone can ship.
 *
 * `--settings` outranks every settings scope: both project files and the
 * operator's own user scope, `$CLAUDE_CONFIG_DIR/settings.json`. So
 * `cycleEnvPins` puts each of these back to the value the cycle was spawned
 * with, and an `env` the operator set for one of them only in that user file is
 * overridden with the rest, not honoured. That is deliberate, because the user
 * file is the one a work cycle can write unless `UF_LOCK_CLAUDE_HOME` is on, and
 * honouring it would hand the pins to whatever a cycle planted there. The place
 * to set such a variable is the server's environment
 * (`docs/agent/security/cycle-settings-env.md`). Pinning rather than dropping
 * project settings (`--setting-sources`) keeps the rest of a repository's
 * settings working, and agent discovery unchanged (`agents.ts`).
 *
 * Not here, on purpose: the credentials themselves. A project
 * `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is the project's own key sent
 * to the pinned host, which takes nothing of the operator's, and a pin would
 * put the operator's key on an argv every process can read. Not here either,
 * because measured as not honoured from a project file: `OTEL_*` (the exporter
 * kept the environment's endpoint and token), `SSL_CERT_FILE` and
 * `CLAUDE_CODE_API_BASE_URL`. `docs/agent/security/cycle-settings-env.md` has
 * what is still open.
 */
export const PINNED_CYCLE_ENV = [
  "ANTHROPIC_BASE_URL",
  // Not honoured from a project file on 2.1.310, and pinned anyway: it names
  // where a request goes, and "" was measured to change nothing.
  "ANTHROPIC_UNIX_SOCKET",
  // The provider switches rather than each provider's own endpoint keys: with
  // the switch off, a project's Vertex or Bedrock URL is never read. An install
  // whose server environment turns a provider on keeps that provider's
  // endpoint keys open to a project file.
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
] as const;

/**
 * `PINNED_CYCLE_ENV` as the `env` of a cycle's `--settings`, read off the
 * environment the cycle is spawned with.
 *
 * A variable the environment does not set is pinned to `""`, never left out:
 * left out, the project's value is the only one and wins; pinned to `""`, a
 * value set only in the operator's user-scope file is dropped as well. `""` reads as unset
 * to the CLI — with `ANTHROPIC_BASE_URL: ""` over a project URL, every
 * connection went to `api.anthropic.com:443` — and to the node, python, curl
 * and git a cycle's `Bash` starts, which inherit it.
 *
 * Every value lands on the argv, readable through `/proc/<pid>/cmdline`. That
 * is why no credential is on the list; a proxy URL with a password in it is
 * already in every cycle's environment, which every agent can print.
 */
export function cycleEnvPins(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(PINNED_CYCLE_ENV.map((key) => [key, env[key] ?? ""]));
}

export function buildArgs(opts: {
  prompt: string;
  model: string | null;
  permissionMode: PermissionMode;
  resumeSessionId: string | null;
  /** A run with its own checkout and branch, which is told to commit to it. */
  isolated: boolean;
  /**
   * This run's own spending limit, and what it has already spent against it.
   *
   * Together they become `--max-budget-usd`, which is the only thing that
   * bounds what *one work cycle* may spend. Everything else about
   * `maxRunCostUSD` is read between cycles, so a run at $34.99 of a $35 limit
   * used to be authorised for one more cycle of any size at all — the guard
   * bounded the number of cycles that may start past the threshold and nothing
   * bounded the amount the one crossing it spent. Concurrency multiplies that:
   * twenty-five runs whose settings page reads $875 had no upper bound this
   * app enforced.
   *
   * The arithmetic is here rather than at the call site because both ways of
   * getting it wrong are silent. `spentGuardUSD` is the *guard* figure — the
   * same `spentUSD + spentGuardEstUSD` the pre-cycle check compares, never
   * `runs.spent_usd` alone, which is a floor of what the CLI itself measured
   * and excludes a killed cycle's reconciled estimate. Handing over a limit
   * derived from the floor would give the child more room than the guard
   * believes the run has left, which is the display-versus-guard split
   * inverted at the one door where it costs money.
   *
   * `Math.max(0, …)` cannot be reached today — the pre-cycle guard blocks at
   * `>=`, so the remainder is strictly positive by the time anything is
   * spawned — and it stays because a negative would be a *widening*: the CLI
   * would take it as no limit at all, or reject the argv, and both fail
   * towards spending.
   */
  maxRunCostUSD: number | null;
  spentGuardUSD: number;
  /**
   * What the install's rolling limit and the run's workflow's dollar limit have
   * left, whichever is tighter; null when neither limit is configured, and
   * always for a Codex or local cycle (which carries no `--max-budget-usd` at
   * all). The cycle is handed the smaller of this and what `maxRunCostUSD` has
   * left (`cycleBudgetUSD`), so a run with a limit of its own gets it as well.
   *
   * A cycle handed no budget used to be uncapped, and that was deliberate: any
   * ceiling this app made up would be a guess, and one too low blinds the
   * install and workflow limits to money really being spent. This one is not a
   * guess. It is the figure those limits would end the run at between cycles,
   * so a cycle bounded by it loses nothing they would have allowed. It is also
   * what lets `inFlightCostForOthers` cap the cycle's telemetry in the figures
   * other runs are judged by, which for an uncapped cycle took one forged
   * `cost_usd: 1e9` whole. Required, with the two above, so a caller cannot
   * drop it by omission: the stamped `active_budget_usd` and this argv must be
   * one figure, and a loop that stamped it and forgot to pass it here would cap
   * the reading at a ceiling the CLI was never given.
   */
  headroomUSD: number | null;
  /**
   * The agent this run **is**, or null for an ordinary run.
   *
   * This used to be a list, offered to the run's own main thread as specialists
   * it might delegate to (`--agents` alone). It is now the session's own agent:
   * `sessionAgentArgs` emits the definition *and* selects it by name, so the
   * saved prompt is what this run opens with rather than a role it may hand a
   * subtask to.
   *
   * **It bounds nothing, and the two measurements that make that true are worth
   * having in front of anyone editing this function.** The permission mode, the
   * isolation grant and the deny list below are unchanged by it, and the
   * appended system prompt still arrives — verified on the pin, because the
   * failure if it did not would be silent and expensive in both directions: an
   * isolated run whose preamble stopped arriving finishes `completed` on a
   * branch with no commits, and a run that never saw `SELF_HOSTING_NOTICE` is
   * one that has not been told why `pkill` is denied or what to do instead.
   * `--agent` also survives `--resume`, which is what makes it true of every
   * cycle rather than only the first.
   */
  agent?: AgentDefinition | null;
  /**
   * Forward what a delegated turn says into this run's own stream.
   *
   * Gated by the CLI on `--print` and `--output-format=stream-json`, which the
   * first line below supplies unconditionally, so this flag is never carried
   * into a spawn that would ignore it. What it changes is the *shape* of the
   * stream rather than what the run may do — see `settings.forwardSubAgentText`
   * for why that is worth a switch, and `handleStreamLine` for the one property
   * that makes the new shape safe.
   */
  forwardSubAgentText?: boolean;
  /**
   * `--effort`, from `settings.runEffort`, or `settings.localRunEffort` for a
   * local run (`cycleEffort`), and nowhere else. Passed on every
   * cycle including a resumed one, `--plugin-dir`'s rule — whether `--resume`
   * restores it is not measured, and a cycle that lost it would run at whatever
   * the CLI resolves on its own, which on Opus 5.5 is `medium`, with nothing
   * but the transcript's `effort` field to say so. Optional, and
   * absent is the argv this app emitted before the setting existed.
   */
  effort?: EffortLevel | null;
  /**
   * Claude Code plugin directories to load, already proved inside a mount.
   *
   * Passed per cycle rather than once, and that is the property to preserve:
   * `--plugin-dir` is **not** restored by `--resume`, so a version of this that
   * only sent it on the opening cycle would leave every later cycle of the same
   * run without the plugins — silently, since a session missing a hook behaves
   * exactly like one that never had it. `buildArgs` already rebuilds the argv
   * per cycle, so the correct shape is the default one; the test beside it
   * asserts the flag survives a `resumeSessionId`.
   *
   * Optional so that the many call sites in the tests need not thread it, and
   * absent means no plugins rather than a default set — this is the list that
   * decides what code twenty-five unattended agents load, and it is not
   * something to acquire by omission.
   */
  pluginDirs?: readonly string[];
  /**
   * The generated vault-lookup skill, when the operator has switched it on.
   *
   * It arrives as a plugin directory for the reason `plugins.ts` gives — the
   * shared `~/.claude` mount makes installing one a way to silently break the
   * host's — and it rides `--plugin-dir` with the enabled plugins rather than a
   * mechanism of its own, so `--resume` drops it and re-passing it per cycle
   * covers it in exactly the same breath.
   *
   * `vaultPath` is separate from the directory because it becomes a working
   * directory, a `permissions.additionalDirectories` entry in the overlay. The
   * vault is not the run's workspace, and an isolated run's checkout is the
   * only directory it gets by default, so without this the skill would name a
   * path the run may not read — a skill that reads as available and fails on
   * use, which is the failure this whole feature is built to avoid. Measured on
   * 2.1.319: with neither this nor `--add-dir`, an `acceptEdits` reader's
   * `Read` of a note was refused as ungranted.
   *
   * **Never `--add-dir`, though both make a working directory**, because that
   * flag also loads the directory's `.claude/skills/` and `.claude/agents/`.
   * Measured on 2.1.319: a skill and an agent planted in the vault's `.claude/`
   * reached a reader's first request through `--add-dir` and no request through
   * the overlay entry. Vault writers can commit those files, so through the
   * flag one write into the vault would be a skill in every reader's context.
   * The entry does not reach a vault inside the run's own folder, whose
   * `CLAUDE.md` files load on access, so a reader also gets a
   * `claudeMdExcludes` entry for the vault (see the overlay below).
   *
   * **And it grants write, so unless `writable` says otherwise the write is
   * taken back by mechanism.** The entry lands the vault in the session's
   * sandbox write set and makes it a working directory the file tools edit
   * without asking, exactly as `--add-dir` did (measured on 2.1.319: bwrap got
   * the vault as `--bind`, and a writer's `Write` into it landed). Measured on
   * 2.1.310 against a stub API, a run with only `--add-dir` created and edited
   * notes through `Write` and `Edit` and had the vault bound read-write for
   * `Bash`. Two things close it, and each closes
   * only its own half: an `Edit(//<vault>/**)` deny refused `Write` and `Edit`
   * under `acceptEdits` and `bypassPermissions` alike but left the `Bash`
   * mount read-write; a `denyWrite` in the `--settings` overlay put a
   * `--ro-bind` of the vault after the read-write one but left both file tools
   * writing. So both are emitted. The second needs a write set to ride on, so
   * an install with no managed sandbox gets the first alone, and there `Bash`
   * can still write the vault — nothing on this argv confines `Bash` there.
   *
   * `writable` is for a run whose workspace *is* the vault, and only
   * `vaultWritableBy` sets it. Absent is read-only, so a call site that forgets
   * to decide gets the safe argv rather than the write.
   */
  vaultSkill?: { pluginDir: string; vaultPath: string; writable?: boolean } | null;
  /**
   * The generated read-guard plugin, when the operator has switched it on.
   *
   * A third entry in the **same** `--plugin-dir` list rather than a flag of its
   * own, which is the property to preserve: the CLI takes one directory per
   * flag and repeats the flag, so anything that invented a second mechanism
   * here would have to re-earn the "not restored by `--resume`, therefore on
   * every cycle's argv" rule that this list already has. It ships hooks and no
   * skill, so unlike the vault skill it puts nothing into the window and needs
   * no working directory of its own: the directories it guards are the ones the
   * run already has.
   *
   * `readGuard.ts` carries what it does and why it is off by default. Optional
   * for `pluginDirs`' reason — the call sites in the tests need not thread it,
   * and absent means no guard rather than a default one.
   */
  readGuardDir?: string | null;
  /**
   * TokenEconomizer's plugin directory, when the operator has switched it on
   * and this is a Claude cycle. Another entry in the same `--plugin-dir` list,
   * for `readGuardDir`'s reason; `tokenEconomizer.ts` carries what it does.
   */
  tokenEconomizerDir?: string | null;
  /**
   * The run's own frozen file price list, or nothing.
   *
   * Read from `runs.file_cost_notice` and **never** rebuilt here. It is the one
   * value on this argv whose recomputation would be silently expensive rather
   * than silently wrong: it joins the appended system prompt, the appended
   * system prompt is part of the cached prefix, and a prefix that changes
   * between two cycles of one run is a full-price re-read of a context that
   * averages 190,000 tokens. That is why it arrives as a stored string instead
   * of a folder this function could walk — the shape makes the mistake hard to
   * make. `fileCostNotice.ts` carries the measurement behind the feature.
   *
   * Optional, and absent means an argv byte-identical to the one this app
   * emitted before the notice existed — which is what every run created before
   * the column gets, and what a run whose folder could not be walked gets.
   */
  fileCostNotice?: string | null;
  /**
   * What `$TMPDIR` holds in this run's sandboxed Bash commands, or nothing.
   *
   * Read from `runs.tmpdir_notice` and **never** rebuilt here, for
   * `fileCostNotice`'s reason: it joins the cached prefix, and the readings it is
   * derived from (managed sandbox policy, agent uid, inherited environment) are
   * stable for a server's life but not for a run's. `tmpdirNotice.ts` carries the
   * derivation and when it declines to answer.
   *
   * Last in the join, so a run without it keeps every byte of the prompt it had,
   * and Claude Code only: the rule it states is the CLI's, so `codexPromptPreamble`
   * does not take it. Optional, and absent is an argv byte-identical to the one
   * emitted before the notice existed — every run created before the column.
   */
  tmpdirNotice?: string | null;
  /**
   * This run's reserved port range, or nothing.
   *
   * Rendered from `runs.port_base` — the frozen block's base — and never from a
   * fresh allocation, for `fileCostNotice`'s cached-prefix reason and because the
   * block is a claim re-taking could collide. `portRange.ts` carries why the run
   * gets one and what the sentence removes; `buildCodexArgs` and `piSystemPrompt`
   * carry it too, because a run of any provider starts servers. Last in the join,
   * so a run without it keeps every byte of the prompt it had — which is every run
   * created before the column.
   */
  portNotice?: string | null;
  /**
   * Directories this cycle may write to beyond its own working one, or null.
   *
   * Null is "nothing confines this cycle" — an install with no managed sandbox,
   * or a run whose paths resolved to a set this app could not spell — and it is
   * *not* the same as an empty list, which would be a confinement that permits
   * no writes at all. `sandboxWritableRoots` in `orchestrator.ts` owns which
   * readings produce which, and its doc carries why an install without a
   * sandbox must get no write set. Such an install's `--settings` carries
   * `envPins` and the empty `apiKeyHelper` alone.
   *
   * It arrives here rather than being appended to the finished argv by the run
   * loop, which is where it used to be, because the flag that carries it is not
   * the same flag for every provider: Claude Code takes a `--settings` overlay
   * naming `sandbox.filesystem.allowWrite`, Codex takes a repeated `--add-dir`.
   * Appended outside the adapter, a Codex cycle would have been handed a
   * Claude-only flag — which `codex exec` rejects, so every such run would have
   * failed at the spawn with an argv error and no write set at all.
   *
   * The two providers are not handed the same list either: a Codex cycle gets
   * `codexWritableRoots`, which reshapes three entries its sandbox cannot take
   * as they are and is read whether or not the install has a managed sandbox,
   * because Codex's own is always on.
   */
  writableRoots?: readonly string[] | null;
  /**
   * What the cycle's sandboxed `Bash` may not read, and what it reads back
   * inside that: `cycleReadBoundary` in `orchestrator.ts`, which carries why.
   * Emitted beside the write set and withheld wherever it is, for
   * `sandboxOverlay`'s reason with `denyRead`. Ignored by `buildCodexArgs`,
   * whose sandbox takes no read list.
   */
  readBoundary?: { denyRead: readonly string[]; allowRead: readonly string[] } | null;
  /**
   * `cycleEnvPins` of the environment this cycle is spawned with, which
   * `buildArgs` puts in the same `--settings` as the write set. Ignored by
   * `buildCodexArgs`: `codex exec` reads no `.claude/settings.json`. Null or
   * absent emits no pins, which is the argv from before they existed and is
   * what a cycle whose checkout can redirect its credential gets. The empty
   * `apiKeyHelper` beside them does not depend on this.
   */
  envPins?: Readonly<Record<string, string>> | null;
  /**
   * The temporary directory, made a working directory of this cycle so that
   * the file tools may still write scratch there once every write outside the
   * working directories is refused (`blockWritesOutsideWorkingDirectories` in
   * the overlay below). Ignored by `buildCodexArgs`, whose sandbox grants its
   * temporary directory itself.
   *
   * Without it the setting breaks a path runs use: over this container's
   * transcripts from 2026-10-10 to 2026-11-08, 283 of 3,576 file-tool writes,
   * in 164 of the 561 sessions that wrote at all, went to `/tmp`, nearly all
   * of them under the `$TMPDIR` a sandboxed Bash command is given.
   *
   * It is `permissions.additionalDirectories` in the overlay and **never
   * `--add-dir`**, though both make a working directory. Measured on 2.1.319:
   * an `--add-dir` loads the skills and agents in that directory's
   * `.claude/`, and the temporary directory is shared by every run on the
   * install, so one run could plant a skill into every other's context. The
   * same planted files through `additionalDirectories` reached no request.
   * Null or absent leaves the setting on with no scratch directory.
   */
  scratchDir?: string | null;
  /**
   * Where the CLI should write this cycle's last message, for a CLI that offers
   * it. Ignored by `buildArgs`; `buildCodexArgs` turns it into
   * `--output-last-message`, and `runIteration` reads the file back off the
   * argv. See `buildCodexArgs` for why the file outranks the stream.
   */
  lastMessageFile?: string | null;
  /**
   * The directory the cycle is spawned in, for a CLI that resolves its
   * workspace from a flag rather than from `cwd`.
   *
   * `buildArgs` needs no flag for the workspace itself: `runIteration` passes
   * the same path to `spawn` and Claude Code takes its workspace from there.
   * For an isolated run it is also `--project-config-root`, so that a linked
   * worktree reads its `.claude/` and settings files from itself rather than
   * from its main checkout (`docs/agent/security/project-config-discovery.md`).
   * Absent leaves that flag off, which is the CLI's own fallback.
   * `buildCodexArgs` emits it as `-C`, and the reason it must is that `-C` is
   * also what `workspace-write` grants — a Codex cycle that stated no working
   * root would take one from wherever the process happened to start, and the
   * directory the run loop re-proved contained a moment earlier would not be
   * the directory the sandbox opened.
   */
  workDir?: string | null;
  /**
   * `settings.codexNetworkAccess`, for a Codex cycle under `acceptEdits` only.
   * Ignored by `buildArgs`: Claude Code's commands are not network-sandboxed
   * by this flag, and nothing here changes what a Claude cycle may reach.
   */
  codexNetworkAccess?: boolean;
  /**
   * `settings.codexRunEffort`, as `model_reasoning_effort` on a Codex argv.
   * Ignored by `buildArgs`, whose effort is `effort` on Claude's own scale.
   */
  codexEffort?: CodexEffortLevel | null;
  /**
   * The taskboard tool surface, when the operator has switched it on.
   *
   * `mcpConfigPath` is a file `chat.ts`'s `writeMcpConfig` wrote for this cycle,
   * holding a capability token minted for this run. It becomes `--mcp-config`,
   * and it is passed per cycle for `pluginDirs`' reason, which applies with
   * exactly the same force: **`--resume` does not restore it**, so a version of
   * this that sent it only on the opening cycle would leave every later cycle of
   * the same run without the board — silently, since a session with no tools
   * looks exactly like a model that chose not to call one. The path itself is
   * per cycle even though the token is per run, so a config left behind by a
   * killed cycle is one file rather than a credential outliving the run.
   *
   * **`--strict-mcp-config` is deliberately absent**, which is the one thing on
   * this argv not to copy from `chat.ts`. The chat child passes it because its
   * tool surface is closed by design — an orchestrator turn is meant to reach
   * this app and nothing else. A work cycle's is not: the operator's own MCP
   * servers, configured in the `~/.claude` this app mounts, are part of what
   * their agents work with. Strict here would silently strip every one of them
   * from every run the moment this setting was switched on, which is a
   * regression an operator would read as their servers having broken.
   *
   * Optional, and absent means an argv byte-identical to the one this app
   * emitted before the board existed — which is what every run gets while the
   * setting is off.
   *
   * **A Codex cycle takes the other shape, `mcpUrl` and `headersPath`.** Codex
   * reads its MCP servers from `config.toml`, which `--ignore-user-config`
   * keeps out of a cycle, so `buildCodexArgs` names the server with `-c`
   * overrides instead: the URL, and a headers helper that reads
   * `headersPath` — a file `chat.ts`'s `writeMcpHeaders` wrote for this cycle,
   * holding the same token in the same place with the same modes as a Claude
   * cycle's config. The token is never on the argv and never in the child's
   * environment; `writeMcpHeaders` says why the environment was refused.
   */
  taskboard?:
    | { mcpConfigPath: string }
    | { mcpUrl: string; headersPath: string }
    | null;
  /**
   * What the install's stacks grant this cycle, and what they take back.
   *
   * `stackGrants()` in `stacks.ts` derives both from the receipts and carries
   * the reasoning; this only spreads them. It arrives as an option rather than
   * being read here for `pluginDirs`' reason — this function is pure and is
   * where the argv is asserted — and it is passed **on every cycle including a
   * resumed one**, which is the rule that matters most on this flag: `--resume`
   * restores no `--allowedTools`, so a version of this that granted on the
   * opening cycle only would leave a run's later cycles unable to invoke a tool
   * that worked an hour earlier, with nothing anywhere saying why.
   *
   * Optional, and absent means an argv byte-identical to the one this app
   * emitted before stacks existed — which is also what an install with no stack
   * gets, since both lists are then empty.
   */
  stackGrants?: { allow: readonly string[]; deny: readonly string[] } | null;
  /**
   * What a local cycle's Pi is spawned with beyond the shared fields: the
   * sandbox around it, the command that starts it, its config directory and the
   * session to resume. Ignored by `buildArgs` and `buildCodexArgs`; required by
   * `buildPiArgs`, which throws without it, because a Pi cycle without its
   * sandbox is not one that may run (`piSandboxRefusal`).
   */
  pi?: PiCycleArgs | null;
}): string[] {
  // The file shape is Claude Code's; the URL shape is a Codex cycle's and
  // means nothing on this argv.
  const claudeTaskboard =
    opts.taskboard && "mcpConfigPath" in opts.taskboard ? opts.taskboard : null;
  // `--include-hook-events` on every cycle, not the opening one: without it the
  // CLI reports `SessionStart`'s hooks and no other, so a hook that injected
  // context on a tool call — or on the prompt — reached the agent and left
  // nothing on the run's log. `handleStreamLine` keeps only the responses that
  // injected something or failed, which is what makes the flag affordable.
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
  if (opts.forwardSubAgentText) args.push("--forward-subagent-text");
  if (opts.effort) args.push("--effort", opts.effort);
  // An isolated run reads its project config from its own worktree and nowhere
  // else. Without the flag the pinned CLI falls back to the main checkout for a
  // linked worktree, and the main checkout is not the run's: measured on
  // 2.1.319, its untracked `.claude/skills/`, `agents/` and `commands/` were
  // offered wherever the worktree had no directory of that name, and its
  // `.claude/settings.local.json` outranked the worktree's own and ran its
  // `SessionStart` hook. With the flag none of those reached the run, and the
  // worktree's committed `.claude/` trees, its `settings.json` hooks and its
  // own `settings.local.json` still applied. Transcripts, auto-memory and
  // `--resume` were unchanged. See `workDir`.
  if (opts.isolated && opts.workDir) args.push("--project-config-root", opts.workDir);
  // One encoder for every spawn site, because every way of getting the shape
  // wrong is silent when a member is merely offered and fails the spawn outright
  // when it is selected — see `agentsFlagValue` and `sessionAgentArgs`. This
  // sits above `--allowedTools` and `--append-system-prompt` rather than below
  // for no reason but reading order; the CLI takes the flags in any order.
  args.push(...sessionAgentArgs(opts.agent));
  // Additive: `--allowedTools` names what skips the prompt, and everything else
  // still follows the mode. It is not the allowlist `chat.ts` runs under, where
  // `manual` mode is what makes the same flag exhaustive.
  //
  // One flag rather than two, and the git grant stays in front of the search
  // one: a second `--allowedTools` is a variadic option the CLI would read as a
  // replacement rather than an addition, and the order is what the assertions
  // beside this read. `CYCLE_SEARCH_TOOLS` is last because it is the entry
  // that is always there.
  //
  // The stack grants sit between the two, which keeps `CYCLE_SEARCH_TOOLS` last
  // and keeps the argv of an install with no stack byte-identical to what it
  // was: both lists are empty there, and an empty spread adds nothing.
  args.push(
    "--allowedTools",
    ...(opts.isolated ? ISOLATED_GIT_TOOLS : []),
    ...(opts.stackGrants?.allow ?? []),
    ...CYCLE_SEARCH_TOOLS,
  );
  // Unconditional, and deliberately not paired with the isolation flag above:
  // a run in the operator's own checkout is inside the same process as one in a
  // worktree, and the kill does not care which.
  //
  // A stack's denials ride the same flag for the reason its grants ride the one
  // above: a second `--disallowedTools` is a replacement rather than an
  // addition, so a stack that got its own flag would silently take the
  // process-kill denial off every cycle on the install.
  //
  // The vault's write deny rides it too, last so that an argv without the
  // skill keeps every byte it had. `//` is the CLI's spelling of an absolute
  // path in a rule, and `Edit` is the rule the file tools share: measured, it
  // refused `Write` as well as `Edit`.
  const vaultReadOnly = opts.vaultSkill && !opts.vaultSkill.writable ? opts.vaultSkill.vaultPath : null;
  args.push(
    "--disallowedTools",
    ...PROCESS_KILLERS,
    ...WORKTREE_PRUNE_DENIAL,
    ...WORKTREE_PRUNE_OPTION_DENIALS,
    ...(opts.stackGrants?.deny ?? []),
    ...(vaultReadOnly ? [`Edit(/${vaultReadOnly}/**)`] : []),
  );
  // One flag carrying every notice, for the reason `--allowedTools` carries both
  // its lists: a second `--append-system-prompt` is a replacement, not an
  // addition, and losing one of them would be silent. The last three are
  // optional or per-run and may be absent, so they are filtered rather than
  // interpolated — an argv with none of them must be exactly the string it was
  // before any of those features existed, trailing blank lines included, or
  // every run without them pays a cold prefix on its next cycle for a notice it
  // did not get. The per-run texts come last and in the order they were
  // added, so a stored one never moves behind a later one.
  args.push(
    "--append-system-prompt",
    [
      SELF_HOSTING_NOTICE,
      DELEGATION_NOTICE,
      RENDERING_NOTICE,
      COMMIT_IDENTITY_NOTICE,
      claudeTaskboard ? TASKBOARD_NOTICE : null,
      opts.fileCostNotice?.trim(),
      opts.tmpdirNotice?.trim(),
      opts.portNotice?.trim(),
    ]
      .filter((notice): notice is string => Boolean(notice))
      .join("\n\n"),
  );
  // Above `--resume` only for reading order. What matters is that it is here at
  // all on a resumed cycle: see `pluginDirs`.
  args.push(
    ...pluginDirArgs([
      ...(opts.pluginDirs ?? []),
      ...(opts.vaultSkill ? [opts.vaultSkill.pluginDir] : []),
      ...(opts.readGuardDir ? [opts.readGuardDir] : []),
      ...(opts.tokenEconomizerDir ? [opts.tokenEconomizerDir] : []),
    ]),
  );
  // Beside `--plugin-dir` because it shares that flag's one property: not
  // restored by `--resume`, therefore on every cycle's argv rather than only the
  // first. No `--strict-mcp-config` beside it — see `taskboard`.
  if (claudeTaskboard) args.push("--mcp-config", claudeTaskboard.mcpConfigPath);
  if (opts.resumeSessionId) args.push("--resume", opts.resumeSessionId);
  // **No `--autocompact`, and nothing else bounds a cycle's context either.**
  // The flag was replaced by a boundary pruner (winnow), which has since been
  // removed. The pinned bundle refuses to auto-compact a window resolving to
  // `source:"auto"` at or above 1e6, and this install's model resolves exactly
  // that, so a long cycle runs toward the model's whole window. What the flag
  // was measured to save — turns past its cap at 0.45× per turn over 1,147
  // transcripts — is in `docs/verification.md`, so that restoring it is a
  // decision taken against a number rather than a guess.
  // A hard stop inside the CLI, the same mechanism a chat turn and an
  // orchestrator block already carry — and the only one that can bound the
  // cycle that crosses the threshold rather than the one after it. Per
  // invocation, so a resumed session is bounded by what is left *now* rather
  // than by what the conversation has cost since it opened.
  const cycleBudget = cycleBudgetUSD(
    opts.maxRunCostUSD,
    opts.spentGuardUSD,
    opts.headroomUSD,
  );
  if (cycleBudget !== null) {
    args.push("--max-budget-usd", String(cycleBudget));
  }
  // The last flag, and that position is asserted rather than incidental: this
  // used to be appended by the run loop after `buildArgs` returned, so an
  // install with a managed sandbox has an argv on record whose flags end in
  // these two entries. One flag for both halves, because the CLI keeps only the
  // last `--settings` it is given, so a second would drop the pins or the write
  // set without a word.
  //
  // The vault's `denyWrite` is withheld wherever the write set is, for
  // `sandboxOverlay`'s reason with `denyRead`: a write config of any kind binds
  // `/` read-only and rw-binds only what is allowed, so a deny with no allow
  // beside it is a policy nobody has measured. It outranks the write grant the
  // vault's `additionalDirectories` entry makes — measured on 2.1.319, the CLI
  // hands bwrap the vault's `--bind` and then a `--ro-bind` of the same path,
  // as it did for `--add-dir` on 2.1.310.
  //
  // And an empty `apiKeyHelper`, always, because the CLI runs a helper named by
  // the checkout's `settings.local.json` or `settings.json` or by the user
  // file, none of which the hooks switch or the endpoint pins reach. Measured
  // on 2.1.310 through `runIteration`: beside an API key the helper's key went
  // on the request too, and on an OAuth login (the environment's token or a
  // stored `.credentials.json`) it replaced the operator's outright. `""`
  // stopped it; `null` does not, and a command such as `true` sends an empty
  // `Bearer`. Not tied to `envPins`, so a caller that omits them is not the one
  // that leaves it open. The cost is an operator's own user-scope helper, which
  // no longer runs in a work cycle.
  //
  // And `blockWritesOutsideWorkingDirectories`, always, sandbox or none,
  // because the sandbox's write set confines `Bash` and nothing else: without
  // it `Write`, `Edit` and `NotebookEdit` reached the main checkout from an
  // isolated run's worktree, and any other repository the agent uid can write.
  // Measured on 2.1.319 against a stub API under `bypassPermissions` and
  // `acceptEdits`: honoured from this overlay, `true` here outranks a `false`
  // in the checkout's own settings, and the refusal came back to the model as
  // a tool error naming the working directories. It is the file tools' only:
  // the vault reader's deny stays, because the vault's entry below makes the
  // vault a working directory, and `Bash` is still confined by the write set
  // alone.
  //
  // The vault rides `additionalDirectories` for readers and writers alike, and
  // never `--add-dir` (see `vaultSkill`). After the scratch directory, so an
  // argv without the skill keeps every byte it had.
  const workingDirs = [
    ...(opts.scratchDir ? [opts.scratchDir] : []),
    ...(opts.vaultSkill ? [opts.vaultSkill.vaultPath] : []),
  ];
  // And a reader loads no `CLAUDE.md` from inside the vault, for the reason it
  // writes nothing there: vault writers can commit one, and a reader whose
  // folder contains the vault was shown the vault's root, nested and local
  // `CLAUDE.md` and its `.claude/rules/` the moment it read a note (measured on
  // 2.1.319, plain folder and git repository alike). This entry kept all four
  // out and nothing else: the reader's own and the user `CLAUDE.md` still
  // loaded, and its reads of notes still answered. Every reader gets it, since
  // for one whose folder does not contain the vault it matches nothing.
  //
  // The value is a picomatch glob, and `(`, `)`, `+`, `@` and `|` in a literal
  // path made it match nothing at all, silently; a backslash escape did too,
  // and a one-character class matched (measured on the same pin). The other
  // glob characters never get here, because `prepareVaultSkill` answers
  // `unavailable` for a vault path holding one.
  const vaultClaudeMdExclude = vaultReadOnly
    ? `${vaultReadOnly.replace(/[()+@|]/g, (c) => `[${c}]`)}/**`
    : null;
  const overlay = {
    ...(opts.envPins ? { env: opts.envPins } : {}),
    apiKeyHelper: "",
    permissions: {
      blockWritesOutsideWorkingDirectories: true,
      // And, under `plan` alone, the same block for reads, because `plan`
      // refuses no read: measured on 2.1.319 through the run loop, a plan-mode
      // cycle's `Read`, `Grep` and `Glob` returned a file beside the mount and
      // one in another repository, granted by nothing, where `acceptEdits` and
      // `default` asked and a `-p` child refused. With it those came back
      // refused while the checkout, the scratch directory and the vault still
      // answered (`docs/agent/security/cycle-search-tools.md`). Not on the
      // other modes: their reads already stop at the working directories, and
      // the setting's sandbox half lays a tmpfs over `$HOME` and `/home`,
      // which a building cycle's home-installed tools would lose for nothing.
      ...(opts.permissionMode === "plan" ? { blockReadsOutsideWorkingDirectories: true } : {}),
      ...(workingDirs.length > 0 ? { additionalDirectories: workingDirs } : {}),
    },
    ...(vaultClaudeMdExclude ? { claudeMdExcludes: [vaultClaudeMdExclude] } : {}),
    ...(opts.writableRoots && opts.writableRoots.length > 0
      ? {
          sandbox: {
            filesystem: {
              allowWrite: opts.writableRoots,
              ...(vaultReadOnly ? { denyWrite: [vaultReadOnly] } : {}),
              ...(opts.readBoundary
                ? { denyRead: opts.readBoundary.denyRead, allowRead: opts.readBoundary.allowRead }
                : {}),
            },
          },
        }
      : {}),
  };
  args.push("--settings", JSON.stringify(overlay));
  args.push(...promptArgs(opts.prompt));
  return args;
}

/* ------------------------------------------------------------------ */
/* Codex                                                               */
/* ------------------------------------------------------------------ */

/**
 * A permission mode as a Codex sandbox and approval pair.
 *
 * The two axes are separate flags and both have to be named, because the
 * defaults are not the narrow reading: `codex exec` with neither flag takes its
 * sandbox and its approval policy from `$CODEX_HOME/config.toml`, which is a
 * file this app does not write and an operator may have widened. `buildCodexArgs`
 * also passes `--ignore-user-config` for that reason, so what is here is what
 * the cycle runs under and nothing else can raise it.
 *
 * **The rule this table exists to keep is that no row may widen.** A run whose
 * Claude equivalent cannot write files must not become one that can, and the
 * safe direction when the two CLIs do not line up exactly is *narrower*, which
 * is what two of the four rows take. Reading each:
 *
 * - **`plan`** → `read-only`. Claude's plan mode reads and proposes and writes
 *   nothing; `read-only` is the same statement in Codex's vocabulary, and it is
 *   the only pair that makes the prohibition the sandbox's rather than the
 *   model's to honour.
 *
 * - **`default`** → `read-only`, and this is the row to read before editing.
 *   `default` is the mode that *asks a person*, and no work cycle has one: it
 *   runs unattended, with no terminal and no approval channel. There are two
 *   readings of what that should become and only one of them is safe. If
 *   Claude's `default` denies unattended edits, `read-only` is the exact
 *   translation; if it permits them, `read-only` is a narrowing — and a
 *   narrowing is allowed where a widening is not. `workspace-write` would only
 *   be correct under the second reading, which has not been measured here, so
 *   it is not what this emits. The cost is real and is disclosed rather than
 *   hidden: a `default` Codex run cannot edit files, and an operator who wants
 *   one that can picks `acceptEdits`, which is what the run form already
 *   defaults to.
 *
 * - **`acceptEdits`** → `workspace-write`. The one exact correspondence in the
 *   table: edits inside the workspace proceed without asking, everything
 *   outside it does not. `--add-dir` extends that write set, which is why the
 *   confinement roots are emitted as `--add-dir` below rather than as anything
 *   of this app's own devising — and why the vault no longer is.
 *
 * - **`bypassPermissions`** → `--dangerously-bypass-approvals-and-sandbox`, and
 *   no `-s` beside it. It is the mode whose whole content is "no sandbox, no
 *   approvals", so the flag is the translation rather than an escalation. The
 *   `-s` is withheld because the two were measured to be accepted together and
 *   *nothing says which wins* — an argv whose write set depends on an
 *   undocumented precedence is one nobody can read.
 *
 * `approval_policy` is `never` on every row that has one, and that is the narrow
 * choice rather than the permissive-sounding one. It means the model may not
 * escalate out of its sandbox: a command the sandbox refuses fails, instead of
 * raising a request that — with no operator anywhere near it — would hang the
 * cycle until its silence deadline or be granted by something that is not a
 * person. **`--approve-for-me` is deliberately never emitted for exactly that
 * reason**: it routes approvals "through automatic review", which is a second
 * model deciding to widen a run past the mode its operator chose.
 */
export const CODEX_PERMISSIONS: Readonly<
  Record<PermissionMode, readonly string[]>
> = Object.freeze({
  plan: Object.freeze(["-s", "read-only", "-c", 'approval_policy="never"']),
  default: Object.freeze(["-s", "read-only", "-c", 'approval_policy="never"']),
  acceptEdits: Object.freeze([
    "-s",
    "workspace-write",
    "-c",
    'approval_policy="never"',
  ]),
  bypassPermissions: Object.freeze(["--dangerously-bypass-approvals-and-sandbox"]),
});

/**
 * The notices that ride the prompt because Codex has no system prompt to append.
 *
 * `buildArgs` puts four of these on `--append-system-prompt`, where they are out
 * of the conversation and repeated on every cycle including a resumed one.
 * `codex exec` has no equivalent, and the search for one is on the record so it
 * is not repeated: there is no `--append-system-prompt`, no `--system-prompt`,
 * `-p/--profile` cannot reach a resumed or forked session at all, and
 * `experimental_instructions_file` — the config key such a thing would use —
 * **does not exist in this build**, with zero occurrences in the binary. The
 * remaining mechanism is `AGENTS.md` discovery, which means writing a file into
 * the operator's own working root, and this app does not write into a repository
 * it was pointed at.
 *
 * So they go in-band, at the head of the prompt, and that is weaker in two ways
 * an editor should not have to rediscover. In-band text is *conversation*: the
 * model may weigh it against later instructions, and a long turn may push it out
 * of attention in a way a system prompt is not pushed. And it is repeated into
 * the transcript on every cycle rather than sitting outside it.
 *
 * Two of the four notices are carried and two are not, which is a judgement
 * rather than an oversight. `SELF_HOSTING_NOTICE` is the recipe that stops an
 * agent routing around the `pkill` denial, and `codexRules.ts` makes that denial
 * weaker here than it is for Claude, so it matters *more* on this provider, not
 * less. `COMMIT_IDENTITY_NOTICE` is about a git identity, which is the same git.
 * The delegation and rendering notices are dropped: both name a mechanism by
 * which Claude Code in particular does something — a sub-agent's own context
 * window, and reading a rendered PNG back as an image — and neither is known to
 * be true of `codex exec`. Telling an agent to use a capability it may not have
 * is how it learns to reach for an absent tool, which is the argument
 * `SELF_HOSTING_NOTICE` already makes about naming `docker`, `fuser` and `ss`.
 * The port range is not one of the four: it is per-run text rather than a
 * standing notice, and provider-independent for the same reason the price list
 * rides here.
 */
export function codexPromptPreamble(
  fileCostNotice?: string | null,
  taskboard = false,
  portNotice?: string | null,
): string {
  return [
    SELF_HOSTING_NOTICE,
    COMMIT_IDENTITY_NOTICE,
    // In-band like the two above, for their reason, and only when the board is
    // on this cycle's argv: a notice naming tools the cycle cannot call teaches
    // it to reach for an absent tool.
    taskboard ? TASKBOARD_NOTICE : null,
    fileCostNotice?.trim(),
    portNotice?.trim(),
  ]
    .filter((notice): notice is string => Boolean(notice))
    .join("\n\n");
}

/**
 * The `-c` overrides that hand a Codex cycle this app's MCP server.
 *
 * `-c` because `--ignore-user-config` keeps `config.toml` — where Codex
 * otherwise reads `mcp_servers` — out of the cycle, and an override is applied
 * after that file would have been. Three keys, each measured on the pinned
 * 0.153.4 rather than documented:
 *
 * - `url` is what `codex mcp add --url` writes.
 * - `http_headers_helper` is a command whose stdout, a JSON object, becomes the
 *   request's headers; `/bin/cat <file>` with arguments was seen to send
 *   exactly the file's `Authorization` to a listener. Absolute, so nothing on
 *   the agents' writable `PATH` is run in its place.
 * - `default_tools_approval_mode = "approve"`, because under `approval_policy =
 *   "never"` every MCP call — `list_my_tasks` included — was otherwise refused
 *   with "requires approval". It approves this server's tools only, which is
 *   what a Claude cycle already gets for the same eight (`RUN_TOOLS`); the
 *   capability, not an approval prompt, is what bounds them.
 */
function codexTaskboardArgs(mcpUrl: string, headersPath: string): string[] {
  return [
    "-c",
    `mcp_servers.uf.url=${JSON.stringify(mcpUrl)}`,
    "-c",
    `mcp_servers.uf.http_headers_helper=${JSON.stringify(`/bin/cat ${headersPath}`)}`,
    "-c",
    'mcp_servers.uf.default_tools_approval_mode="approve"',
  ];
}

/**
 * The argv for one Codex work cycle.
 *
 * Takes the same options object as `buildArgs` — spelled as its parameter type
 * rather than as a second interface, so that a field added for one provider is
 * a field the other has to decide about rather than one it never sees. Several
 * are deliberately unused here and each absence is a real difference an operator
 * can be shown, not a gap to fill later:
 *
 * - **`maxRunCostUSD` reaches nothing.** `codex exec --help` has no counterpart
 *   to `--max-budget-usd`, so nothing bounds what a single Codex cycle spends.
 *   That is the whole reason `providerTerminusRefusal` exists in `budget.ts`:
 *   such a run is refused at the door unless a work-cycle or time limit bounds
 *   it, because its spending limit reaches no cycle.
 * - **`effort`.** A Claude Code flag, not translated: a Codex cycle runs at
 *   whatever reasoning effort its own configuration resolves.
 * - **`agent`, `pluginDirs`, `forwardSubAgentText`.** Claude Code mechanisms
 *   with no Codex equivalent on this CLI surface. A run started as an agent and
 *   spawned as Codex opens on its prompt through the ordinary prompt path and
 *   gets none of the rest, which is why the run form discloses it.
 * - **`isolated`.** `ISOLATED_GIT_TOOLS` is an `--allowedTools` entry, and
 *   Codex's tool permissions are the sandbox rather than a list. An isolated
 *   Codex run under `acceptEdits` can commit because `workspace-write` covers
 *   its checkout, not because anything here granted it.
 * What it does emit, and why each is load-bearing:
 *
 * `--json` is the stream `handleCodexStreamLine` reads, and stdout under it was
 * measured to be pure JSONL — every warning and trace line goes to stderr, so
 * an unparseable stdout line means the format changed rather than that a log
 * line got mixed in.
 *
 * `-C` pins the working root explicitly even though the child is already
 * spawned with that `cwd`. Codex resolves its workspace from the flag when one
 * is given, and stating it is what makes the write set `workspace-write` grants
 * the same directory the run loop re-proved contained a moment earlier.
 *
 * `--skip-git-repo-check` is required rather than chosen: Codex refuses to run
 * outside a git repository, and this app's runs are pointed at arbitrary mounted
 * folders. Its purpose there is to make a model's changes recoverable, and what
 * replaces it here is the isolation the run already has — a worktree run has its
 * own branch, and a non-isolated run is in the operator's own checkout either
 * way, which is exactly the case Claude Code has never guarded against.
 *
 * The taskboard, when the operator has switched it on, arrives as
 * `codexTaskboardArgs`' `-c` overrides rather than as `--mcp-config`, which is
 * a Claude Code flag: the URL of this app's MCP server, a helper that reads
 * the token from this cycle's headers file, and the approval its tools need,
 * with `TASKBOARD_NOTICE` at the head of the prompt because there is no system
 * prompt to append it to.
 *
 * `--ignore-user-config` keeps `$CODEX_HOME/config.toml` out of the cycle. It is
 * the file the *operator* edits, it can raise `sandbox_mode`, `approval_policy`
 * and network access, and a run whose permissions came half from this argv and
 * half from a file nobody diffed is one whose mode means nothing. It does not
 * touch authentication (`--help`: "auth still uses `CODEX_HOME`") and it does
 * not touch `.rules` — only `--ignore-rules` does that, and this never emits it,
 * because those rules are the `pkill` denial.
 */
export function buildCodexArgs(opts: Parameters<typeof buildArgs>[0]): string[] {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ignore-user-config",
    // A repository's `CLAUDE.md` where it has no `AGENTS.md`, from its root
    // down to the working directory — which Codex otherwise never reads, so a
    // Codex run in a repository written for Claude worked without its
    // instructions. Measured with `codex debug prompt-input` on 0.153.4: no
    // marker from either file without this, both the root's and a nested one
    // with it. The operator's own rules reach the cycle as `$CODEX_HOME/AGENTS.md`
    // instead (`codexInstructions.ts`).
    "-c",
    'project_doc_fallback_filenames=["CLAUDE.md"]',
  ];
  if (opts.model) args.push("-m", opts.model);
  if (opts.workDir) args.push("-C", opts.workDir);
  args.push(...CODEX_PERMISSIONS[opts.permissionMode]);
  // Beside the mode it opens and only on that mode's row: `workspace-write` is
  // the one sandbox with a network switch that means anything here — `plan`
  // and `default` are read-only and stay offline, and `bypassPermissions` has
  // no sandbox. Off unless the operator turned it on, because it widens what a
  // run may do (`settings.codexNetworkAccess`).
  if (opts.codexNetworkAccess && opts.permissionMode === "acceptEdits") {
    args.push("-c", "sandbox_workspace_write.network_access=true");
  }
  // Absent leaves each model on its own default — on the measured account
  // `gpt-6-astra` defaults to low and `gpt-5.5` to xhigh, so one install-wide
  // level is a real change of price per model. Before `resume` with the other
  // parent flags, so a resumed cycle runs at it too.
  if (opts.codexEffort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(opts.codexEffort)}`);
  }
  // Every directory beyond the working root this cycle may write, one per flag:
  // `--add-dir` is repeatable and takes one directory each time. The run loop
  // hands over Codex's own shape of the write set (`codexWritableRoots`), not
  // the overlay Claude Code takes.
  //
  // **The vault is deliberately not among them**, though Claude Code gets it as
  // a working directory. For Claude that is what lets the vault skill's path be
  // read, and its write grant is taken back by an `Edit` deny and a sandbox
  // `denyWrite` (see `vaultSkill`). For Codex both halves are different: every
  // sandbox mode here reads the whole filesystem already — measured: `ls` of the
  // vault works under `workspace-write` with no `--add-dir`, and `touch` in it
  // is refused read-only — and a Codex cycle gets no skill (`pluginDirs` is a
  // Claude flag), so the flag granted nothing but write, with no text anywhere
  // saying not to use it.
  for (const dir of opts.writableRoots ?? []) {
    args.push("--add-dir", dir);
  }
  if (opts.lastMessageFile) {
    args.push("--output-last-message", opts.lastMessageFile);
  }
  // On every cycle including a resumed one, and above `resume` with the other
  // parent flags so it applies to the resumed session — the placement the
  // sandbox flags were measured to need.
  const codexTaskboard =
    opts.taskboard && "mcpUrl" in opts.taskboard ? opts.taskboard : null;
  if (codexTaskboard) {
    args.push(...codexTaskboardArgs(codexTaskboard.mcpUrl, codexTaskboard.headersPath));
  }
  // Resume last, because it is a *subcommand* and not a flag: `codex exec resume
  // <id>` takes the prompt after the id, so everything above has to precede it.
  //
  // That ordering is the whole of why this works, and it was measured rather
  // than assumed. `resume` itself accepts none of `-s`, `-C`, `--add-dir` or
  // `--approve-for-me`, which reads at first like a second cycle silently losing
  // its sandbox. It does not: placed *before* the subcommand they are the parent
  // command's flags and they take effect on the resumed session. Read back out
  // of `$CODEX_HOME/sessions/…/rollout-*.jsonl`, one session opened under
  // `-s workspace-write --add-dir X` records `{"sandbox_policy":
  // {"type":"workspace-write","writable_roots":["X"],"network_access":false}}`,
  // and the same session resumed under `-s read-only` records a second
  // `sandbox_policy` of `read-only`. A version of this that put the flags after
  // the id would be rejected outright, which is the good failure; a version that
  // dropped them would confine nothing, which is not.
  if (opts.resumeSessionId) {
    args.push("resume", opts.resumeSessionId);
  }
  // The prompt is the positional argument, and the notices are in front of it
  // because there is nowhere else for them to go. Last on the argv so that
  // nothing after it can be read as a flag.
  args.push(
    `${codexPromptPreamble(opts.fileCostNotice, codexTaskboard !== null, opts.portNotice)}\n\n${opts.prompt}`,
  );
  return args;
}

/** What `buildPiArgs` needs that the shared options do not carry. */
export interface PiCycleArgs {
  /** `piSandboxArgs`' argv, ending in the `--` the Pi command follows. */
  sandbox: readonly string[];
  /** The command that starts Pi, interpreter first: `spawnCommand(PI_BIN, [])`. */
  launcher: readonly string[];
  /** This cycle's own config directory (`preparePiCycleDir`). */
  agentDir: string;
  /** Where every local session lives. */
  sessionDir: string;
  /** The session file to resume, or null to start one (`piSessionFile`). */
  sessionFile: string | null;
  /** The appended system prompt's file in `agentDir`, or null for none. */
  appendFile: string | null;
  /** The gate extension in `agentDir`, or null when no pattern applies. */
  gateFile: string | null;
  /** The task extension in `agentDir` (`piTask.ts`). */
  taskFile: string;
  /** The Bash-ceiling extension in `agentDir` (`piBashTimeout.ts`), always there. */
  bashTimeoutFile: string;
  /** Whether `agentDir`'s `mcp.json` names this app's server. */
  mcp: boolean;
  /** mgvault's extension in `agentDir`, or null when its plugin is off (`piMgvault.ts`). */
  mgvaultFile?: string | null;
  /**
   * The Pi extensions switched on in Settings that this cycle loads, each with
   * the tools it registers (`piExtensionsForCycle`). Dropped by `buildPiArgs`
   * in a mode `piModeLoadsExtensions` refuses, whatever the caller passed.
   */
  extensions?: readonly { path: string; tools: readonly string[] }[];
}

/**
 * The tools a Pi cycle is declared, per permission mode. **No row is wider
 * than the mode a Claude cycle got**, `CODEX_PERMISSIONS`' rule:
 *
 * - **`plan`** and **`default`** → read-only tools. Under `-p` a Claude cycle
 *   in either mode was refused every edit — nothing was there to approve one —
 *   so neither gets `edit`, `write` or `bash` here, and the sandbox binds the
 *   checkout read-only besides. That costs a `default` local run its tests;
 *   `acceptEdits`, the run form's default, is the mode that runs them.
 * - **`acceptEdits`** → the full set. A Claude cycle's `Bash` ran without
 *   asking because the managed sandbox would contain it, and a Pi cycle's
 *   `bash` runs inside the same write set for the same reason; edits were
 *   allowed in the working directories, which is what the sandbox's write set
 *   is.
 * - **`bypassPermissions`** → the same full set, inside the same sandbox: the
 *   managed sandbox confined a bypassing Claude cycle's commands as well.
 *
 * Pi's `find` and `ls` sit beside `grep` as Claude's `Glob` and `LS` did.
 */
export const PI_TOOLS: Readonly<Record<PermissionMode, readonly string[]>> = Object.freeze({
  plan: Object.freeze(["read", "grep", "find", "ls"]),
  default: Object.freeze(["read", "grep", "find", "ls"]),
  acceptEdits: Object.freeze(["read", "bash", "edit", "write", "grep", "find", "ls"]),
  bypassPermissions: Object.freeze(["read", "bash", "edit", "write", "grep", "find", "ls"]),
});

/**
 * Whether a mode's cycles load the Pi extensions switched on in Settings: only
 * the modes whose row in `PI_TOOLS` holds `bash`.
 *
 * An extension is code in Pi's process, and its event handlers run whatever
 * tools the cycle is declared. Where the model already has `bash`, that code
 * reaches nothing a command could not, inside the same sandbox; in `plan` and
 * `default` it would be the one thing in the cycle able to write, or to open a
 * connection, which is the widening `PI_TOOLS` exists to rule out. Its tools
 * would widen the mode the same way, so nothing of it loads there.
 */
export function piModeLoadsExtensions(mode: PermissionMode): boolean {
  return PI_TOOLS[mode].includes("bash");
}

/**
 * Every `--disallowedTools` rule a Claude cycle would carry, for the gate a Pi
 * cycle loads instead (`piGateRules`), but for `WORKTREE_PRUNE_OPTION_DENIALS`,
 * whose spellings that gate refuses through its one rule. The vault's `Edit`
 * deny is absent on purpose: a Pi cycle's sandbox binds the vault read-only, which holds the
 * file tools as well as `bash`, where the rule held only the file tools.
 */
export function piCycleDenials(opts: Pick<Parameters<typeof buildArgs>[0], "stackGrants">): string[] {
  return [...PROCESS_KILLERS, ...WORKTREE_PRUNE_DENIAL, ...(opts.stackGrants?.deny ?? [])];
}

/**
 * The system prompt a Pi cycle appends, written into its config directory and
 * named by `--append-system-prompt`.
 *
 * A file rather than the text, because Pi reads the flag's value as a path
 * whenever a file of that name exists, and the cycle's working directory is the
 * repository's. The set is `codexPromptPreamble`'s, for its reasons:
 * `SELF_HOSTING_NOTICE` matters more here than for Claude, because the kill
 * denial is a reading of the command and not a boundary (`PI_GATE_MATCHER_SOURCE`); the delegation notice names a
 * sub-agent tool Pi does not have, the rendering one an image input the model
 * is not declared with, and `tmpdirNotice` describes Claude's sandbox. Unlike
 * Codex, Pi has a system prompt to append to, so these sit there rather than
 * in the conversation. The agent a run was started as rides here too, since Pi
 * has no `--agent`: its prompt is what the run opens with.
 */
export function piSystemPrompt(
  opts: Pick<Parameters<typeof buildArgs>[0], "fileCostNotice" | "portNotice" | "agent">,
  taskboard: boolean,
  workDir: string,
): string {
  return [
    opts.agent ? `You are working as the agent "${opts.agent.name}".\n\n${opts.agent.prompt}` : null,
    SELF_HOSTING_NOTICE,
    COMMIT_IDENTITY_NOTICE,
    taskboard ? TASKBOARD_NOTICE : null,
    opts.fileCostNotice?.trim(),
    opts.portNotice?.trim(),
    // The local notices last, so that the rest is byte for byte the set
    // `codexPromptPreamble` carries, which is what the test of this function
    // holds it to.
    LOCAL_ARITHMETIC_NOTICE,
    localWorkDirNotice(workDir),
    LOCAL_WAIT_NOTICE,
  ]
    .filter((notice): notice is string => Boolean(notice?.trim()))
    .join("\n\n");
}

/**
 * The prompt as a positional argument Pi will read as text.
 *
 * Pi reads a positional argument that starts with `@` as a file to include,
 * after `--` as well (measured on 1.7.0: `@notes.txt what does this say?` was
 * refused as "File not found: …/notes.txt what does this say?"). A task or a
 * follow-up that opens with a mention would either fail the cycle or, naming a
 * file that exists, have the file read in its place. A leading space is
 * invisible to the model and is not an `@`.
 */
export function piPromptArg(prompt: string): string {
  return prompt.startsWith("@") ? ` ${prompt}` : prompt;
}

/**
 * A local work cycle's argv: bubblewrap's, then Pi's command, then Pi's flags.
 *
 * The executable is `BWRAP_BIN` (`PI_ADAPTER`), so everything that runs —
 * Pi itself, its file tools, its extensions and every command — is inside the
 * sandbox `piSandboxArgs` built. Every flag rides every cycle, resumed or
 * not: Pi restores the conversation from the session file and nothing else.
 *
 * - `--mode json`: one JSONL event per line on stdout, which `handlePiStreamLine`
 *   reads.
 * - `--agent-dir` and `--session-dir` always, so `~/.pi/agent` — its
 *   `auth.json` and any extension planted there — is never read, and a
 *   repository's `.pi/settings.json` cannot move the session store (Pi reads its
 *   `sessionDir` before trust).
 * - `--no-approve`: no project `.pi/` resource loads, extensions above all.
 * - `--provider` with the exact model: `PI_PROVIDER_ID`'s reason.
 * - `-ne`/`-ns`/`-np` with explicit `-e`/`--skill`: nothing is discovered,
 *   only what this argv names is loaded. `builtin:mcp` only with the board or
 *   mgvault; `--no-mcp` otherwise, so no server is contacted at all.
 * - `--tools` per `PI_TOOLS`, plus this app's MCP tools by pattern when the
 *   board is on and mgvault's when it is: with an explicit list Pi declares an
 *   MCP tool only if an entry names it (Pi's cli.md), so without the pattern the
 *   server would be connected and never offered. mgvault's go to every mode,
 *   since all of them only read.
 * - The operator's Pi extensions last, after every extension of this app's, so
 *   their handlers run after the gate's and the task record's; and their tools
 *   by name at the end of `--tools`, because an extension tool the allowlist
 *   does not name is never registered (measured on 1.7.0). Neither in a mode
 *   `piModeLoadsExtensions` refuses.
 * - `--session <file>`, never `--session-id` or `--continue`: `piSessionFileIn`.
 */
export function buildPiArgs(opts: Parameters<typeof buildArgs>[0]): string[] {
  const pi = opts.pi;
  if (!pi) throw new Error("A local work cycle was built without its Pi sandbox and config directory.");
  if (!opts.model) throw new Error("A local work cycle was built with no model; the sign-in's model is frozen on the run.");
  const args = [
    ...pi.sandbox,
    ...pi.launcher,
    "--mode",
    "json",
    "--offline",
    "--no-approve",
    "--agent-dir",
    pi.agentDir,
    "--session-dir",
    pi.sessionDir,
    "--provider",
    PI_PROVIDER_ID,
    "--model",
    opts.model,
  ];
  if (opts.effort) args.push("--thinking", opts.effort);
  args.push("-ne");
  if (pi.gateFile) args.push("-e", pi.gateFile);
  // Ahead of mgvault's, which adds to the prompt this one records.
  args.push("-e", pi.taskFile);
  args.push("-e", pi.bashTimeoutFile);
  const mgvaultFile = pi.mgvaultFile ?? null;
  if (mgvaultFile) args.push("-e", mgvaultFile);
  args.push(...(pi.mcp || mgvaultFile ? ["-e", "builtin:mcp"] : ["--no-mcp"]));
  const extensions = piModeLoadsExtensions(opts.permissionMode) ? (pi.extensions ?? []) : [];
  for (const extension of extensions) args.push("-e", extension.path);
  args.push("-ns");
  if (opts.vaultSkill) args.push("--skill", path.join(opts.vaultSkill.pluginDir, "skills"));
  args.push("-np");
  args.push(
    "--tools",
    [
      ...PI_TOOLS[opts.permissionMode],
      ...(pi.mcp ? [`mcp__${MCP_SELF_SERVER}__*`] : []),
      ...(mgvaultFile ? [...PI_MGVAULT_LOCAL_TOOLS] : []),
      ...new Set(extensions.flatMap((extension) => extension.tools)),
    ].join(","),
  );
  if (pi.appendFile) args.push("--append-system-prompt", pi.appendFile);
  if (pi.sessionFile) args.push("--session", pi.sessionFile);
  args.push("--", piPromptArg(opts.prompt));
  return args;
}

/**
 * Everything the run loop knows about the agent CLI it spawns.
 *
 * Three things and no more: which executable a cycle is, what argv it is given,
 * and how one line of its stdout is read back. They are named together rather
 * than reached for separately because they are only correct as a set — an argv
 * built for one CLI and parsed as another's produces a cycle with no cost, no
 * session id and no stop reason, which is not an error anywhere: the run page,
 * the log and the exit code are those of a cycle that finished with nothing to
 * say. Selecting the three in one place is what makes that combination
 * impossible to reach by forgetting one.
 *
 * `bin` is a field rather than a call so that it is fixed at the same moment
 * the other two are. Reading it at the spawn instead would let a cycle's argv
 * and its executable be chosen by different code at different times, which is
 * the same failure one step further down.
 *
 * Three implementations: Claude Code, Codex, and Pi for every local run.
 */
export interface CycleAdapter {
  /**
   * The executable a work cycle spawns. It is passed through `spawnCommand`,
   * never handed to `spawn` directly, so the child's `PATH` resolves nothing.
   */
  readonly bin: string;
  /** This cycle's argv, rebuilt per cycle because `--resume` restores little. */
  readonly buildArgs: typeof buildArgs;
  /** One line of its `stream-json` stdout, folded into the cycle's totals. */
  readonly parseLine: (
    runId: string,
    line: string,
    acc: IterationResult,
    onSession: (sessionId: string) => void,
  ) => void;
}
