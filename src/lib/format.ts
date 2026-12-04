/** Presentation helpers. Client-safe — no node builtins in here. */

import type {
  AgentOriginDTO,
  LiveRunModelDTO,
  LoopBoardThresholdDTO,
  RunDependencyDTO,
  RunDTO,
  RunEndingCode,
  RunProviderDTO,
  RunTaskNotesDTO,
  TaskCommentAuthorDTO,
  TaskCommentDTO,
  TaskDepRefDTO,
  TaskDTO,
  TaskOriginDTO,
  TaskPriorityDTO,
  TaskStatusDTO,
  WorkflowInstanceBlockDTO,
  WorkflowInstanceDTO,
  WorkflowInstanceNodeDTO,
  WorkflowInstanceWaitDTO,
} from "./apiTypes";
import { blockReportsNoCost } from "./apiTypes";

/**
 * Badges and notices carry *different* vocabularies — a badge can be `accent`
 * and a notice cannot, a notice can be `info` and a badge cannot. As untyped
 * `data-tone` strings a wrong pairing rendered as the default with nothing to
 * say so; as separate unions it is a compile error.
 *
 * These live here rather than beside the components because `src/lib` is what
 * `tsconfig.test.json` compiles, and a `.tsx` import would drag JSX into the
 * test build.
 */
export type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "accent";
export type NoticeTone = "neutral" | "info" | "warn" | "danger";

/** Badge tone per run status. Shared so the list and detail pages cannot drift. */
export const STATUS_TONE: Record<RunDTO["status"], BadgeTone> = {
  // Neutral like `queued`: it is waiting rather than in trouble. What it is
  // waiting for is a run, not a folder, and only the detail line says which.
  waiting: "neutral",
  queued: "neutral",
  running: "accent",
  // Alive *and* needing attention: it will spend money again, unattended, and
  // it is holding a folder meanwhile. "accent" would imply progress and "" would
  // let it disappear into the history table.
  paused: "warn",
  // `paused`'s test and more so: it will not move until a person installs or
  // declines what it asked for.
  "waiting-for-stack": "warn",
  completed: "ok",
  // The same test `paused` passes: it needs attention. Never `ok` — green is
  // what made a run that hit a wall indistinguishable from one that did the job
  // — and never `danger`, which is `failed`'s and says something went wrong. A
  // cycle ran, cost money and produced a judgement; nothing faulted.
  "needs-review": "warn",
  stopped: "warn",
  blocked: "warn",
  failed: "danger",
  // Not `blocked`'s amber: nothing went wrong and nobody needs to look.
  "not-needed": "neutral",
};

/**
 * The word a run's status is drawn as, wherever a badge or a row names it.
 *
 * The status itself for every member but one, because those words are what an
 * operator already reads in the filter, the API and the log. The exception is
 * the one status whose name is a phrase: `waiting-for-stack` drawn hyphenated
 * reads as an identifier rather than as a state, and the operator asked for it
 * to read "Waiting for stack". A `Record` for `STATUS_TONE`'s reason — a member
 * added and not drawn here is a compile error.
 */
export const STATUS_LABEL: Record<RunDTO["status"], string> = {
  waiting: "waiting",
  queued: "queued",
  running: "running",
  paused: "paused",
  "waiting-for-stack": "waiting for stack",
  completed: "completed",
  "needs-review": "needs-review",
  stopped: "stopped",
  blocked: "blocked",
  failed: "failed",
  "not-needed": "not needed",
};

/**
 * How a run ended, in the phrase the runs list and the run page draw it as.
 *
 * A `Record` for `STATUS_LABEL`'s reason. Each one completes "This run …" and
 * says what the status beside it cannot: which of `completed`'s two endings,
 * which of `stopped`'s several hands. The guard members keep the design
 * language's words apart — a guard is a window percentage, a limit caps this
 * unit of work, a ceiling is what a guard is measured against.
 */
export const ENDING_LABEL: Record<RunEndingCode, string> = {
  done: "reported the task complete",
  cycle_cap: "used all its work cycles",
  needs_review: "asked for review",
  operator_stop: "stopped by the operator",
  workflow_guard: "stopped by its workflow's budget guard",
  workflow_stop: "stopped by its workflow",
  "guard:weekly_fraction": "stopped by the weekly guard",
  "guard:session_fraction": "stopped by the 5-hour guard",
  "guard:run_cost": "reached its spending limit",
  "guard:run_cost_outlier": "cost far more than this task usually does",
  "guard:run_tokens": "reached its token limit",
  "guard:duration": "reached its time limit",
  "guard:instance_cost": "reached its workflow's spending limit",
  "guard:install_cost": "reached the install's spending limit",
  "guard:install_session": "reached the install's 5-hour window limit",
  "guard:install_weekly": "reached the install's weekly window limit",
  "guard:no_ceiling": "had no ceiling for its guard to read",
  "guard:no_terminus": "had no limit that would end it",
  "guard:unmetered": "had a spending limit that could not see it",
  cli_budget: "stopped at Claude Code's own spending limit",
  restart: "cut off by a server restart",
  deadline: "went silent and was ended",
  refusal: "refused by the provider",
  exit_code: "exited with an error",
  resume_failed: "could not resume its session",
  error: "ended by an error in this app",
  dependency: "a run it waited for did not finish",
  not_needed: "its branch was not taken",
};

/**
 * `ENDING_LABEL` for a row, or null where there is no code — a run that ended
 * before `runs.ending_code` existed, or a value this build does not know — for
 * the caller to say "unknown" in its own sentence. Never a guess from the
 * status: a `completed` row with no code is the case a guess gets wrong most.
 */
export function endingLabel(code: string | null | undefined): string | null {
  // The cast is the lookup's question rather than a claim: a stored value this
  // build has no entry for is a miss, and the miss is the unknown answer.
  return (code && ENDING_LABEL[code as RunEndingCode]) || null;
}

/** "3/5", or "3 · no cap" when the run has no work-cycle limit (stored as 0). */
export function fmtCycles(used: number, cap: number): string {
  return cap > 0 ? `${used}/${cap}` : `${used} · no cap`;
}

/**
 * Work cycles granted past the limit this run was given, by either door that
 * opens one: the check on its task, and Second Guessing.
 *
 * The guard's cap is `max_iterations` plus these (`RunProgress.grantedCycles`
 * in `budget.ts`, which sums the two columns), so every figure that draws the
 * cap adds them, or a run that used exactly what it was allowed reads "2/1" over
 * a bar at 200%. Each of them also says the grant is there, or sits over a
 * sentence that does, rather than folding it into the total, for
 * `cycleCapReason`'s reason: a cap that grew without a word reads as a guard
 * that miscounted. Zero under no cap, which a grant cannot widen. Shared by the
 * run page and `/runs/live`'s tiles, so the two cannot draw one run against two
 * caps — and by every other reader of the cap, which is why this is the one
 * place the two columns are added.
 */
export function grantedCycles(
  run: Pick<
    RunDTO,
    "max_iterations" | "validation_cycles" | "second_guess"
  >,
): number {
  if (run.max_iterations <= 0) return 0;
  return (run.validation_cycles ?? 0) + (run.second_guess ?? 0);
}

/**
 * The cycle a live tile names, against the cap the guard enforces.
 *
 * `fmtCycleInFlight`'s two halves, with the grant named in the line itself —
 * the tile has one line for this and no room for a sentence beside it. Between two cycles, when nothing is open,
 * it counts the ones that finished instead, because "cycle 3" for a run that
 * has not started its third would claim work in flight that is not.
 */
