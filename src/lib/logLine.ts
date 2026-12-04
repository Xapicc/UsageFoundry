/**
 * One run event as the live log renders it.
 *
 * Every event used to be a single monospace string, coloured by kind and
 * prefixed with a glyph from a private alphabet (`⇢ ⌫ ⊕ ⇄ ⇥ ⌕`) that nothing on
 * the page explained. But the feed carries two different kinds of statement —
 * what the agent said, and what this app did about it — and rendering both at
 * one size in one typeface is why a reader scrolls past the prose looking for
 * it. `voice` is that split, and it is the only thing the renderer branches on.
 *
 * Pure and client-safe — no node builtins — for the reason `cycles.ts` is: it
 * runs in the browser over the replayed event stream.
 */

import type { RunEventDTO, SandboxRefusalKindDTO } from "./apiTypes";
import { fmtPct, fmtUSD } from "./format";
import { describeMcpServers, mcpServersOfInit } from "./mcpStatus";

/**
 * What kind of statement a line is, which is what decides how it is set.
 *
 * `subagent` is prose like `agent` and is deliberately not the same voice: a
 * delegated turn is somebody else answering a question the main thread asked,
 * and a log that sets the two identically is a transcript of a conversation
 * with no speaker labels. It is what the reader has to be able to tell apart —
 * a report that silently interleaves two voices is worse than one that omits
 * the second.
 *
 * That is the turn a session **delegated**, which since the move to `--agent` is
 * a different thing from the agent a session **is**. Nothing here reads the
 * run's own agent: the split is `parent_tool_use_id` and only that, so a run
 * started as the reviewer still sets its own words as `agent` and only what it
 * hands off as `subagent`. Whether a `--agent` session delegates at all is
 * unmeasured; if it never does, this voice goes quiet rather than wrong, and it
 * still covers the ambient definitions that reach every child regardless.
 */
export type LogVoice = "agent" | "subagent" | "tool" | "cycle" | "system";

export type LogTone = "neutral" | "ok" | "warn" | "danger" | "accent";

export interface LogEntry {
  voice: LogVoice;
  tone: LogTone;
  /** The tool's name, or what a system row is about. Null for agent prose. */
  label: string | null;
  /**
   * The body. Blank only on a tool call that carried no arguments — an object
   * with no own enumerable keys, per `toolArgs` below.
   */
  text: string;
  /**
   * Evidence too long to be the row's body, drawn folded beneath it. Only a
   * work cycle carries one — the prompt it was sent, which the `iteration`
   * event has always stored and no row drew, so what an injection put in front
   * of the agent could not be read off the run it was put in front of.
   */
  detail?: string;
}

/**
 * The fields a tool call is actually about, in the order they win.
 *
 * Deliberately a list of *field* names rather than a table of tool names: the
 * CLI's tool set moves, and a tool this app has never heard of still has a
 * `command` or a `file_path` on it. Anything with none of them falls back to
 * the raw JSON, which is what every call rendered as before.
 */
const HEADLINE_FIELDS = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
  "path",
] as const;

/**
 * The headline fields that name a *file on disk*, in the order they win.
 *
 * A subset of `HEADLINE_FIELDS` and typed as one, so a field renamed there stops
 * this compiling rather than quietly emptying the reader that scans for it —
 * which is the failure the docblock above already guards against by keying on
 * field names rather than tool names, and which a second hand-written list here
 * would reintroduce.
 *
 * `path` is deliberately absent even though it is a headline field: on `Glob`
 * and `Grep` it is the *directory* a search ran in, and a directory sitting in a
 * list of touched files is a different kind of thing wearing the same row.
 */
export const TOOL_FILE_FIELDS: readonly (typeof HEADLINE_FIELDS)[number][] = [
  "file_path",
  "notebook_path",
];

const MAX_ARG = 160;

/**
 * One line, bounded. A heredoc in a `Bash` call arrives with its newlines
 * intact and the log wraps, so an unflattened command pushed everything after
 * it off the visible region.
 */
function clip(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > MAX_ARG ? `${flat.slice(0, MAX_ARG - 1)}…` : flat;
}

/**
 * What a tool call is about, in one bounded line.
 *
 * Exported because the stream parser retains the same string: a `tool_result`
 * names only the id of the call it answers, so the failure event has to carry
 * the command with it, and "which field names a call" must have one definition
 * — two would drift with nothing reporting it, and the second would be the one
 * an operator reads next to a 403.
 *
 * An object with no own enumerable keys returns `""` rather than the literal
 * `"{}"`: that is the true statement about a tool declared with no parameters
 * (`list_my_tasks` and its neighbours in `route.ts`), and the caller already
 * renders a blank body as no body at all. An object that *does* carry fields,
 * none of them a headline one, still falls through to its raw JSON — that
 * string is the only thing the reader has for such a call, and hiding it to
 * match the empty case would lose the call rather than describe it plainly.
 */
export function toolArgs(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return clip(input);
  if (typeof input !== "object") return clip(String(input));

  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).length === 0) return "";
  for (const key of HEADLINE_FIELDS) {
    const value = fields[key];
    if (typeof value === "string" && value.trim() !== "") return clip(value);
  }
  return clip(JSON.stringify(input) ?? "");
}

