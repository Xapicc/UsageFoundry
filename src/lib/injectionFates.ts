/**
 * What this app put into a run's window, and what a compaction did to it.
 *
 * Lifted out of `orchestrator.ts`: the compaction survival table — which argv
 * flags carry text into the model's window, and the fate of each when a
 * compaction rewrites the message history — and the notice one compaction
 * leaves on the run's log.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import type { CompactionBoundary } from "./transcripts";

/* ------------------------------------------------------------------ */
/* What a compaction took, read off the argv that put it there          */
/* ------------------------------------------------------------------ */

/**
 * The CLI version Anthropic's compaction survival table pins itself to.
 *
 * The table says which parts of a window survive a compaction — system prompt
 * unchanged, project-root `CLAUDE.md` re-injected from disk, `paths:`-scoped
 * rules lost until a matching file is read again, invoked skill bodies
 * re-injected under a cap, the skill listing not re-injected at all. It is
 * **documentation carrying no measurement of any kind**, and it is pinned here
 * rather than compared against `Dockerfile`'s `CLAUDE_CLI_VERSION` on purpose:
 * what matters is not what this image installs but what version wrote the
 * boundary record being described, which the record itself carries.
 *
 * Sourced at
 * `git show a74a1bb:"proposals/implemented - ContextControl/01-constraints.md"`,
 * which audits the table row by row against this app's own argv.
 */
export const SURVIVAL_TABLE_CLI_VERSION = "2.1.198";

/**
 * One thing this app put into a run's window, and what the table says became of
 * it at a compaction.
 */
export interface WindowInjection {
  /** What it is, in the words an operator reading a run log would recognise. */
  what: string;
  /** The argv flag that carried it. */
  via: string;
  fate: "survives" | "reinjected" | "lost" | "unknown" | "unclassified";
  /** The table's own row, or the reason there is not one. */
  note: string;
}

/**
 * How many values each flag this app emits consumes.
 *
 * The arity is here rather than inferred from "does the next token start with a
 * dash", because `--append-system-prompt` carries *generated text* as its value
 * — every notice — and a value that happened to begin with a dash would
 * otherwise be read as a flag and reported as unclassified. `-p` is `--print`,
 * a switch: the prompt is not its value but the operand after the `--` that
 * ends the argv (`promptArgs`), and `injectionFates` reads it there. `many`
 * consumes up to the next token that starts with a dash, which is what the
 * CLI's own variadic options do — that separator included — and what
 * `--allowedTools` and `--add-dir` are.
 *
 * **Every flag `buildArgs` and `sandboxArgs` emit must appear here.** That is
 * the whole anti-drift property of `injectionFates`: a flag with no entry is
 * reported as unclassified rather than silently dropped from the record, so the
 * first change to `buildArgs` that adds an injection says so on the run's log
 * instead of quietly falling out of it.
 */
const ARGV_ARITY: Record<string, "none" | "one" | "many"> = {
  "-p": "none",
  "--output-format": "one",
  "--verbose": "none",
  "--include-hook-events": "none",
  "--model": "one",
  "--effort": "one",
  "--permission-mode": "one",
  "--forward-subagent-text": "none",
  "--agents": "one",
  "--agent": "one",
  "--allowedTools": "many",
  "--disallowedTools": "many",
  "--append-system-prompt": "one",
  "--plugin-dir": "one",
  "--mcp-config": "one",
  "--add-dir": "many",
  "--resume": "one",
  "--autocompact": "one",
  "--max-budget-usd": "one",
  "--settings": "one",
};

/** Every flag above that carries no text into the model's context window. */
const CARRIES_NO_CONTEXT = new Set([
  // Stream shape and model selection. `--effort` is a reasoning budget, not
  // text: it changes how the model thinks, never what is in its window.
  "--output-format",
  "--verbose",
  "--include-hook-events",
  "--model",
  "--effort",
  "--forward-subagent-text",
  // Capabilities and grants, not text: `--allowedTools` names what skips a
  // prompt, `--add-dir` names a directory the session may reach, and neither
  // puts anything in the window that a compaction could take.
  "--permission-mode",
  "--allowedTools",
  "--disallowedTools",
  "--add-dir",
  // The conversation itself, which is the thing being summarised rather than
  // something injected into it, and the threshold that decides when.
  //
  // `--autocompact` is no longer emitted, but it stays in both this set and
  // `ARGV_ARITY`, because these two describe how to *read* an argv and every
  // cycle spawned before that change stored one carrying the flag. Dropping it here would make those historical rows report
  // an unclassified flag and a stray `200000`.
  "--resume",
  "--autocompact",
  "--max-budget-usd",
  // Hooks, a sandbox write set and the pinned endpoint variables. The table's
  // own row: "Hooks — not applicable; hooks run as code, not context."
  "--settings",
]);