export function fmtLiveCycle(
  run: Pick<
    RunDTO,
    | "iterations"
    | "active_iteration"
    | "max_iterations"
    | "validation_cycles"
    | "second_guess"
  >,
): string {
  const granted = grantedCycles(run);
  const cap = run.max_iterations + granted;
  const grant = granted > 0 ? ` (${granted} granted)` : "";
  const n = run.active_iteration;
  if (n !== null && n !== undefined && n >= 1) {
    return cap > 0 ? `work cycle ${n} of ${cap}${grant}` : `work cycle ${n}`;
  }
  return cap > 0
    ? `${run.iterations} of ${cap} work cycles done${grant}`
    : `${run.iterations} work cycles done`;
}

/**
 * Where a run worked, as one line: the mount and the path under it, or the
 * folder's tail when no mount claims it. Shared by the runs list and the live
 * tiles.
 */
export function folderLabel(
  run: Pick<RunDTO, "folder" | "mountLabel" | "relPath">,
): string {
  if (!run.mountLabel) return shortPath(run.folder, 2);
  return `${run.mountLabel} / ${run.relPath || "."}`;
}

/**
 * The model a run spawns on, in the order `orchestrator.ts` resolves it: the
 * run's own (`runs.model`, fixed at creation), then a local run's sign-in model,
 * then its frozen agent's, then the provider's own default in words.
 *
 * A local run never reaches the agent's model: its `--model` is always the
 * run's or the sign-in's, and a signed-out one is refused at the spawn, so
 * naming the agent's would name a model that cannot run. A Codex run never
 * reaches it either: `buildCodexArgs` emits `-m` from the run's own model
 * alone, so with none the cycle is on Codex's default whatever the agent names,
 * and an agent's model is usually a Claude id that no Codex cycle is ever on.
 * Words, not an id, for every case that has none to name — `null` provider is
 * "not recorded", never drawn as Claude Code, for the run page's Provider row's
 * reason.
 */
export function resolveLiveModel(run: {
  model: string | null;
  provider: RunProviderDTO | null;
  agentModel: string | null;
  localModel: string | null;
}): LiveRunModelDTO {
  if (run.model) return { label: run.model, source: "run" };
  if (run.provider === "local") {
    return run.localModel
      ? { label: run.localModel, source: "local" }
      : { label: "local model, signed out", source: "default" };
  }
  if (run.provider === "codex") {
    return { label: "Codex's own default", source: "default" };
  }
  if (run.agentModel) return { label: run.agentModel, source: "agent" };
  if (run.provider === "claude") {
    return { label: "Claude Code's own default", source: "default" };
  }
  return { label: "model not recorded", source: "default" };
}

/**
 * The work cycle a run has open right now, or null when it has none.
 *
 * `fmtCycles` counts cycles that *finished*, because that is what the guard
 * counts. So a run reads `0/2` for the whole of its first cycle — tens of
 * minutes — which is exactly what a run that was marked running and never
 * started reads, and telling those two apart is the question an operator opens
 * this page to answer. This is the other half of the sentence, and it is worded
 * as "in flight" precisely so it can never be added to the count beside it.
 *
 * Gated on `running` as well as on the column: nothing clears the row when the
 * container dies mid-cycle, and a finished run claiming an open cycle is the
 * same lie in the other direction.
 *
 * The cap is the guard's, granted cycles included, or the cycle a task check
 * granted reads "cycle 2 of 1". Unlike `fmtLiveCycle` it does not name the
 * grant: every surface that prints this also prints the count, and the grant
 * is said once, beside the count.
 */
export function fmtCycleInFlight(
  run: Pick<
    RunDTO,
    | "status"
    | "max_iterations"
    | "active_iteration"
    | "validation_cycles"
    | "second_guess"
  >,
): string | null {
  if (run.status !== "running") return null;
  const n = run.active_iteration;
  if (n === null || n === undefined || n < 1) return null;
  // 0 is the stored sentinel for "no cap" — see db.ts.
  const cap = run.max_iterations + grantedCycles(run);
  return cap > 0 ? `cycle ${n} of ${cap} in flight` : `cycle ${n} in flight`;
}

/**
 * What a run told to start after other runs is still waiting for, or null.
 *
 * Reads only `satisfied`, which the server computed — "settled" is one
 * definition in `orchestrator.ts` and must not become a second one here. Names
 * the run while there is one to name, because "waiting" on its own is what a
 * queued and a parked run also say, and the whole point of this state is which
 * of the three it is.
 */