/** Serialised length a stored tool input is cut to. Documented in Settings. */
export const MAX_TOOL_INPUT_CHARS = 4_000;

/**
 * Longest log line stored, before it is cut and marked.
 *
 * The other unbounded write into `run_events`: every stderr chunk an agent's
 * child produces becomes a row, so a run that builds anything writes its whole
 * build output into the database one chunk at a time. Larger than a tool input
 * because this is prose a person reads rather than a structure only
 * `toolArgs` looks at, and because the app's own sentences go through the same
 * door and must never be the thing that gets cut.
 */
export const MAX_LOG_CHARS = 8_000;

/** Longest single string value kept inside one, before it is cut. */
export const MAX_TOOL_FIELD_CHARS = 1_000;

/**
 * A tool call's input, bounded, for storage rather than for display.
 *
 * `run_events` keeps `b.input` whole, and for a `Write` or an `Edit` that input
 * *is* the file — `old_string` and `new_string` in full — so the log grows at
 * the byte volume of everything the agents write. Nothing ever read it whole:
 * `describeEvent` renders `toolArgs(input)`, one clipped line, and always has.
 *
 * So the cut is made where the bytes are, and it is made in an order that keeps
 * the line the reader sees: the headline fields go in first, exactly the ones
 * `toolArgs` picks between and in its order, then whatever else fits. Each
 * string is cut at `MAX_TOOL_FIELD_CHARS` — well under the total — so the field
 * that names the call can never be the one the budget runs out on.
 *
 * `truncatedFrom` is the serialised length before any of that, and it is
 * returned rather than folded into the object because it belongs on the event
 * payload beside the input: a short input and a shortened one must not look
 * alike, which is the same reason `runEvents` reports `dropped` on a replay it
 * cut and `diff.ts` counts the files it left out.
 *
 * Here rather than beside the sweep for `toolArgs`' own reason — this is the
 * second reader of "which field names a call", and two lists would drift with
 * nothing reporting it.
 */
export function clipToolInput(input: unknown): {
  input: unknown;
  truncatedFrom?: number;
} {
  // A value that will not serialise is recorded as the call with no arguments,
  // which is the true statement about it. Nothing off the stream can be one —
  // it arrives from `JSON.parse` — but this is on the path of every tool call
  // of every cycle, and `emit` is on the path of every status transition, so a
  // throw here would take a run's whole log with it and then the run.
  const raw = serialise(input);
  if (raw === undefined) return { input: null };
  if (raw.length <= MAX_TOOL_INPUT_CHARS) return { input };

  if (typeof input !== "object" || input === null) {
    // A bare string or number that is somehow this long: cut the value itself,
    // since there are no fields to choose between.
    return {
      input: typeof input === "string" ? cutTo(input, MAX_TOOL_FIELD_CHARS) : input,
      truncatedFrom: raw.length,
    };
  }

  const fields = input as Record<string, unknown>;
  const rest = Object.keys(fields).filter(
    (k) => !(HEADLINE_FIELDS as readonly string[]).includes(k),
  );

  const kept: Record<string, unknown> = {};
  let spent = 2; // the braces
  for (const key of [...HEADLINE_FIELDS, ...rest]) {
    if (!(key in fields)) continue;
    const value = fields[key];
    const cut = typeof value === "string" ? cutTo(value, MAX_TOOL_FIELD_CHARS) : value;
    const serialised = serialise(cut);
    // A value that will not serialise at all (a function, undefined) is left
    // out rather than stored as the string "undefined".
    if (serialised === undefined) continue;
    const cost = key.length + serialised.length + 4;
    if (spent + cost > MAX_TOOL_INPUT_CHARS) continue;
    kept[key] = cut;
    spent += cost;
  }

  return { input: kept, truncatedFrom: raw.length };
}

/** Longest `output`, `stdout` or `stderr` kept on a stored hook row, before it is cut. */
export const MAX_HOOK_FIELD_CHARS = 2_000;

const HOOK_PRINTED_FIELDS = ["output", "stdout", "stderr"] as const;

/**
 * A `hook_*` stream event, bounded, for storage rather than for reading.
 *
 * On the pinned CLI a `hook_response` carries what the hook printed three
 * times: `stdout`, `stderr`, and `output`, which is the two together. So a
 * hook that prints on every tool call — the catch-all `PostToolUse` this
 * install runs — wrote about twice what it printed into `run_events` per call,
 * and those rows spend the replay's 4 MB / 2,000-row budget and the live tile's
 * fifty-event tail on text nothing draws. `hookInjection` and `hookRefusal`
 * read the event as the CLI sent it, so the readable line is not the thing
 * this cuts; the cap equals the line's own so the row never holds less than the
 * line shows.
 *
 * Returns `ev` itself when nothing is over the cap, and a copy otherwise: the
 * caller still reads the original after storing this one.
 */