/**
 * Every flag below that this function turns into a row.
 *
 * Held apart from the `switch` that reads them so that the two sets can be
 * checked against `ARGV_ARITY`: a flag with an arity but in neither set is a
 * flag somebody taught this function to *parse* without deciding whether it
 * injects anything, and it reports itself rather than passing as non-context.
 */
const CLASSIFIED_INJECTIONS = new Set([
  "-p",
  "--append-system-prompt",
  "--agents",
  "--agent",
  "--plugin-dir",
  // Here rather than in `CARRIES_NO_CONTEXT` beside `--allowedTools`, and the
  // distinction is the one this table exists to hold: `--allowedTools` names
  // tools that already exist, where an MCP config *adds* tools, and a tool's
  // schema and description are text in the window. The row below says where it
  // lands.
  "--mcp-config",
]);

/**
 * What this run's own argv put in the window, classified against the table.
 *
 * **Derived from the argv rather than from a list of what this app injects**,
 * which is the difference between a record that stays true and one that is
 * wrong the first time `buildArgs` changes. A cycle spawned without plugins
 * reports no skills; a cycle spawned with three plugin directories reports
 * three; and a flag this function has never been taught reports itself as
 * unclassified.
 *
 * Unclassified rows sort first, because `log()` cuts a message at
 * `MAX_LOG_CHARS` and the one row that asks somebody to do something is the one
 * that must not be the row that got cut.
 *
 * Nothing here is measured. Every `note` is the vendor's documentation quoted
 * back, and `compactionNotice` is what says so — no caller should render these
 * rows without it.
 */
export function injectionFates(argv: readonly string[]): WindowInjection[] {
  const rows: WindowInjection[] = [];
  const unclassified: WindowInjection[] = [];
  const pluginDirs: string[] = [];
  let appendedPrompt: string | null = null;
  let agentDefinition = false;
  let agentName: string | null = null;
  let mcpConfig = false;
  let prompt: string | null = null;
  let unknownFlag: string | null = null;
  let previousFlag: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];

    // The end of the options, as the CLI reads it: every token after it is an
    // operand, and the one operand a cycle carries is its prompt. Anything
    // further would be a flag pushed after `promptArgs`, which the CLI would
    // take as a second operand and ignore, so it is reported rather than read.
    if (flag === "--") {
      prompt = argv[i + 1] ?? "";
      for (const extra of argv.slice(i + 2)) {
        unclassified.push({
          what: `a value this function did not expect: ${extra}`,
          via: "--",
          fate: "unclassified",
          note: "Only the prompt belongs after `--`; the CLI reads anything else there as an operand, not a flag.",
        });
      }
      break;
    }

    const arity = ARGV_ARITY[flag];

    if (arity === undefined) {
      if (flag.startsWith("-")) {
        unknownFlag = flag;
        unclassified.push({
          what: `whatever ${flag} carries`,
          via: flag,
          fate: "unclassified",
          note:
            "This app emits it and nothing here has a row for it. Give it one, or record in `ARGV_ARITY` and `CARRIES_NO_CONTEXT` that it carries no context.",
        });
      } else if (unknownFlag === null) {
        // A bare token that did not follow an unknown flag followed a *known*
        // one, which means the arity recorded for it is short — and that is the
        // failure that silently turns a value into a flag and back again. One
        // row per unknown flag, so an unknown flag's own values do not each add
        // one.
        unclassified.push({
          what: `a value this function did not expect: ${flag}`,
          via: previousFlag ?? flag,
          fate: "unclassified",
          note: "`ARGV_ARITY` records fewer values for this flag than the argv carries.",
        });
      }
      continue;
    }

    unknownFlag = null;
    previousFlag = flag;

    const values: string[] = [];
    if (arity === "one") {
      values.push(argv[i + 1] ?? "");
      i += 1;
    } else if (arity === "many") {
      // Stops at any token starting with a dash, as the CLI's own parser does:
      // the next flag, or the `--` before the prompt, and a scan that ran past
      // that separator would record the prompt as a tool. Every variadic value
      // this app emits is a tool name or an absolute path, so none can be
      // mistaken for a flag.
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        values.push(argv[i + 1]);
        i += 1;
      }
    }

    switch (flag) {
      case "--append-system-prompt":
        appendedPrompt = values[0] ?? "";
        break;
      case "--agents":
        agentDefinition = true;
        break;
      // A name, carrying no text of its own — but the definition it selects
      // becomes the session's system prompt, so the row belongs to `--agents`
      // and this is only what makes the line readable.
      case "--agent":
        agentName = values[0] ?? null;
        break;
      case "--plugin-dir":
        if (values[0]) pluginDirs.push(values[0]);
        break;
      case "--mcp-config":
        mcpConfig = true;
        break;
    }

    if (!CARRIES_NO_CONTEXT.has(flag) && !CLASSIFIED_INJECTIONS.has(flag)) {
      unclassified.push({
        what: `whatever ${flag} carries`,
        via: flag,
        fate: "unclassified",
        note:
          "This function parses it and has not decided whether it injects anything. Give it a row, or name it in `CARRIES_NO_CONTEXT`.",
      });
    }
  }

  if (appendedPrompt !== null) {
    rows.push({
      what: `the appended system prompt (${appendedPrompt.length} characters)`,
      via: "--append-system-prompt",
      fate: "survives",
      note: "System prompt and output style — unchanged; not part of message history.",
    });
  }

  if (agentDefinition) {
    rows.push({
      what: agentName
        ? `the definition of the agent this run is, "${agentName}"`
        : "the definition of the agent this run is",
      via: "--agents",
      fate: "survives",
      note: "Same row: it becomes the session's system prompt, which is not part of message history.",
    });
  }

  if (mcpConfig) {
    // The path on the argv carries nothing; what it causes is a tool list, and
    // a tool list is in the request rather than in message history — the same
    // place the appended prompt sits and for the same reason it survives. The
    // *results* of calling one are message history and are not this row: they
    // are indistinguishable from any other tool's output once they are in the
    // conversation, which is what the `-p` row already says about everything a
    // summariser rewrites.
    rows.push({
      what: "the definitions of the taskboard tools this run was given",
      via: "--mcp-config",
      fate: "survives",
      note: "Tool definitions — unchanged; sent with every request rather than being part of message history.",
    });
  }

  for (const dir of pluginDirs) {
    rows.push({
      what: `skill bodies from ${dir}`,
      via: "--plugin-dir",
      fate: "reinjected",
      note:
        "Invoked skill bodies — re-injected, capped at 5,000 tokens per skill and 25,000 in total, oldest dropped first, and a truncated body keeps the start of the file.",
    });
    rows.push({
      what: `the listing that told this cycle those skills exist (${dir})`,
      via: "--plugin-dir",
      fate: "lost",
      note:
        "The skill listing itself is not re-injected. A cycle that had not yet invoked a skill loses the entry saying it is there.",
    });
  }

  if (prompt !== null) {
    rows.push({
      what: `this work cycle's prompt (${prompt.length} characters), and any ending contract inside it`,
      via: "-p",
      fate: "unknown",
      note:
        "No row in the table. Message history is the thing a compaction rewrites, so what is left of it is whatever the summariser kept.",
    });
  }

  return [...unclassified, ...rows];
}