export function fmtWaitingFor(
  deps: readonly RunDependencyDTO[] | undefined,
): string | null {
  const pending = (deps ?? []).filter((d) => !d.satisfied);
  if (pending.length === 0) return null;
  if (pending.length === 1) return `waiting for run ${pending[0].runId.slice(0, 8)}`;
  return `waiting for ${pending.length} runs`;
}

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "—";
  // Defensive: every caller passes a count, a limit or a sum of them, so
  // nothing reaches this branch today. It is here so that a difference printed
  // through this later is scaled like a positive one, and signed with U+2212
  // because a hyphen is a different width in a column of figures.
  if (n < 0) {
    // A deficit under half a token rounds to "0", and zero has no sign.
    const magnitude = fmtTokens(-n);
    return magnitude === "0" ? magnitude : `−${magnitude}`;
  }
  // Each unit is taken only if its *rounded* figure is under 1000, not as soon
  // as the raw number reaches it: 999,950 reaches `k` and rounds to `1000.0k`,
  // a figure in a unit it has already outgrown.
  if (Math.round(n) < 1_000) return String(Math.round(n));
  const thousands = (n / 1_000).toFixed(1);
  if (Number(thousands) < 1_000) return `${thousands}k`;
  const millions = (n / 1_000_000).toFixed(2);
  if (Number(millions) < 1_000) return `${millions}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

/**
 * The tokens a run's token limit counts, and how many of them Codex did not
 * report.
 *
 * `runs.spent_tokens` is what Codex reported on `turn.completed`. A cycle that
 * ended without one is banked from its rollout into `spent_tokens_est`, and
 * `spentGuardTokens` adds the two, so a display that read `spent_tokens` alone
 * showed a run ended on `maxRunTokens` under its own limit. Only a Codex cycle
 * writes that column, so any other provider is its reported figure and nothing
 * banked.
 */
export function runTokenFigures(run: {
  provider?: RunProviderDTO | null;
  spent_tokens: number;
  spent_tokens_est?: number;
}): { counted: number; reported: number; banked: number } {
  const banked = run.provider === "codex" ? (run.spent_tokens_est ?? 0) : 0;
  return {
    counted: run.spent_tokens + banked,
    reported: run.spent_tokens,
    banked,
  };
}

/** The part of a Codex run's token count that came from its session log. */
export function fmtBankedTokens(banked: number): string {
  return `${fmtTokens(banked)} of them counted from the session log`;
}

/**
 * Bytes on disk, in the units `du -h` uses.
 *
 * Powers of 1024 and the `KB`/`MB`/`GB` spelling, because the number an
 * operator checks this against is `du -sh` or `df -h` and a decimal megabyte
 * would disagree with both by 5% at exactly the moment somebody is deciding
 * whether a store is the reason their disk is full.
 */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (Math.round(n) < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let unit = 0;
  // Compared after rounding, as `du -h` does: 1023.6 KB is written `1024 KB`,
  // which is `1.0 MB` in the unit it has already reached.
  while (Math.round(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  // The decimal is dropped on the rounded figure too: 9.96 rounds to 10, which
  // `du -h` writes `10K`, not `10.0K`.
  const tenths = value.toFixed(1);
  return `${Number(tenths) < 10 ? tenths : Math.round(value)} ${units[unit]}`;
}

/**
 * Dollars, at the precision the figure needs.
 *
 * Every caller passes a spend, a limit or a rate, which cannot be negative, so
 * nothing reaches the negative branch today; it is written to match
 * `fmtTokens` so that a difference printed through it later does not come out
 * as `$-0.50`, a hyphen after the dollar sign. The sign is chosen after the
 * magnitude has rounded: a figure that is written as zero has none.
 */
export function fmtUSD(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n === 0) return "$0.00";
  const magnitude = Math.abs(n);
  const written = magnitude.toFixed(magnitude < 0.01 ? 4 : 2);
  return `${n < 0 && Number(written) !== 0 ? "−" : ""}$${written}`;
}

/**
 * A 0–1 fraction as a percentage to one decimal.
 *
 * Every caller passes a share, a window fraction or a configured limit, so
 * nothing reaches the negative branch today. `Meter` clamps the bar it draws
 * but prints its `fraction` through this unclamped, which makes this the one
 * place that decides what a ratio below zero would look like. Written to match
 * `fmtUSD`: U+2212 rather than a hyphen, and the sign is chosen after the
 * magnitude has rounded, because a figure that is written as zero has none.
 */
export function fmtPct(f: number | null): string {
  if (f === null || !Number.isFinite(f)) return "—";
  const written = (Math.abs(f) * 100).toFixed(1);
  return `${f < 0 && Number(written) !== 0 ? "−" : ""}${written}%`;
}

/**
 * A stored 0–1 window fraction as the 0–100 the run form's percentage fields
 * hold, and blank for "no guard".
 *
 * The exact inverse of the `Number(field) / 100` those fields submit, and it has
 * to stay that way: a guard that loaded as a hundredth of what was saved parks a
 * `live-resume` run on its first check and looks like a run patiently waiting
 * for a window. Blank rather than "0", because the fields read blank as off and
 * a literal 0 as a guard set to zero percent — which trips immediately.
 */
export function pctField(f: number | null | undefined): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return "";
  // Rounded to one decimal: 0.855 is 85.5, not 85.50000000000001.
  return String(Math.round(f * 1000) / 10);
}

/**
 * What a percentage field puts on the wire: the 0–1 fraction behind it, or
 * `null` for "no guard". The exact inverse of `pctField`.
 *
 * A named function rather than the `Number(field) / 100` written at each call
 * site, because forgetting it is silent and unbounded: `normalizePolicy`'s and
 * `normalizeInstanceBudget`'s `frac()` both read a bare number ≤ 1 as an
 * already-normalised fraction, so a `1` typed into a field labelled % is stored
 * as the whole window — the smallest value the fields offer, loosened by 100×,
 * and a guard that never trips reads exactly like one that was never reached.
 */
export function pctSubmit(field: string): number | null {
  return field ? Number(field) / 100 : null;
}

export function fmtClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtDateTime(ts: number): string {
  return new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * "7 Jul 2026, 09:00" on the wall clock of `timeZone`, whoever is reading.
 *
 * `en-GB` rather than the reader's locale, because the schedule's own sentences
 * (`missedSentence`) are written server-side and the card has to read as the
 * same instant in the same words. Throws `RangeError` for a zone this runtime
 * does not know: the server-side caller has already validated the name and
 * wants to hear if that stops being true.
 */
export function fmtDateTimeInZone(ts: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ts));
}

/**
 * `fmtDateTimeInZone` with the zone named, for a page that must not throw.
 *
 * A schedule's zone was accepted by the server's ICU, and a browser may be a
 * base image away from it. Rendering is the wrong place to find that out, so an
 * unknown zone is read in the reader's own and **says so**: the label always
 * names the clock the digits are on, never the one the caller hoped for.
 */
export function fmtInstantWithZone(ts: number, timeZone: string): string {
  try {
    return `${fmtDateTimeInZone(ts, timeZone)} (${timeZone})`;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `${fmtDateTimeInZone(ts, own)} (${own})`;
  }
}

/**
 * "12 Aug" — a date with no clock on it, for a span measured in weeks.
 *
 * The year appears only when it is not the current one, on `fmtPeriodLabel`'s
 * rule: a horizon inside the last few weeks stamped with a year reads as a
 * different kind of date than it is.
 */
export function fmtDate(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  return d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === new Date(now).getFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

/** "in 2h 14m" / "3m ago" — relative to now, with direction. */
export function fmtRelative(ts: number, now = Date.now()): string {
  const delta = ts - now;
  const abs = Math.abs(delta);
  const mins = Math.round(abs / 60_000);
  if (mins < 1) return delta >= 0 ? "now" : "just now";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const body = h > 0 ? `${h}h ${m}m` : `${m}m`;
  return delta >= 0 ? `in ${body}` : `${body} ago`;
}

/**
 * Which gate started a run, as a person reads it.
 *
 * Prose rather than the stored slug, because the distinction that matters to
 * somebody looking at an unexpected run is *whether a person was present*, and
 * "orchestrator-block" does not say that where "an orchestrator block decided
 * it" does. An unrecognised value is reported as itself rather than hidden: a
 * row written by a newer build saying something this one does not know is still
 * a true thing about that run.
 */
export function fmtRunOrigin(origin: string | null | undefined): string {
  switch (origin) {
    case "form":
      return "started from the run form";
    case "chat":
      return "started from an approved chat proposal";
    case "workflow":
      return "started by a press of Run on a workflow";
    case "orchestrator-block":
      return "started by an orchestrator block's own decision";
    case "schedule":
      return "started by a schedule, with nobody present";
    case null:
    case undefined:
    case "":
      // Every run created before the column existed. Saying "unknown" is the
      // honest answer; guessing "the run form" would make the audit column a
      // liability the first time somebody trusted it.
      return "started before this app recorded where runs came from";
    default:
      return `started by ${origin}`;
  }
}

/**
 * Badge tone per task priority.
 *
 * `STATUS_TONE`'s reasoning on the other table: the board and a task's own page
 * both draw this badge, and two copies of the map would be two things to keep
 * in step the day a word gains a colour.
 */
export const TASK_PRIORITY_TONE: Record<TaskPriorityDTO, BadgeTone> = {
  urgent: "danger",
  high: "warn",
  // `normal` and `low` share `neutral` and are told apart by the word rather
  // than by a colour: a backlog where every row is tinted is a backlog with no
  // emphasis in it, which is the thing `urgent` is for.
  normal: "neutral",
  low: "neutral",
};

/**
 * Badge tone per task status.
 *
 * The board needs only the closed half — its two open groups say which they are
 * in a heading above the rows — but a task's own page has no heading to lean on
 * and must name all four. `claimed` takes `accent` for the reason `running`
 * does: it is the one status where something is happening right now.
 */
export const TASK_STATUS_TONE: Record<TaskStatusDTO, BadgeTone> = {
  open: "neutral",
  claimed: "accent",
  done: "ok",
  dropped: "neutral",
};

/** Who put a task on the board, in a phrase rather than a column of enum words. */
export function fmtTaskOrigin(origin: TaskOriginDTO): string {
  if (origin === "operator") return "Filed by hand";
  if (origin === "chat") return "Filed by the orchestrator";
  if (origin === "block") return "Filed by a workflow block";
  return "Filed by a run";
}

/**
 * The same four origins as the noun alone, for a column rather than a line.
 *
 * The phrase above is written for a task's own page, where a line has the width
 * for a verb. In a table column already headed "From" the verb is the header's
 * word, and "Filed by a run" set above the filing run's id spent two lines of a
 * 150px column saying "run" twice — which is how that cell came to be the
 * tallest thing in the row. Both spellings live here and are typed against the
 * same union, so a fifth origin cannot reach one of them without failing the
 * typecheck on the other.
 */
export const TASK_ORIGIN_WORD: Record<TaskOriginDTO, string> = {
  operator: "Operator",
  chat: "Orchestrator",
  block: "Workflow",
  run: "Run",
};

/**
 * Who wrote a note on a task, as the thread labels it.
 *
 * The same four words as `TASK_ORIGIN_WORD` and deliberately a second `Record`
 * rather than a reuse of it, for the reason `TASK_COMMENT_AUTHORS` is its own
 * closed set one module over: an origin is a fact about how a *task* came to
 * exist and an author is a fact about one row of a thread, the two tables move
 * independently, and a map shared between them would let a fifth word added for
 * one of them reach a reader typed against the other. Typed against
 * `TaskCommentAuthorDTO`, so the day that union widens this is a compile error
 * rather than a note drawn with no name on it.
 */
export const TASK_COMMENT_AUTHOR_WORD: Record<TaskCommentAuthorDTO, string> = {
  operator: "Operator",
  chat: "Orchestrator",
  block: "Workflow",
  run: "Run",
};

/**
 * One task's slice of notes as the run page draws it: the notes this run wrote
 * itself are counted in a line rather than drawn as rows.
 *
 * On that page a row by this run says nothing the page does not: its header is
 * the page's own run id and its body is what the run already reported, which
 * the task's page also holds whole. The line stays because a work cycle writing
 * on its own task is the live event the block polls for, and a note that
 * vanished without a word would read as nothing having happened.
 *
 * The count is only ever claimed over what the reply carries. `newest` is the
 * newest `MAX_RUN_TASK_NOTES` by anyone and `total` is counted over the table,
 * so once a thread is longer than the slice nothing here knows who wrote the
 * older notes: the line then says how many *of the newest* are this run's rather
 * than how many this run left, and "Newest 3 of 7" never stands above fewer
 * rows without saying where the others went. The latest one's age is exact
 * either way, since any note of this run's outside the slice is older than
 * every note in it.
 */
export function runPageNotes(
  thread: RunTaskNotesDTO,
  runId: string,
  fetchedAt: number,
): {
  /** Every note in the slice that this run did not write, oldest first. */
  drawn: TaskCommentDTO[];
  /** The line above the rows, or null when the rows say it all. */
  line: { text: string; link: string } | null;
} {
  const own = thread.newest.filter((note) => note.authorRunId === runId);
  const drawn = thread.newest.filter((note) => note.authorRunId !== runId);
  const shown = thread.newest.length;
  const head = thread.total > shown ? `Newest ${shown} of ${thread.total}` : null;

  if (own.length === 0) {
    return { drawn, line: head === null ? null : { text: `${head}.`, link: "Read the thread" } };
  }

  const latest = fmtRelative(Math.max(...own.map((note) => note.createdAt)), fetchedAt);
  const age = own.length === 1 ? latest : `the latest ${latest}`;

  if (head === null) {
    const noun = own.length === 1 ? "note" : "notes";
    return {
      drawn,
      line: {
        text: `This run left ${own.length} ${noun}, ${age}.`,
        link: own.length === 1 ? "Read it on the task" : "Read them on the task",
      },
    };
  }

  const whose = own.length === shown ? "all by this run" : `${own.length} of them by this run`;
  return { drawn, line: { text: `${head}, ${whose}, ${age}.`, link: "Read the thread" } };
}

/**
 * Where a task's work is, as both surfaces that draw a task say it.
 *
 * Takes the fields rather than the DTO so the board's clipped row and the whole
 * task read by `GET /api/tasks/[id]` can both be passed without either being
 * widened into the other.
 */
export function fmtTaskPlace(
  task: Pick<TaskDTO, "folder" | "mountLabel" | "relPath">,
): string {
  if (task.folder === null) return "Unassigned";
  // `describeFolder` answers `mountLabel: null` and the whole stored path when
  // no configured mount contains the folder — a workspace removed from config
  // since the task was filed. The `mountId` is *not* a stand-in for the label
  // there: printing it would name a workspace that is not on this install, and
  // the path is the only true thing left to say.
  if (task.mountLabel === null) return task.relPath ?? task.folder;
  // A task on a mount root has an empty `relPath`, which reads as a missing
  // value rather than as the root — so the mount's own name stands alone.
  return task.relPath ? `${task.mountLabel} / ${task.relPath}` : task.mountLabel;
}

/**
 * The same reading for a task reached as somebody else's dependency.
 *
 * A `TaskDepRefDTO` carries no `folder`: `describeFolder` split it before it
 * reached the wire, and `relPath` is the stored path whole in the case that
 * splitter cannot place. Both fields null is the ref's way of saying the task
 * names no folder at all, which is the one thing `folder` was deciding above —
 * so the ref's own `relPath` stands in for it and the *one* splitter still
 * decides what the words are. Two surfaces drawing one task must not be able to
 * disagree about where it is, which is the whole reason this delegates rather
 * than reading the three fields itself.
 */
export function fmtTaskRefPlace(
  ref: Pick<TaskDepRefDTO, "mountLabel" | "relPath">,
): string {
  return fmtTaskPlace({
    folder: ref.relPath,
    mountLabel: ref.mountLabel,
    relPath: ref.relPath,
  });
}

/**
 * What a loop's board condition stops on, as both surfaces that state it say it.
 *
 * `fmtTaskPlace`'s reason one table over: the editor's `BlockStatement` and a
 * live instance's block line both spell this condition out, and two surfaces
 * drawing one ending must not be able to disagree about what it is. Takes the
 * two lists rather than the condition, because the editor is holding a draft
 * whose numbers are still strings and the page is holding a stored condition
 * that may still be written in the single-number shape — each caller reads its
 * own thresholds out, through `boardThresholds` where that is what it has.
 *
 * The thresholds are an "or" and the word says so. "At most" distributes over
 * them, so two read as "at most 10, or 5 normal-priority, open task(s) left"
 * rather than as the same clause twice.
 */
export function fmtBoardThresholds(
  statuses: readonly TaskStatusDTO[],
  thresholds: readonly LoopBoardThresholdDTO[],
): string {
  const numbers = thresholds
    .map((t) =>
      t.priority === "any"
        ? `${t.atMost}`
        : `${t.atMost} ${t.priority}-priority`,
    )
    .join(", or ");
  return `at most ${numbers} ${statuses.join(" or ")} task(s) left`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m ${rs}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * A calendar bucket's span, as a person reads it.
 *
 * The boundaries were cut in the browser's own zone (`/api/usage?tz=`), so
 * rendering them with the browser's own locale is the one thing that keeps the
 * label and the arithmetic describing the same day. A week is shown as its span
 * rather than as "week of", because an anchored week does not start on a
 * Monday and a label that implies it would be wrong for the operators who
 * configured one.
 */
export function fmtPeriodLabel(
  granularity: "day" | "week" | "month",
  startsAt: number,
  endsAt: number,
): string {
  const start = new Date(startsAt);
  if (granularity === "month") {
    return start.toLocaleDateString([], { month: "long", year: "numeric" });
  }
  if (granularity === "day") {
    return start.toLocaleDateString([], {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
  }
  // The last *instant* of the week belongs to the next one, so name the day
  // before it — otherwise a midnight-aligned week reads as eight days long.
  const last = new Date(endsAt - 1);
  // `formatRange`, not two `toLocaleDateString` calls joined by a dash: where
  // the month goes in a range is a locale decision, and concatenating produced
  // "12 – Aug 19" — the month attached to the wrong end of the span.
  return new Intl.DateTimeFormat([], {
    day: "numeric",
    month: "short",
    // Only when the span straddles one, so an ordinary week is not stamped
    // with a year twelve rows in a column already sorted by date.
    ...(start.getFullYear() === last.getFullYear()
      ? {}
      : { year: "numeric" }),
  }).formatRange(start, last);
}

/** Ids are UUIDs; the whole app names a run by its first eight characters. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Shorten an absolute path for display, keeping the tail meaningful. */
export function shortPath(p: string, keep = 3): string {
  if (!p) return "—";
  const parts = p.split("/").filter(Boolean);
  if (parts.length <= keep) return p;
  return `…/${parts.slice(-keep).join("/")}`;
}

/**
 * What a polling page says when a poll fails.
 *
 * `status` is null when the request never got an answer at all — a rejected
 * `fetch`: the server restarting, the container rebuilt, a dropped connection.
 * 401 is called out by name because it is the one failure the operator can
 * clear themselves, and `middleware.ts` answers `/api/*` with it rather than a
 * redirect, so nothing else on screen would say the session had lapsed.
 *
 * The return is never empty, and that is the point rather than a nicety: the
 * caller renders it as `{message && <Notice…>}`, so a blank string is a
 * swallowed failure — the exact defect this exists to fix. A server that
 * answers `{"error":""}` must still put a sentence on the page.
 */
