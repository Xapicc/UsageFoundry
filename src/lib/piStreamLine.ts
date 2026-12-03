/**
 * One line of a Pi cycle's `--mode json` stdout, folded into the cycle's
 * totals.
 *
 * Lifted out of `orchestrator.ts`: `handlePiStreamLine` and
 * `piToolForLog`. Everything a local run's cycle writes to the run's log
 * flows through it, the way `handleStreamLine` is that for Claude Code.
 *
 * `orchestrator.ts` re-exports the name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import type { IterationResult } from "./cycleInvocation";
import { clipToolInput, toolArgs } from "./logLine";
import { emit, log, noteUnknownStreamEvent } from "./runEvents";
import { toolResultText } from "./streamLine";

/**
 * One line of a Pi cycle's `--mode json` stdout, folded into the cycle's totals.
 *
 * Read off events measured on Pi 1.7.0 against Splash (2026-11-28) and Pi's
 * json.md, the same way `handleCodexStreamLine` reads Codex's:
 *
 * - The **session header** names the session, once, first.
 * - **`message_end`** carries each completed message whole. An assistant one is
 *   the turn's text, its usage and its stop reason; the `message_update` deltas
 *   before it are skipped, because a row per delta would fill `run_events` and
 *   their usage stays zero until the end on a server that reports it late.
 * - A server error is **not** a non-zero exit: Pi exits 0 with the failed turn
 *   as an assistant message whose `stopReason` is `error` (measured against a
 *   refused connection), after up to three retries of its own. So the error is
 *   latched off that message, and a later turn that completed clears it — last
 *   write wins, `handleCodexStreamLine`'s rule for retry notices.
 * - **`agent_settled`** is the terminal event, not `agent_end`, which retries
 *   and compaction can follow. A killed cycle ends without one (measured), so
 *   `sawResult` stays false and the loop reads it as a cycle that did not
 *   finish, as it does a killed Claude cycle.
 *
 * Tool calls are written at `tool_execution_start` under Claude Code's names
 * and with its `file_path` (`piToolForLog`), because the touched-files reading
 * and the feed key on those; only a failed result is written, `toolResultFailures`'
 * rule that `run_events` records failures rather than every output.
 *
 * Money stays zero, `providerReportsSpend`'s rule: Pi's own `cost` is computed
 * from the zero rates `piModelsJson` writes, so it is not a reading.
 */