export function clipHookEvent<T extends object>(ev: T): T {
  const fields = ev as Record<string, unknown>;
  let clipped: Record<string, unknown> | null = null;
  for (const key of HOOK_PRINTED_FIELDS) {
    const value = fields[key];
    if (typeof value !== "string" || value.length <= MAX_HOOK_FIELD_CHARS) continue;
    clipped ??= { ...fields };
    clipped[key] = cutTo(value, MAX_HOOK_FIELD_CHARS);
  }
  return (clipped ?? ev) as T;
}

/** Cut a string to `max` characters, marking that something followed. */
export function cutTo(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** JSON, or undefined for a value that cannot be one. Never throws. */
function serialise(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * One clause per sandbox condition, and none of them says "denied".
 *
 * Every marker `sandbox.ts` recognises is a sandbox that is *not working*
 * rather than a policy that refused a path, and a row that said the second
 * about the first would send an operator to edit an allowlist that was never
 * consulted. The wording is deliberately as narrow as the evidence.
 */
const SANDBOX_REASON: Record<SandboxRefusalKindDTO, string> = {
  "seccomp-unavailable":
    "the seccomp applier is missing, so unix socket access is not restricted",
  "sandbox-unavailable": "a sandbox was required here and could not start",
  "dependency-missing": "the sandbox's own dependencies are not installed",
  // The one clause here that is about a *tool call that did not happen*: bwrap
  // exits before it execs the command, so the words after this on the row are
  // what the agent was trying to do rather than what it did.
  //
  // "or its mounts" is load-bearing and was added the day the rest of this
  // sentence stopped being true: every one of this install's failures since
  // 2026-08-25 is a mount bubblewrap could not prepare rather than a namespace
  // it could not create, and a row that named only the second would read as a
  // seccomp problem to anyone who has met one. Which of the two it was is on
  // the `tool_error` row directly above in bwrap's own words, and the lever for
  // each is on the settings page's Sandbox row, which is where an operator with
  // a file to edit is going anyway.
  "bwrap-failed":
    "bubblewrap could not build the namespace the sandbox needs, or its mounts, so this command never ran",
  "sandbox-message": "the CLI's Linux sandbox reported this",
};

/**
 * The prefixes a `log` row may be attributed to a plugin by name.
 *
 * A plugin registered through `--plugin-dir` has exactly one channel back to
 * the operator — its hooks' stderr — and that arrives here as a `log` row
 * carrying the text and nothing else. No field on the event says which child
 * wrote it, so this list is the whole of what tells a plugin's sentence apart
 * from a chunk of `npm ci` output, and the question that answers is the one an
 * operator actually has: whether the plugin ran this cycle at all.
 *
 * A closed list rather than a `^([a-z][a-z0-9-]+): ` pattern, because the two
 * are wrong in unequal directions. Build output is full of that shape —
 * `error:`, `warning:`, `note:`, `fatal:`, and a bare `TypeError:` from
 * anything that threw — and each toolchain a run builds with has its own
 * vocabulary of them, so the denylist a pattern would need is not boundable.
 * Every miss on it puts a plugin's name on a sentence a compiler wrote, which
 * is worse than no label at all: it answers "did the plugin run" with a yes it
 * invented. A name *missing* from this list costs only the row it would have
 * labelled, which renders exactly as it did before any of this existed. So a
 * plugin joins by being added here, and forgetting is the cheap mistake.
 *
 * Not derived from the registered `--plugin-dir` paths: a directory's name is
 * not what its hooks print, this file runs in the browser where no such list
 * exists, and a plugin whose lines are already in the database outlives its
 * registration.
 */
const PLUGIN_PREFIXES = ["winnow"] as const;

/**
 * The plugin a `log` row belongs to and what it said, or null for anything
 * else — which is nearly every row.
 *
 * The separator is a colon *and a space*, so `winnow:/tmp/x` stays a path
 * rather than a plugin speaking. The remainder has to survive as well: a bare
 * prefix is attributed to nobody, because a blank `text` means "a tool call
 * that carried no arguments" everywhere else in this file.
 *
 * Stripped per line rather than once, because stderr reaches `run_events` one
 * *chunk* per row and not one line (`orchestrator.ts`'s `child.stderr.on("data")`
 * handler inside `runIteration`), so a hook that wrote twice inside one tick is
 * one row with the prefix on both lines. A row whose *first* line is somebody
 * else's is left unlabelled: a chunk that mixes a plugin's words with a
 * compiler's belongs to neither.
 */
function pluginLine(message: string): { plugin: string; text: string } | null {
  for (const plugin of PLUGIN_PREFIXES) {
    const prefix = `${plugin}: `;
    if (!message.startsWith(prefix)) continue;
    const text = message
      .split("\n")
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
      .join("\n")
      .trim();
    return text === "" ? null : { plugin, text };
  }
  return null;
}

/**
 * An MCP tool's wire name, in words: `mcp__<server>__<tool>` becomes
 * `<server>:<tool>`. Every other name — everything the CLI ships that is not
 * an MCP call — is returned exactly as it arrived.
 *
 * The CLI reports an MCP call under the literal key its config registers the
 * server as, and this app's own tools arrive as `mcp__uf__list_my_tasks`
 * because `writeMcpConfig` (`chat.ts`) names the server `uf`. Every other row
 * in this feed is written in words, which is what makes that raw protocol
 * name read as a fault rather than a successful call. `:` rather than the `›`
 * a tool row already spends on attributing a call to a sub-agent or an assist
 * (`sub-agent › Grep`, `assist › Bash`): a second `›` here would read as a
 * second hop of delegation — `sub-agent › uf › list_my_tasks` — rather than
 * one speaker naming one tool.
 *
 * Matched on the `mcp__…__…` shape rather than on `uf` by name, for
 * `HEADLINE_FIELDS`' own reason: a third-party MCP server an operator points
 * the CLI at gets the same treatment without this file ever learning its
 * name. The split lands at the *first* `__` after the prefix, which is right
 * as long as the server's own name carries no double underscore — true of
 * every server this app registers; a hand-configured one that does splits in
 * the wrong place rather than not at all.
 */
export function toolDisplayName(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]}:${m[2]}` : name;
}

/**
 * What an out-of-cycle child is called on the log, from its `assist` field.
 *
 * One mapping for the two places that name one — the row saying it started and
 * finished, and the prefix on every tool call it made — because a check whose
 * own calls are filed under a different word is two children as far as anyone
 * reading the log is concerned. `review` is the fallback rather than a fourth
 * word: that kind predates the field and its rows carry none.
 */
function assistWord(assist: unknown): string {
  return assist === "resolve" ? "resolve" : assist === "validate" ? "check" : "review";
}

/** How loudly a hand-driven transition should read. */
function statusTone(status: unknown): LogTone {
  if (status === "failed") return "danger";
  if (
    status === "paused" ||
    status === "waiting-for-stack" ||
    status === "blocked" ||
    status === "stopped" ||
    // Typed `unknown`, so nothing here is a compile error and a missing member
    // falls quietly to `neutral` — which for this one would put the line that
    // says a person is being asked at the same weight as a status change nobody
    // needs to read.
    status === "needs-review"
  ) {
    return "warn";
  }
  return "neutral";
}

/** The `iteration` event's holdout record says this run had files to be shown and was not. */
function isHeldOutWithPaths(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const r = v as { arm?: unknown; paths?: unknown };
  return r.arm === "holdout" && typeof r.paths === "number" && r.paths > 0;
}

/**
 * Null for an event with nothing to show — a blank content block, or the CLI's
 * own `system:` chatter, which is noise *in a feed* once a run is underway.
 *
 * Noise here is not noise everywhere, and the drop below is not a statement
 * that the rows are worthless: `runTasks.ts` reduces the `system:task_*` ones
 * into the run page's background-task panel. A task's five state changes are a
 * header somebody keeps, not five more lines to scroll past — which is the
 * whole reason they leave by this door and arrive by that one.
 *
 * The switch has no `default`, on purpose: every kind is handled by name, so
 * adding one to `RunEventDTO` is a compile error here rather than a line that
 * silently renders as nothing.
 */
export function describeEvent(e: RunEventDTO): LogEntry | null {
  const p = e.payload ?? {};

  switch (e.kind) {
    case "iteration":
      return {
        voice: "cycle",
        tone: "neutral",
        label: `Work cycle ${p.n}`,
        text: p.resuming
          ? "continuing the same conversation"
          : // Said only of the arm that was not shown it: the shown arm's list
            // is in the prompt below, and without this two runs on one
            // repository read as if one had simply been given a shorter prompt.
            isHeldOutWithPaths(p.priorReads)
            ? "files earlier runs read held back, for the holdout"
            : "",
        ...(typeof p.prompt === "string" && p.prompt !== ""
          ? { detail: p.prompt }
          : {}),
      };

    case "assistant": {
      // Claude Code emits one event per content block and a trailing empty one
      // is routine; as a line it was a gap in the feed with a timestamp on it.
      const text = String(p.text ?? "").trim();
      return text === ""
        ? null
        : { voice: "agent", tone: "neutral", label: null, text };
    }

    case "subagent": {
      const text = String(p.text ?? "").trim();
      return text === ""
        ? null
        : {
            voice: "subagent",
            tone: "neutral",
            // The sub-agent's own name when the `Task` call that opened it was
            // seen this cycle, and the bare word otherwise — a stream the
            // browser joined late, or a call whose input named no type. Never a
            // tool-use id: that is an identifier for this app, not a speaker.
            label: String(p.name ?? "sub-agent"),
            text,
          };
    }

    case "tool": {
      const tool = toolDisplayName(String(p.name ?? "tool"));
      // What was stored is bounded (see `clipToolInput`), so the line says when
      // it is looking at a shortened input. A short call and a shortened one
      // reading alike is the failure `runEvents` already avoids on a replay it
      // had to cut.
      const args = toolArgs(p.input);
      const shortened = typeof p.truncatedFrom === "number";
      return {
        voice: "tool",
        tone: "neutral",
        // A call a sub-agent made is still a tool call and is set as one — but
        // it is attributed, because a `Grep` sitting between two of the main
        // thread's lines otherwise reads as the main thread's. The name comes
        // from the `Task` call that opened it; a delegation whose call was not
        // seen falls back to the bare word rather than to nothing, since "some
        // sub-agent" is the true statement and "the main thread" is not.
        //
        // An assist's call is attributed the same way and ahead of it, because
        // it is the further-away speaker of the two: a check reads the branch
        // while the run that asked for it is still mid-cycle, so its lines land
        // *interleaved* with the run's own rather than after them. The two
        // cannot both be set — an assist is a `-p` child of this app and its
        // calls arrive with no `Task` above them.
        label: p.assist
          ? `${assistWord(p.assist)} › ${tool}`
          : p.parentToolUseId
            ? `${String(p.subagent ?? "sub-agent")} › ${tool}`
            : tool,
        text: shortened
          ? [args, "input shortened for storage"].filter(Boolean).join(" · ")
          : args,
      };
    }

    case "tool_error": {
      const tool = toolDisplayName(String(p.name ?? "tool"));
      // Attributed the way a delegated call is, and for that reason: a failed
      // `Bash` sitting between two of the main thread's lines otherwise reads
      // as the main thread's.
      const who = p.parentToolUseId
        ? `${String(p.subagent ?? "sub-agent")} › ${tool}`
        : tool;
      const command = String(p.command ?? "").trim();
      // A system row rather than a tool one: the tool voice is a chip and a
      // muted line with no tone on it, which is what every call that worked
      // looks like. This is the line the reader came for.
      return {
        voice: "system",
        tone: "danger",
        label: "tool failed",
        text: [command ? `${who}: ${command}` : who, String(p.text ?? "").trim()]
          .filter(Boolean)
          .join(" — "),
      };
    }

    case "sandbox": {
      const tool = toolDisplayName(String(p.name ?? "tool"));
      const command = String(p.command ?? "").trim();
      // This row sits directly under the `tool_error` for the same call, which
      // already carries the tool's own words in full. So it says the one thing
      // that row cannot — which sandbox condition those words were recognised
      // as — and says it first, or the two lines are the same sentence twice.
      // The raw reason is still on the event for anyone reading the table.
      //
      // `warn` rather than `danger`, the call the guard row already makes: a
      // boundary doing its job is not a fault, and the failure is set as one
      // above.
      const kind = String(p.kind ?? "");
      return {
        voice: "system",
        tone: "warn",
        label: "sandbox",
        text: [
          // A kind this build does not know is a row written by another one.
          // Naming it beats a blank line, and beats claiming which it was.
          SANDBOX_REASON[kind as SandboxRefusalKindDTO] ??
            `an unrecognised sandbox condition (${kind || "unnamed"})`,
          command ? `${tool}: ${command}` : tool,
        ]
          .filter(Boolean)
          .join(" — "),
      };
    }

    case "budget":
      // A guard is not a fault and must not be dressed as one, so a stop is
      // `warn` rather than `danger` — the same call the run state card makes.
      if (p.allowed)
        return {
          voice: "system",
          tone: "neutral",
          label: "budget",
          text: `clear · weekly ${fmtPct(
            typeof p.weeklyFraction === "number" ? p.weeklyFraction : null,
          )}`,
        };
      // A refusal the run was not ended on: `no_ceiling`, the fraction guard
      // with nothing to read, which the loop records and carries past. Neutral and
      // never "stop", because the cycle after this row is one that ran — and
      // this is the ordinary state of a stock install whose provider reading is
      // unavailable, so a `warn` here is a warning about nothing, once a cycle,
      // for as long as the outage lasts. `!== false` rather than `=== true` for
      // `notifiableEvent`'s reason: the emits that really do end a run omit the
      // field, and reading absent as unenforceable would mute every real guard.
      if (p.enforceable === false)
        return {
          voice: "system",
          tone: "neutral",
          label: "budget",
          text: `could not be read, run carried on — ${p.reason}`,
        };
      return {
        voice: "system",
        tone: "warn",
        label: "budget",
        // `scope` says whose limit this was. Without it a workflow-wide stop
        // reads as this run's own guard, which sends the operator to the wrong
        // form to change it.
        text: `${p.disposition === "pause" ? "pause" : "stop"}${
          p.live ? ", mid-cycle" : ""
        }${p.scope === "workflow" ? ", workflow-wide" : ""} — ${p.reason}`,
      };

    case "result":
      return {
        voice: "system",
        tone: "ok",
        label: "cycle done",
        text: `${fmtUSD(Number(p.costUSD ?? 0))} · ${p.numTurns ?? "?"} turns`,
      };

    case "error":
      return {
        voice: "system",
        tone: "danger",
        label: "error",
        text: String(p.message ?? ""),
      };

    case "handoff": {
      const commits = Array.isArray(p.commits) ? p.commits.length : 0;
      return {
        voice: "system",
        tone: "accent",
        label: "handoff",
        text: `${commits} commit${commits === 1 ? "" : "s"} on ${p.branch}`,
      };
    }

    case "deliver": {
      // The other exit, and it reads as one line rather than as a status: the
      // question an operator has on this page is "where did this work go", and
      // the answer is a URL somebody else can open. `land` says it entered
      // their checkout; this says it left the machine.
      return {
        voice: "system",
        tone: "ok",
        label: "delivered",
        text: `${p.branch ?? "the branch"} pushed to ${p.remote ?? "the remote"}, pull request #${p.number ?? "?"} opened against ${p.base ?? "the target"} — ${p.url ?? ""}`.trim(),
      };
    }

    case "land": {
      // Before `deleted`, and it is deliberately not one: the retention sweep
      // removes the *directory* and leaves the branch and every commit on it
      // exactly where they were. A row that read as a deletion would say this
      // app destroyed work it did not touch.
      if (p.reclaimed) {
        return {
          voice: "system",
          tone: "neutral",
          label: "checkout reclaimed",
          text: `${p.worktreeRemoved} — ${p.branch ?? "the branch"} is untouched`,
        };
      }
      if (p.purged) {
        // Either count is null when git would not give it, and a purge row is
        // the run's only record of what was destroyed — "null commits" at best,
        // and read as none.
        const commits =
          typeof p.commits === "number"
            ? `${p.commits} commit${p.commits === 1 ? "" : "s"}`
            : "uncounted commits";
        const discarded =
          typeof p.discarded === "number"
            ? `${p.discarded} uncommitted path${p.discarded === 1 ? "" : "s"}`
            : "whatever was uncommitted";
        return {
          voice: "system",
          tone: "warn",
          label: "purged",
          text: `${p.branch} — ${commits} and ${discarded} gone`,
        };
      }
      if (p.deleted) {
        return {
          voice: "system",
          tone: "warn",
          label: "deleted",
          text: String(p.branch ?? ""),
        };
      }
      if (p.commit) {
        return {
          voice: "system",
          tone: "neutral",
          label: "committed",
          text: `${p.files} path${p.files === 1 ? "" : "s"} to ${
            p.branch
          } as ${p.commit}`,
        };
      }
      const resolved = Array.isArray(p.resolved) ? p.resolved.length : null;
      return resolved !== null
        ? {
            voice: "system",
            tone: "accent",
            label: "resolved",
            text: `merged ${p.target} into ${p.branch}, resolving ${resolved} file${
              resolved === 1 ? "" : "s"
            }`,
          }
        : {
            voice: "system",
            tone: "ok",
            label: "landed",
            text: `${p.branch} into ${p.target} (${p.strategy})`,
          };
    }

    case "review": {
      // The same event kind carries all three — a read-only review, a conflict
      // resolution and a validation — because they are the same billed,
      // out-of-cycle spawn.
      const label = assistWord(p.assist);

      // A settled validation says what it decided rather than what it cost,
      // and it says it in a tone that is **never** `danger`. A verdict is a
      // reading of a diff, not a fault the run committed: red here would draw
      // an opinion the same way this log draws a crash. `unjudgeable` is drawn
      // apart from both answers for the reason the column keeps it apart — a
      // shrug that renders as agreement is the one misreading that matters,
      // because it is the one that closed the task.
      if (p.assist === "validate" && p.status === "completed") {
        const verdict = typeof p.verdict === "string" ? p.verdict : null;
        return {
          voice: "system",
          tone: verdict === "not-finished" ? "warn" : "neutral",
          label,
          text:
            verdict === "finished"
              ? `the work the task asks for is on the branch — ${fmtUSD(Number(p.costUSD ?? 0))}`
              : verdict === "not-finished"
                ? `something the task asks for is missing — ${fmtUSD(Number(p.costUSD ?? 0))}`
                : verdict === "unjudgeable"
                  ? `could not tell from the branch; the task was closed unchecked — ${fmtUSD(Number(p.costUSD ?? 0))}`
                  : `no verdict; the task was closed unchecked — ${fmtUSD(Number(p.costUSD ?? 0))}`,
        };
      }

      if (p.status === "running") {
        return {
          voice: "system",
          tone: "accent",
          label,
          text: `started — ${p.shown}/${p.files} files`,
        };
      }
      if (p.status === "failed") {
        return {
          voice: "system",
          tone: "danger",
          label,
          text: `failed: ${p.error}`,
        };
      }
      return {
        voice: "system",
        tone: "ok",
        label,
        text: `done — ${fmtUSD(Number(p.costUSD ?? 0))}`,
      };
    }

    case "status": {
      // `message` is what a hand-driven transition says about itself — a
      // pick-up, a park, a resume. Without it the log shows the status flipping
      // and nothing about why.
      const why = p.stop_reason ?? p.message;
      return {
        voice: "system",
        tone: statusTone(p.status),
        label: "status",
        text: `${p.status}${why ? ` — ${why}` : ""}`,
      };
    }

    case "log": {
      const message = String(p.message ?? "");
      // The one system event with a line: which MCP servers the cycle actually
      // got. A server the operator added — a plugin's, their own `~/.claude`'s —
      // that failed to start is otherwise invisible, and so is one that started
      // and listed no tools.
      if (message === "system:init") {
        const servers = mcpServersOfInit(p.raw);
        return servers
          ? { voice: "system", tone: "neutral", label: "MCP servers", text: describeMcpServers(servers) }
          : null;
      }
      if (message === "" || message.startsWith("system:")) return null;
      // `accent` rather than `ok` or `warn`, and the same tone whatever the
      // sentence says: one prefix carries a checkpoint that was written and a
      // refusal that was not, and this file cannot tell them apart. The tone is
      // about who is speaking; how it went is in the words. Neutral was the bug
      // — a plugin reporting that it worked was one grey line inside a build,
      // and a cycle where it never loaded looked the same.
      const spoken = pluginLine(message);
      const body = spoken?.text ?? message;
      // Same mark as a tool input, for the same reason: an agent's build output
      // arrives here one stderr chunk per row and is cut at `MAX_LOG_CHARS`.
      return {
        voice: "system",
        tone: spoken ? "accent" : "neutral",
        label: spoken?.plugin ?? null,
        text:
          typeof p.truncatedFrom === "number"
            ? `${body} · line shortened for storage`
            : body,
      };
    }

    // Consumed by the stream reader as a marker; never a line.
    case "replay-complete":
      return null;

    // Live state, drawn by its own surface above the log and deliberately not
    // in it: the CLI restates a running tool every 30 seconds, so a line per
    // frame would bury a quiet cycle's real output under forty repetitions of
    // "still running" — and every one of them would still be there tomorrow,
    // saying it about a tool that finished.
    case "tool-activity":
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Narrowing a log that is already in the browser                      */
/* ------------------------------------------------------------------ */