export function pollFailureMessage(
  status: number | null,
  detail?: string | null,
): string {
  const stale = "This page has stopped refreshing, so what is shown may be out of date.";
  return `${readFailureMessage(status, detail)} ${stale}`;
}

/**
 * `pollFailureMessage` without the staleness tail, for a read a page makes once.
 *
 * That tail is a claim about a page that was tracking something and has stopped,
 * and it is false of a page that never polled: the edit page reads its workflow
 * one time, and when that read fails nothing is on screen yet to be out of date.
 * `actionFailureMessage` is no answer either, because it says the request may
 * have been carried out, which a read cannot have been. The heads are shared so
 * the three the operator can tell apart — signed out, not reached, answered with
 * a status — are worded one way across both.
 */
export function readFailureMessage(
  status: number | null,
  detail?: string | null,
): string {
  const cause = detail?.trim();
  if (status === 401) {
    return `Signed out${cause ? ` (${cause})` : ""} — sign in again.`;
  }
  const head =
    status === null ? "The server could not be reached" : `The server answered ${status}`;
  return `${head}${cause ? ` — ${cause}` : ""}.`;
}

/**
 * What the sign-in page says about an attempt `/api/login` refused.
 *
 * The 429 carries a wrong token's body on purpose, so that nothing an attacker
 * reads out of it says whether the guess was right; what sets it apart is the
 * status and `Retry-After`, which exist for the operator. The page used to read
 * neither, and said "Invalid token" — so the operator, inside a lockout, retyped
 * a correct token, was refused again, and had no way to learn that waiting was
 * the whole remedy or how long it would take. Anything else that is not a 2xx
 * is still a wrong token: the route answers every other caller without it
 * alike.
 *
 * The wait is given as a clock time, rounded up to the minute, rather than as a
 * duration: the message stays on the page, and "for 15 minutes" is false a
 * minute later. Under a minute it is in seconds, since a clock time would round
 * it to the next minute or name the current one.
 */