/**
 * One log line for a compaction, and the sentence that keeps it honest.
 *
 * The honesty is the point of the function rather than a caveat on it. The
 * classification above is a vendor table with no measurement behind it, pinned
 * to one CLI version, and the record being described says which version
 * actually compacted the conversation. Where those differ — which is every
 * install of this app today, since it pins a later CLI — the notice has to read
 * as a hypothesis, because an operator who takes it as a reading of their own
 * install will trust a row that was never tested here.
 *
 * It states no judgement about the conversation and quotes none of it: what was
 * summarised is between the run and its own agent, and this app does not read
 * it. `preTokens`/`postTokens` are the summariser's accounting of a window and
 * are never a cost — nothing in this notice reaches `runs.spent_usd`, a
 * snapshot or a guard.
 */
export function compactionNotice(
  boundary: CompactionBoundary,
  injections: readonly WindowInjection[],
): string {
  const seconds = (boundary.durationMs / 1000).toFixed(0);
  const trigger = boundary.trigger || "an unnamed trigger";
  const head =
    `Claude Code compacted this run's conversation (${trigger}): ` +
    `${boundary.preTokens.toLocaleString("en-US")} tokens summarised down to ` +
    `${boundary.postTokens.toLocaleString("en-US")}, taking ${seconds}s.`;

  const version = boundary.cliVersion || "an unreported version";
  const basis =
    boundary.cliVersion === SURVIVAL_TABLE_CLI_VERSION
      ? `Anthropic documents the following for CLI ${SURVIVAL_TABLE_CLI_VERSION}, which is the version that compacted this conversation. It is documentation and not a measurement of this install.`
      : `What follows is what Anthropic documents for CLI ${SURVIVAL_TABLE_CLI_VERSION}; this conversation was compacted by ${version}. Nothing here was measured on this install, so read every line as a hypothesis about it.`;

  const lines = injections.map((i) => `  ${i.fate}: ${i.what} (${i.via}) — ${i.note}`);

  return [head, basis, ...lines].join("\n");
}