/**
 * Which lines a reader has asked to see.
 *
 * `problem` is the odd one and deliberately so: the other four name a *kind* of
 * event and this one names a *tone*, because "what went wrong" crosses every
 * kind — a sandbox refusal, a tripped guard, a failed tool call and a parked
 * status are four kinds and one question.
 */
export type LogFilterKind = "all" | "agent" | "tool" | "app" | "problem";

export interface LogFilter {
  /** Matched against a line's label and its body, case-insensitively. */
  query: string;
  kind: LogFilterKind;
}

/** The words the picker offers, beside the union they set. */
export const LOG_FILTER_OPTIONS: readonly {
  value: LogFilterKind;
  label: string;
}[] = [
  { value: "all", label: "Everything" },
  { value: "agent", label: "What the agent said" },
  { value: "tool", label: "Tool calls" },
  { value: "app", label: "This app's notices" },
  { value: "problem", label: "Warnings and failures" },
];

/**
 * Which group an event belongs to, by name and exhaustively.
 *
 * A `Record` over the kind union rather than a switch with a default, for
 * `describeEvent`'s reason one step further: a kind added to `RunEventDTO` is a
 * compile error here rather than an event that silently belongs to no group and
 * so disappears from every narrowed view of the log.
 *
 * **A failed tool call is filed under `tool`, and that is the whole reason this
 * reads the event rather than the rendered line.** `describeEvent` sets
 * `tool_error` and `sandbox` as *system* rows — the tool voice is a chip and a
 * muted line, which is what a call that worked looks like — so grouping by the
 * rendered voice would answer "show me the tool calls" with every call except
 * the ones that failed. An operator who narrowed to tool calls and concluded
 * nothing had failed would be reading a filter's artefact as a fact about the
 * run.
 */