export function signInRefusalMessage(
  status: number,
  retryAfter: string | null,
  now: number,
): string {
  if (status !== 429) return "Invalid token";
  // True of every 429: the route refuses a locked caller before reading the body.
  const tail = "Your token was not checked.";
  const seconds = Number(retryAfter);
  // The route sends whole seconds; an HTTP-date, or nothing, still says locked.
  if (!retryAfter || !Number.isFinite(seconds) || seconds < 0) {
    return `Too many attempts — sign-in is locked for now. ${tail}`;
  }
  const wait = Math.max(1, Math.ceil(seconds));
  if (wait < 60) return `Too many attempts — sign-in is locked for ${wait} more seconds. ${tail}`;
  const at = Math.ceil((now + wait * 1000) / 60_000) * 60_000;
  return `Too many attempts — sign-in is locked until ${fmtClock(at)}. ${tail}`;
}

/**
 * Which guard set a block runs under, as the badge beside it says it.
 *
 * Three states rather than two, and the third is the whole point: `templates`
 * is null until the list has been read, and "not in a list we have not got" is
 * a different fact from "not in the list". Collapsed into one, an unread list —
 * the value on every cold load, and the permanent value when the request fails
 * — calls every templated block's guards deleted, which is the one thing on
 * that page that says the workflow will not run, and it is untrue: Run works.
 *
 * The deleted case stays loud, because `planNode` refuses a node whose template
 * has gone by name rather than falling back to the untemplated guards, and this
 * is where an operator sees that before pressing Run.
 *
 * The list is taken structurally rather than as `RunTemplateDTO[]` because only
 * the two fields are read, and because the caller may hold either.
 */
export function guardBadge(
  templateId: string | null,
  templates: ReadonlyArray<{ id: string; name: string }> | null,
): { text: string; tone: BadgeTone } {
  if (templateId === null) return { text: "Settings guards", tone: "neutral" };
  if (templates === null) return { text: "guards not read", tone: "neutral" };
  const found = templates.find((t) => t.id === templateId);
  return found
    ? { text: found.name, tone: "neutral" }
    : { text: "template deleted", tone: "danger" };
}

/**
 * Where a task's folder stands against the workspace scan the editor holds.
 *
 * `guardBadge`'s three states again, for the same reason: `folders` is null
 * until `/api/folders` has answered, and "not in a scan we have not got" is a
 * different fact from "not in the scan". Collapsed into one, every task with a
 * project opened with a warning that its folder had gone — for as long as the
 * scan took to walk every mount, and permanently when the read failed, which
 * nothing else on the form said.
 *
 * `unread` and `absent` both keep the stored folder as its own option, so the
 * select never resolves to one nobody picked; only `absent` is a warning.
 */
export type StoredFolderState = "none" | "listed" | "unread" | "absent";

/**
 * How the task editor's folder select spells a mount's own root.
 *
 * `""` is taken by "pick a folder", and `resolveTaskFolder` refuses a mount with
 * no folder beside it as half a pair, so the root needs a spelling that is not
 * empty and that `resolveWorkspaceFolder` already resolves to the mount and
 * nothing above it: `path.resolve(root, ".")` is the root, and `".."` is still
 * refused by both containment checks. It is the spelling `resolveBoardFolder`
 * hands the same resolver for a loop's board condition. The scan behind
 * `/api/folders` lists a mount's children and never the root, so the picker
 * offers this one itself rather than the scan growing an entry other readers
 * of it would have to know to skip.
 */
export const MOUNT_ROOT_FOLDER = ".";

export function storedFolderState(
  mountId: string,
  folder: string,
  folders: ReadonlyArray<{ mountId: string; path: string }> | null,
): StoredFolderState {
  if (mountId === "" || folder === "") return "none";
  // Offered by the picker whatever the scan holds, so it is neither a scan not
  // yet read nor a folder the scan has lost.
  if (folder === MOUNT_ROOT_FOLDER) return "listed";
  if (folders === null) return "unread";
  return folders.some((f) => f.mountId === mountId && f.path === folder)
    ? "listed"
    : "absent";
}