function handlePiStreamLine(
  runId: string,
  line: string,
  acc: IterationResult,
  onSession: (sessionId: string) => void,
) {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line);
  } catch {
    // Pi's stdout is reserved for JSONL (its json.md), so this is the format
    // moving; the bytes are the only evidence there is.
    log(runId, line, { stream: "stdout" });
    return;
  }
  const type = String(ev.type ?? "");
  switch (type) {
    case "session": {
      const sessionId = ev.id;
      if (typeof sessionId === "string" && sessionId && sessionId !== acc.sessionId) {
        acc.sessionId = sessionId;
        onSession(sessionId);
      }
      return;
    }

    // Known and carrying nothing this app reads; named so that they are not
    // reported as unrecognised. `message_update` is every streamed delta.
    case "message_update":
    case "message_start":
    case "agent_start":
    case "agent_end":
    case "turn_start":
    case "tool_execution_update":
    case "queue_update":
    case "entry_appended":
    case "session_info_changed":
    case "thinking_level_changed":
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
    case "compaction_start":
      return;

    case "turn_end":
      acc.resultTurns = (acc.resultTurns ?? 0) + 1;
      return;

    case "message_end": {
      const message = (ev.message ?? {}) as Record<string, unknown>;
      if (message.role !== "assistant") return;
      const usage = (message.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      // Tokens placed, each counted once: `cacheRead` is the same token read
      // again and was about 95% of this sum, which made `maxRunTokens` useless
      // for a local run (metering/attribution.md, "tokens placed"). `reasoning`
      // is already inside `output` (Pi's message-types.md), so it is not added.
      acc.tokens += n(usage.input) + n(usage.output) + n(usage.cacheWrite);
      // The resident window of this turn, last one wins: `startsFresh` asks what
      // resuming would cost, which is the state the last turn left.
      const window = n(usage.input) + n(usage.cacheRead) + n(usage.cacheWrite);
      if (window > 0) acc.contextTokens = window;

      const stopReason = String(message.stopReason ?? "");
      if (stopReason === "error" || stopReason === "aborted") {
        const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : stopReason;
        acc.isError = true;
        acc.apiError = errorMessage;
        acc.errorText = errorMessage;
        return;
      }
      // A turn that completed retires whatever an earlier attempt latched.
      acc.isError = false;
      acc.apiError = null;
      acc.errorText = null;
      // Not an error to Pi's JSON mode, which exits 0 on it (its text mode
      // exits 1): the reply simply stops, and the cycle ends on it looking
      // like one that chose to.
      if (stopReason === "length") {
        log(
          runId,
          "Pi's reply was cut off at the output limit the model is declared with, so this turn ended on an unfinished reply.",
          { stream: "stdout" },
        );
      }
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks as Array<Record<string, unknown>>) {
        if (block?.type !== "text" || typeof block.text !== "string" || !block.text.trim()) continue;
        acc.finalText = block.text;
        emit({ runId, ts: Date.now(), kind: "assistant", payload: { text: block.text } });
      }
      return;
    }

    case "tool_execution_start": {
      const id = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      const tool = piToolForLog(String(ev.toolName ?? "tool"), ev.args);
      if (id) acc.toolCalls.set(id, { name: tool.name, command: toolArgs(tool.input) });
      const stored = clipToolInput(tool.input);
      emit({
        runId,
        ts: Date.now(),
        kind: "tool",
        payload: {
          name: tool.name,
          input: stored.input,
          ...(stored.truncatedFrom !== undefined ? { truncatedFrom: stored.truncatedFrom } : {}),
        },
      });
      return;
    }

    case "tool_execution_end": {
      if (ev.isError !== true) return;
      const id = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      const call = id ? acc.toolCalls.get(id) : undefined;
      const result = (ev.result ?? {}) as Record<string, unknown>;
      emit({
        runId,
        ts: Date.now(),
        kind: "tool_error",
        payload: {
          name: call?.name ?? String(ev.toolName ?? "tool"),
          command: call?.command ?? "",
          text: toolResultText(result.content),
          toolUseId: id,
        },
      });
      return;
    }

    case "compaction_end": {
      // Read off the stream, which a Claude cycle's compactions never were for a
      // local run: those were looked for in the meters' transcripts, where a
      // local session is not.
      const outcome = (ev.result ?? null) as Record<string, unknown> | null;
      const reason = typeof ev.reason === "string" ? ev.reason : "threshold";
      const before = typeof outcome?.tokensBefore === "number" ? outcome.tokensBefore : null;
      const after = typeof outcome?.estimatedTokensAfter === "number" ? outcome.estimatedTokensAfter : null;
      log(
        runId,
        outcome
          ? `Pi compacted this conversation (${reason})${
              before !== null && after !== null
                ? `: about ${before.toLocaleString("en-US")} tokens before and ${after.toLocaleString("en-US")} after`
                : ""
            }.`
          : `Pi could not compact this conversation (${reason}): ${String(ev.errorMessage ?? (ev.aborted ? "aborted" : "no reason given"))}.`,
        { stream: "stdout" },
      );
      return;
    }

    case "auto_retry_start":
      log(
        runId,
        `Pi is retrying a request to the local server (attempt ${String(ev.attempt ?? "?")} of ${String(ev.maxAttempts ?? "?")}): ${String(ev.errorMessage ?? "")}`,
        { stream: "stdout" },
      );
      return;

    case "auto_retry_end":
      if (ev.success === false) {
        const finalError = typeof ev.finalError === "string" ? ev.finalError : "the local server did not answer";
        acc.isError = true;
        acc.apiError = finalError;
        acc.errorText = finalError;
      }
      return;

    case "agent_settled":
      acc.sawResult = true;
      acc.subtype = acc.isError ? "error" : ev.aborted === true ? "aborted" : "success";
      return;

    default:
      noteUnknownStreamEvent(runId, "Pi", type, ev, acc);
  }
}

/**
 * A Pi tool call as the log and the touched-files reading name a Claude one:
 * `Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob`, `LS`, with the path as
 * `file_path`. Pi's own input is kept beside it, so nothing it said is lost.
 * An MCP tool is `mcp__<server>__<tool>` in both CLIs and passes unchanged.
 */
export function piToolForLog(name: string, args: unknown): { name: string; input: unknown } {
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const withPath = () => (typeof input.path === "string" ? { file_path: input.path, ...input } : input);
  switch (name) {
    case "read":
      return { name: "Read", input: withPath() };
    case "write":
      return { name: "Write", input: withPath() };
    case "edit":
      return { name: "Edit", input: withPath() };
    case "bash":
      return { name: "Bash", input };
    case "grep":
      return { name: "Grep", input };
    case "find":
      return { name: "Glob", input };
    case "ls":
      return { name: "LS", input };
    default:
      return { name, input: args };
  }
}

export { handlePiStreamLine };