const EVENT_GROUP: Record<RunEventDTO["kind"], "agent" | "tool" | "app"> = {
  // Beside `land` for the same reason: an exit is something the app did, not
  // something the agent or a tool did.
  deliver: "app",
  assistant: "agent",
  subagent: "agent",
  tool: "tool",
  tool_error: "tool",
  sandbox: "tool",
  iteration: "app",
  status: "app",
  budget: "app",
  result: "app",
  error: "app",
  handoff: "app",
  land: "app",
  review: "app",
  log: "app",
  // Never a line — `describeEvent` returns null for it — so which group it
  // would be in is moot. Named anyway, because the point of the map is that
  // adding a kind is a compile error.
  "replay-complete": "app",
  "tool-activity": "app",
};

/** Whether a filter narrows anything, which is what decides the copy around it. */
export function logFilterActive(filter: LogFilter): boolean {
  return filter.kind !== "all" || filter.query.trim() !== "";
}

/**
 * Whether one line survives the filter.
 *
 * Takes the event's kind *and* the line it rendered as, because the two answer
 * different halves: the kind is what the line is, and the entry is what it says
 * (and how loudly). Pure, and here rather than on the page, so the grouping
 * above has a test beside it — a group that quietly drops a kind hides lines
 * that exist, and a log that hides a line is indistinguishable from a run that
 * never wrote one.
 */