/** A task's project as the editor's two selects hold it: `""` for either half unset. */
export interface TaskProjectDraft {
  mountId: string;
  /** Relative to the mount, which is what the folder picker offers. */
  folder: string;
}

export function taskProjectDraft(
  task: Pick<TaskDTO, "mountId" | "relPath">,
): TaskProjectDraft {
  const mountId = task.mountId ?? "";
  // A task filed on a mount root has `""` for its path within the mount, which
  // the folder select draws as "pick a folder". Only with a mount: a task whose
  // mount has since been removed carries its absolute path here, with no mount.
  const folder = mountId && task.relPath === "" ? MOUNT_ROOT_FOLDER : (task.relPath ?? "");
  return { mountId, folder };
}

/**
 * The project half of a task form's save body, or nothing when the form left
 * the project as it was seeded or last saved.
 *
 * Re-sending the stored pair on every save lost data two ways, both silently.
 * A task on a mount root has `""` for its path within the mount, which is also
 * the selects' "no folder", so a retitle sent no project and answered 200. And
 * a task whose folder was deleted or renamed had its pair re-proved by
 * `updateTask` and every edit refused, leaving another folder or no project as
 * the only ways to save. Comparing against `saved` rather than against the row
 * the page last read is the operator-only toggle's reason: a project another
 * door set while the form was open is not reverted by a save that never
 * touched these two selects. `null` is a creation, which always names its pair.
 */
export function taskProjectPayload(
  draft: TaskProjectDraft,
  saved: TaskProjectDraft | null,
): { mountId: string | null; folder: string | null } | Record<string, never> {
  if (saved && draft.mountId === saved.mountId && draft.folder === saved.folder) {
    return {};
  }
  // The pair travels together, which is what the door refuses half of.
  return draft.mountId && draft.folder
    ? { mountId: draft.mountId, folder: draft.folder }
    : { mountId: null, folder: null };
}

/**
 * When a workflow's own limits are checked, in the words both surfaces use.
 *
 * The editor and the instance page each carried this sentence in full, and it
 * is the sentence that says the limit is a *boundary* rather than a live cut-off
 * — so an edit that lands on one copy leaves the other claiming the opposite of
 * what the guard does, which is a promise about money and nothing reports the
 * divergence. One constant is what makes the two the same claim.
 */
export const WORKFLOW_LIMIT_TIMING_NOTE =
  "Checked before a block starts a work cycle and again as each block finishes, " +
  "never during one — a block already working carries on until it or another " +
  "reaches one of those boundaries, so the total can overshoot by up to one work " +
  "cycle per block running at the time, and blocks running at once multiply that";

/**
 * What a workflow's spending limit cannot count, beside the limit, in the words
 * the editor and the workflow page both use — or null when it counts every
 * block. `blockReportsNoCost` picks the blocks, so the sentence names the ones
 * the server's own refusals would.
 *
 * Said rather than refused, the run form's answer to a spending limit on a
 * Codex run: the limit still bounds the blocks that report, and each of these
 * is bounded by its own cycles or time.
 */
export function costBlindNote(
  blocks: readonly { name: string; kind: string; provider?: string | null }[],
): string | null {
  const blind = blocks.filter(blockReportsNoCost);
  if (blind.length === 0) return null;
  const names = blind.map((b) => `“${b.name || "Untitled block"}”`).join(", ");
  return (
    "Codex and the local model report no cost, so this never counts what " +
    `${names} ${blind.length === 1 ? "spends" : "spend"}`
  );
}

/**
 * One member of one pass, with whatever that member caused.
 *
 * Two shapes because a pass holds two kinds of thing: a run member, which is a
 * whole billed run with a page of its own, and a ledger member — an
 * orchestrator, or the merge block the pass lands through — which pays for a
 * turn rather than a run. `emitted` is the runs an orchestrator member decided
 * on, which belong under it rather than in the flat table at the foot of the
 * page: they are work *this pass* caused, and read anywhere else the operator
 * loses the one fact that says which pass is spending.
 */
export type PassMemberRow =
  | { kind: "run"; key: string; node: WorkflowInstanceNodeDTO }
  | {
      kind: "block";
      key: string;
      block: WorkflowInstanceBlockDTO;
      emitted: WorkflowInstanceNodeDTO[];
    };

/** One pass of a repeating block, as the group a page draws. */
export interface PassRow {
  pass: number;
  members: PassMemberRow[];
  /**
   * The merge member the pass lands through, or null.
   *
   * **The fact that decides whether the next pass could see this one's work.**
   * A pass that produced four branches and landed none leaves the next pass
   * starting where this one did, which is the failure a pass cap spends its
   * whole budget on and which nothing else on the page would say.
   */
  landing: WorkflowInstanceBlockDTO | null;
}

/**
 * Everything one loop caused, as passes in order, each pass in section order.
 *
 * Ordered by the loop's own `bodyNodeIds` — the *instance's* copy of the graph,
 * which is the order the pass actually ran in — rather than by position or by
 * `startedAt`. Position is two separate sequences here, one for runs and one
 * for ledger rows, so interleaving by it would put a merge member ahead of the
 * runs it landed; and a member that never started has no `startedAt` at all. A
 * row whose block is not in that list sorts last rather than being dropped: it
 * is still a billed run, and the ordering may not be the thing that hides one.
 *
 * Rows are taken by their **member id** rather than by `emittedBy`, which is
 * what puts a run an orchestrator member decided on inside the pass that caused
 * it: `createEmitted` names one `<memberId>#<specId>`, so it carries the pass
 * too, and its cost is that pass's.
 */
export function passesOf(
  loop: WorkflowInstanceBlockDTO,
  caused: {
    nodes: readonly WorkflowInstanceNodeDTO[];
    blocks: readonly WorkflowInstanceBlockDTO[];
  },
): PassRow[] {
  const order = new Map(loop.bodyNodeIds.map((id, index) => [id, index]));
  const rank = (bodyNodeId: string | null) =>
    order.get(bodyNodeId ?? "") ?? order.size;

  const byPass = new Map<number, PassMemberRow[]>();
  const landings = new Map<number, WorkflowInstanceBlockDTO>();
  const push = (pass: number, member: PassMemberRow) => {
    const list = byPass.get(pass);
    if (list) list.push(member);
    else byPass.set(pass, [member]);
  };

  // Keyed on the **member** that decided a run, and only on one: every member
  // run of a pass also names something in `emittedBy` — the loop that released
  // it — so a map over every value here would fold each of them under the loop
  // and drop it out of its own pass. A run vanishing off this page is an agent
  // that spent money with nothing on screen saying it ran.
  const deciders = new Set(caused.blocks.map((b) => b.nodeId));
  const emittedBy = new Map<string, WorkflowInstanceNodeDTO[]>();
  for (const n of caused.nodes) {
    if (n.emittedBy === null || !deciders.has(n.emittedBy)) continue;
    const list = emittedBy.get(n.emittedBy);
    if (list) list.push(n);
    else emittedBy.set(n.emittedBy, [n]);
  }

  for (const n of caused.nodes) {
    // Drawn under the member that decided it, not as a member of its own.
    if (n.emittedBy !== null && deciders.has(n.emittedBy)) continue;
    if (!n.passMember) continue;
    push(n.passMember.pass, { kind: "run", key: n.nodeId, node: n });
  }
  for (const b of caused.blocks) {
    if (!b.passMember) continue;
    push(b.passMember.pass, {
      kind: "block",
      key: b.nodeId,
      block: b,
      emitted: [...(emittedBy.get(b.nodeId) ?? [])].sort(
        (x, y) => x.position - y.position,
      ),
    });
    if (b.kind === "merge") landings.set(b.passMember.pass, b);
  }

  const bodyOf = (member: PassMemberRow) =>
    (member.kind === "run" ? member.node.passMember : member.block.passMember)
      ?.bodyNodeId ?? null;

  return [...byPass.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pass, members]) => ({
      pass,
      members: [...members].sort((a, b) => rank(bodyOf(a)) - rank(bodyOf(b))),
      landing: landings.get(pass) ?? null,
    }));
}

/**
 * What a pass landed, in a clause, or null while there is nothing to say.
 *
 * Never "landed 0 of 0" for a pass whose merge member has not run: nothing is a
 * measurement there, and a figure stated before the merge is a claim about what
 * the next pass starts from that nobody has made.
 */
export function landingSummary(
  landing: WorkflowInstanceBlockDTO | null,
): string | null {
  if (landing === null) return null;
  if (landing.status !== "emitted" && landing.status !== "failed") return null;
  const branches = landing.branchesLanded + landing.branchesFailed;
  if (branches === 0) return "landed nothing — the next pass saw no new work";
  if (landing.branchesFailed === 0) {
    return `landed ${landing.branchesLanded} branch${
      landing.branchesLanded === 1 ? "" : "es"
    } — the next pass starts from them`;
  }
  return `landed ${landing.branchesLanded} of ${branches} branches — the next pass did not see the rest`;
}

/**
 * Every run one pass caused, for the figure beside its name.
 *
 * The member runs **and** the runs an orchestrator member decided on, because
 * an operator reading what a pass cost is asking what one press of Run is
 * spending — and a fan-out is exactly the part of that they did not approve one
 * by one. A ledger member's own turn is not here: the caller sums runs, and a
 * turn's cost is on the member's own row.
 */
export function passRuns(row: PassRow): WorkflowInstanceNodeDTO[] {
  return row.members.flatMap((member) =>
    member.kind === "run" ? [member.node] : member.emitted,
  );
}

/**
 * What one pass spent, as the clause beside its run count.
 *
 * Empty where **nothing** in the pass reported a cost, rather than `$0.00`: a
 * null `spentUSD` is a provider that reports no cost, which the rows under it
 * already draw as a dash, and a zero here would be a figure nobody measured.
 * A pass where some runs reported and others did not is summed from the ones
 * that did — the same partial reading the workflow's own meter takes, and the
 * count beside it says how many runs the figure is over.
 */
export function passSpend(runs: readonly WorkflowInstanceNodeDTO[]): { usd: number | null; reported: number } {
  const reported = runs
    .map((n) => n.run?.spentUSD)
    .filter((usd): usd is number => usd !== null && usd !== undefined);
  if (reported.length === 0) return { usd: null, reported: 0 };
  return {
    usd: reported.reduce((total, usd) => total + usd, 0),
    reported: reported.length,
  };
}

/**
 * What the loop card's "Spent" figure sums: its runs, and the turns of the
 * blocks that decide and land them.
 *
 * The cost limit is checked against `loopSpend`, which counts an orchestrator
 * member's deciding turn and a merge member's conflict resolution as well as the
 * runs, so a figure of runs alone could sit well under a limit the loop had just
 * stopped on. A turn nothing measured is left out rather than counted as `$0.00`,
 * for `passSpend`'s reason, and `reported` stays a count of runs — it is read
 * beside the run count and means nothing against a mixed total.
 *
 * Still the figure the rows show and never the guard's: that one adds estimates
 * for cycles killed before they reported and is not rendered anywhere, so the
 * card says the limit is measured on more than it shows instead of showing it.
 */
export function loopSpendShown(
  passes: readonly PassRow[],
): { usd: number | null; reported: number } {
  const ofRuns = passSpend(passes.flatMap(passRuns));
  const turns = passes
    .flatMap((pass) => pass.members)
    .flatMap((member) =>
      member.kind === "block" && member.block.costUSD !== null
        ? [member.block.costUSD]
        : [],
    );
  if (ofRuns.usd === null && turns.length === 0) return { usd: null, reported: 0 };
  return {
    usd: (ofRuns.usd ?? 0) + turns.reduce((total, usd) => total + usd, 0),
    reported: ofRuns.reported,
  };
}

/**
 * The three answers a drawn link may carry, and the unanswered state beside
 * them.
 *
 * **The `""` key is a real option and must never be dropped.** A drawn link
 * carries `edge: ""` all the way onto the wire and is refused there by name:
 * `on-success` terminates a chain the operator meant to run regardless and
 * `on-finish` starts a run on top of a dependency that crashed, so the picker
 * offers the unanswered state rather than pre-selecting one of the answers,
 * each of which is wrong half the time in both directions. `on-failure` is
 * offered on every link and refused at save out of anything but a run block
 * (`normalizeWorkflowInput` says why). A form-hygiene pass that removes
 * the empty option pre-selects a condition nobody chose, and the graph saves.
 *
 * **`repeats` is not a fourth way of waiting.** It is offered only on a link
 * whose source is a loop block, and it states what that loop *contains*: the
 * target is the first block of the repeated section. Both maps word it as a
 * relationship rather than as a condition, because a reader who takes it for
 * one has understood the arrow backwards — nothing ever waits for the block it
 * names.
 *
 * Two maps because the picker and the chip are read in different places — a
 * `<select>` option is read once, deliberately, and the chip on the canvas is
 * read at a glance beside forty others — and one file because three files held
 * four phrasings of the same two conditions, which is how a reader ends up
 * believing an edge means two different things on two screens.
 */
export const EDGE_OPTION_LABEL: Record<
  "" | "on-success" | "on-finish" | "on-failure" | "repeats",
  string
> = {
  "": "Choose a condition",
  "on-success": "Only if it completes",
  "on-finish": "Once it finishes, either way",
  "on-failure": "Only if it fails",
  repeats: "Repeats it, and the section after it",
};

/** The same five, as the canvas chip and every parenthetical say them. */
export const EDGE_CHIP_LABEL: Record<
  "" | "on-success" | "on-finish" | "on-failure" | "repeats",
  string
> = {
  "": "needs a condition",
  "on-success": "if it completes",
  "on-finish": "either way",
  "on-failure": "if it fails",
  repeats: "repeats from here",
};

/**
 * What one press of Run is called, on the page that lists them and the page that
 * is one.
 *
 * "working" rather than "started", which is what this said for every unhalted
 * instance — a graph that finished an hour ago, one whose tail was written off
 * and one with an agent spending in it right now all read `started` and all
 * wore the same green badge. The word an operator acts on is whether anything
 * is still going, so that is the word. A reading, never a switch: it is derived
 * from the members and nothing here acts on it (`instanceStatus`).
 */
export const INSTANCE_OUTCOME_LABEL: Record<WorkflowInstanceDTO["status"], string> = {
  started: "working",
  finished: "finished",
  blocked: "blocked",
  failed: "not started",
  stopping: "stopping",
  stopped: "stopped",
};

export const INSTANCE_OUTCOME_TONE: Record<WorkflowInstanceDTO["status"], BadgeTone> = {
  started: "accent",
  finished: "ok",
  blocked: "warn",
  failed: "danger",
  stopping: "warn",
  stopped: "warn",
};

/**
 * The clause after the badge, or nothing.
 *
 * `finished` has none on purpose: the badge is the whole fact, and the Runs
 * column beside it already carries the count. Every other reading leaves a
 * question the badge cannot answer — how much is still going, how much never
 * ran, who stopped it. Takes the four fields it reads rather than the whole
 * instance, so the list's rows and the instance page's heading both pass theirs.
 */