export function matchesLogFilter(
  kind: RunEventDTO["kind"],
  entry: LogEntry,
  filter: LogFilter,
): boolean {
  if (filter.kind === "problem") {
    if (entry.tone !== "warn" && entry.tone !== "danger") return false;
  } else if (filter.kind !== "all" && EVENT_GROUP[kind] !== filter.kind) {
    return false;
  }
  const query = filter.query.trim().toLowerCase();
  if (query === "") return true;
  return (
    (entry.label !== null && entry.label.toLowerCase().includes(query)) ||
    entry.text.toLowerCase().includes(query)
  );
}

/** Which of the two things that park a run parked this one. */
export type ParkTrigger = "guard" | "refusal";

/**
 * What parked a run, read off the newest event that parks one; null when none
 * has arrived.
 *
 * The run page's paused card used to name the guard for every park — "your
 * 5-hour window reached the percentage this run was told to step aside at" —
 * and on a stock install that guard cannot fire: it needs a per-run fraction
 * and a 5-hour ceiling, and ceilings default to null. The park that does fire
 * there is the provider refusing the cycle, so the one sentence explaining the
 * state blamed a percentage the operator never set, beside a Guards list
 * reading "no guard".
 *
 * Off each event's own payload, never the wording of `stop_reason` or of a
 * message, which is prose and gets reworded. Newest first, because a run can
 * park more than once and by both routes. A guard verdict the run carried past
 * (`enforceable: false`) parked nothing, and `!== false` rather than `=== true`
 * because the mid-cycle guard's emit omits the field. An `error` parks only when
 * it says `waiting`: an allowance refusal that has spent `MAX_PAUSES_PER_RUN`
 * carries `usageLimit` too, and fails the run instead.
 */