export function instanceOutcomeDetail(
  inst: Pick<
    WorkflowInstanceDTO,
    "status" | "liveRunCount" | "blockedCount" | "error" | "stopCause"
  >,
): string | null {
  switch (inst.status) {
    case "started":
      return `${inst.liveRunCount} block(s) working`;
    case "blocked":
      return `${inst.blockedCount} block(s) never ran`;
    case "failed":
      return inst.error;
    case "stopping":
      return `${inst.liveRunCount} block(s) still finishing`;
    case "stopped":
      return inst.stopCause === "guard"
        ? "by its budget guard"
        : inst.stopCause === "fleet"
          ? "with everything in flight"
          : "by you";
    case "finished":
      return null;
  }
}

/**
 * What a press's Spent cell may claim, from the three figures the DTO carries.
 *
 * `null` is "no block reported a cost", which the cell draws as `—`:
 * `spentUSD` is 0 there because the members' `+=` is withheld, not because
 * anything cost nothing, and `$0.00` down a column of presses is the
 * measurement claim `memberSpendReading` and `blockSpendReading` refuse one
 * column over. A press where only some blocks went unreported keeps its figure,
 * which is a floor that `spentUnmeasured` says so beside. Here rather than next
 * to those two because this page is a client component and `workflows.ts` opens
 * the database.
 */
export function instanceSpendReading(
  inst: Pick<
    WorkflowInstanceDTO,
    "spentUSD" | "spentSubjects" | "spentUnmeasured"
  >,
): number | null {
  const nothingReported =
    inst.spentSubjects > 0 && inst.spentUnmeasured === inst.spentSubjects;
  return nothingReported ? null : inst.spentUSD;
}

/**
 * Whether an instance can still change on its own or by a press, so whether the
 * page showing it should keep asking.
 *
 * A halt is the one door nothing re-opens: `stopInstance` closes it, every
 * pick-up refuses a halted instance whole, and a rolled-back one never had a
 * member to move. `finished` and `blocked` are the surprising two to keep
 * polling — they are derived readings, and a pick-up on one member turns either
 * back into `started`, so a page that stood down for them would go on showing a
 * resumed run as over. A `Record` rather than a comparison, so a seventh reading
 * does not compile until somebody has decided which side it is on. Re-arming a
 * page that stood down is a reload, because nothing here can move it.
 */
const INSTANCE_CAN_MOVE: Record<WorkflowInstanceDTO["status"], boolean> = {
  started: true,
  finished: true,
  blocked: true,
  stopping: true,
  stopped: false,
  failed: false,
};

export function instanceCanMove(status: WorkflowInstanceDTO["status"]): boolean {
  return INSTANCE_CAN_MOVE[status];
}

/**
 * One thing an instance member starts after, as the instance page words it:
 * "Build (if it completes)", in the chip's own words so the condition read here
 * is the one `/workflows/[id]` shows for the same link.
 *
 * A wait with no condition — the block that decided on a run, the loop that
 * created a pass's entry — is the bare name, because no edge was saved there and
 * claiming one would be this page inventing a rule. A node the map no longer
 * names reads as its id, as it always has.
 */
export function fmtInstanceWait(
  wait: WorkflowInstanceWaitDTO,
  nodeName: ReadonlyMap<string, string>,
): string {
  const name = nodeName.get(wait.nodeId) ?? wait.nodeId;
  return wait.edge === null ? name : `${name} (${EDGE_CHIP_LABEL[wait.edge]})`;
}

/**
 * What the operator's own `~/.claude` puts in play whatever a picker picks.
 *
 * The saved registry is a *part* of the set of agents in play and never the
 * whole of it: the mounted config directory reaches every child this app spawns,
 * `--agents` merges with it rather than replacing it, and `--agent` resolves its
 * name against the merged set — so starting a run as a saved agent withdraws
 * none of them. Every surface that offers a choice has to say so, or the picker
 * reads as the complete answer to "which agents exist here". The wording stays
 * "in play whatever you pick here" rather than anything about delegation for
 * exactly that reason: what these definitions do inside a run is the CLI's
 * business, and what this sentence knows is that they are still there.
 *
 * One sentence rather than one per surface, for the reason `GET /api/agents`
 * answers with `ambient` beside `agents`: the run form and the workflow canvas
 * are describing the same set, and two wordings of it would be two claims that
 * could drift apart. Null when there is nothing to declare.
 */
export function describeAmbientAgents(
  ambient: ReadonlyArray<{ name: string }>,
): string | null {
  if (ambient.length === 0) return null;
  const names = ambient.slice(0, 3).map((a) => a.name);
  const rest = ambient.length - names.length;
  const list = rest > 0 ? `${names.join(", ")} and ${rest} more` : names.join(", ");
  return ambient.length === 1
    ? `Your own ~/.claude also carries ${list}, in play whatever you pick here`
    : `Your own ~/.claude also carries ${ambient.length} agents (${list}), in play whatever you pick here`;
}

/**
 * The chip beside an agent bucket, or null for a bucket that gets none.
 *
 * Two rows get no chip and each for its own reason. `(main thread)` is the
 * bucket for a turn carrying no agent name at all, so there is no name to look
 * up — which is a narrower claim than "not an agent" since a session started as
 * one may or may not name itself on its own turns, and the card's footnote is
 * where that is said. An `unknown` name is the
 * *ordinary* case rather than a fault — a CLI built-in, a repository's own
 * `.claude/agents`, an agent since deleted — so chipping it would put a mark on
 * most of the column and say nothing. What "unmarked" means is stated once, in
 * the card's own footnote, which is the place a sentence can carry it.
 *
 * `both` is a real hazard rather than a curiosity, so it is the one that is not
 * neutral: a saved agent and a file on disk answering to one name is a state
 * nothing in this app can resolve — which definition the CLI used is unverified
 * — and the operator is the only one who can.
 *
 * Shared with the run page for `guardBadge`'s reason: two wordings of one fact
 * are two claims that can drift.
 */
export function agentOriginBadge(
  origin: AgentOriginDTO | null,
): { text: string; tone: BadgeTone } | null {
  switch (origin) {
    case "registry":
      return { text: "saved", tone: "accent" };
    case "ambient":
      return { text: "on disk", tone: "neutral" };
    case "both":
      return { text: "name clash", tone: "warn" };
    default:
      return null;
  }
}

export type Severity = "ok" | "warn" | "danger";

export function severityFor(fraction: number | null): Severity {
  if (fraction === null) return "ok";
  if (fraction >= 0.9) return "danger";
  if (fraction >= 0.7) return "warn";
  return "ok";
}

/**
 * The reading to hand `Meter` as `upperFraction`, withheld once the solid fill
 * is full.
 *
 * `Meter` clamps the fill and the hatched band to the track, so at a fraction
 * of 1 the band has no room to be drawn, yet its second figure still printed in
 * the head ("105.0% – 112.0%") and was still spoken: a span named by nothing a
 * reader can see, on the one meter where the first figure is already past what
 * the bar can show. Whether the second figure is worth keeping there is each
 * caller's call and is written at the caller; this is the answer for the ones
 * that keep the measured figure and let the guard's go. The threshold is
 * `Meter`'s own (`fraction >= 1`), so the two cannot disagree about when the
 * band has room.
 */
export function upperBelowFullFill(
  fraction: number | null,
  upperFraction: number | null | undefined,
): number | null {
  if (fraction !== null && fraction >= 1) return null;
  return upperFraction ?? null;
}