export function parkTrigger(events: readonly RunEventDTO[]): ParkTrigger | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = e.payload ?? {};
    if (
      e.kind === "budget" &&
      p.allowed === false &&
      p.disposition === "pause" &&
      p.enforceable !== false
    ) {
      return "guard";
    }
    if (e.kind === "error" && p.waiting === true) return "refusal";
  }
  return null;
}

/**
 * Whether a run was ended by a window guard, by one of its own limits, or by a
 * limit set somewhere other than on this run: the install's rolling dollar
 * limit, the install's ceiling on Claude's own windows, or the workflow's.
 */
export type StopCause =
  | "guard"
  | "limit"
  | "install_limit"
  | "install_window_limit"
  | "workflow_limit";

const WINDOW_GUARD_CODES: ReadonlySet<unknown> = new Set([
  "weekly_fraction",
  "session_fraction",
]);

/**
 * What ended a run, read off the newest budget refusal that ended one; null
 * when none has arrived.
 *
 * The run page's stopped card said "Stopped by one of your limits" for every
 * refusal, the weekly guard's included, and told the operator to resume with
 * more room — which a resume cannot give a guard, because the reopen form
 * carries the window guards over unchanged. Everything but the two window
 * codes is a limit: a count, a clock or a sum of money on this run, its
 * workflow or this install, or `no_terminus`, which is about the limits.
 *
 * The install's and the workflow's limits are answers of their own because the
 * advice for the rest — resume with more room — cannot act on them either: the
 * reopen form raises only this run's limits, so a run picked up under the
 * install's limit is refused again at its next pre-cycle check, and a workflow
 * run keeps the limit its press of Run copied onto the instance.
 *
 * `parkTrigger`'s reading, for the same reasons: off the payload, newest first
 * because a reopened run carries its earlier refusals, and a verdict the run
 * carried past (`enforceable: false`, a `no_ceiling`) ended nothing — so a run
 * the operator stopped during a provider outage is not credited to a guard.
 */
export function stopCause(events: readonly RunEventDTO[]): StopCause | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = e.payload ?? {};
    if (
      e.kind === "budget" &&
      p.allowed === false &&
      p.disposition !== "pause" &&
      p.enforceable !== false
    ) {
      if (WINDOW_GUARD_CODES.has(p.code)) return "guard";
      if (p.code === "install_cost") return "install_limit";
      // The install's ceiling on Claude's two windows, and not `install_limit`:
      // that card says the spend will age out of a 24-hour window, which nothing
      // about a window percentage does.
      if (p.code === "install_session" || p.code === "install_weekly") {
        return "install_window_limit";
      }
      if (p.code === "instance_cost") return "workflow_limit";
      return "limit";
    }
  }
  return null;
}

/**
 * The run a parked run is being held behind, when `sweepPaused` is keeping it
 * `paused` for its folder rather than for its window; null otherwise.
 *
 * A held run's window has cleared, but a run started while it waited is in its
 * folder. Its row says so only in `stop_reason`, which is prose, and leaves
 * `resume_at` in the past — so the paused card kept "Waiting for the next
 * 5-hour window" and promised a retry at an instant already gone, above a
 * reason saying the opposite. The holder's id is in the hold's `log` payload
 * as `waitingFor`, written once when the hold begins.
 *
 * A `status` event newer than that line ends the hold it records: every park
 * emits one and so does every way out of `paused`, so neither a hold from an
 * earlier park nor the queue wait `createRun` logs under the same field is read
 * as this one. A `resume_at` still ahead is the sweep re-parking the run for
 * its window, which rewrites that column and emits nothing — the same `now >=`
 * test `duePausedRuns` applies. The id is whoever held the folder when the hold
 * began: the sweep does not log again if another run takes it after that.
 */
export function folderHolder(
  events: readonly RunEventDTO[],
  resumeAt: number | null | undefined,
  now: number,
): string | null {
  if (resumeAt != null && now < resumeAt) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === "status") return null;
    const holder = e.payload?.waitingFor;
    if (e.kind === "log" && typeof holder === "string") return holder;
  }
  return null;
}
