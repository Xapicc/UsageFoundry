import type { UsageSnapshot, WindowState } from "./windows";
// Presentation only, and client-safe, so the one direction the dependency is
// permitted to run. It is here for the reset instant a 5-hour refusal names.
import { fmtDateTime } from "./format";
// The provider vocabulary, from the one module both the form and this door may
// import. Client-safe and pure; the dependency runs the permitted way round.
import {
  RUN_PROVIDER_LABEL,
  type RunEndingCode,
  type RunProviderDTO,
} from "./apiTypes";
import { isJsonObject } from "./http";

/**
 * Budget policy: the rules that decide whether a run may keep working.
 *
 * How a tripped rule is acted on is the operator's choice, expressed as
 * `enforcement`:
 *
 * - `between-cycles` reads the rules only before each iteration. A Claude Code
 *   turn cannot be interrupted without losing its work, so the guarantee is "no
 *   new work starts past the threshold", not "spend never exceeds the
 *   threshold". Overshoot is bounded by one iteration.
 *
 *   `maxRunCostUSD` is the one exception, and it is enforced somewhere else
 *   entirely: `buildArgs` hands each cycle what is left of the limit as
 *   `--max-budget-usd`, so the CLI stops the cycle that *crosses* the threshold
 *   rather than only the one after it. Read this whole list as a statement
 *   about the count of cycles — it is money for every rule but that one, where
 *   a cycle of arbitrary size is exactly what the flag exists to prevent.
 * - `live` also reads them on a timer while an iteration is in flight and kills
 *   the agent when one trips. That trades the in-flight cycle's work — and its
 *   self-reported cost — for a tighter bound: one model turn plus one check
 *   interval plus the kill, rather than a whole cycle. It is still not a hard
 *   cap, and the staleness that makes it one is worth stating in full rather
 *   than as "transcripts are flushed as each turn completes", which describes
 *   the *fallback* source. The window fractions prefer the provider's own
 *   percentage (`planUsage.ts`), which is cached: five minutes in the ordinary
 *   case, and up to an hour while requests are being refused. What keeps that
 *   from being the guard's real resolution is that `guardFraction` carries the
 *   percentage forward by the spend the transcripts show since it was fetched,
 *   recomputed on every check (`planFractionCarriedForward` in `windows.ts`) —
 *   so locally observed spend inside a refresh interval still moves the number
 *   a run is stopped on, with no configured ceiling involved. It needs spend
 *   from before the fetch to convert at, so a window with none holds the
 *   provider's figure until the next refresh. A verdict reached on a reading
 *   older than `STALE_PLAN_READING_MS` says so in as many words.
 * - `live-resume` is `live`, except that the one rule which comes back on its
 *   own — the 5-hour window — parks the run instead of ending it.
 *
 * This module stays pure and synchronous. *When* a verdict is evaluated and
 * *what is done* with a blocked one both live in the orchestrator; deciding
 * either here would mean teaching the budget rules about processes and timers.
 */

export const ENFORCEMENT_MODES = [
  /** Guards are read before each work cycle, only. */
  "between-cycles",
  /** Also read on a timer during a cycle; a trip kills the agent mid-flight. */
  "live",
  /** As "live", but a 5-hour-window trip parks the run instead of ending it. */
  "live-resume",
] as const;

export type EnforcementMode = (typeof ENFORCEMENT_MODES)[number];

export interface BudgetPolicy {
  /** Stop when the weekly window reaches this fraction of its ceiling (0–1). */
  maxWeeklyFraction: number | null;
  /**
   * Threshold on the 5-hour window (0–1).
   *
   * Under `live-resume` this is where the run *steps aside* rather than where
   * it stops — the number means the same thing either way ("this run must not
   * push the 5-hour window past here"); only the response differs, and
   * `enforcement` is what selects the response.
   */
  maxSessionFraction: number | null;
  /**
   * Stop when this run alone has spent this many USD. null = no limit.
   *
   * Read in two places, and it is the second one that makes it a limit on
   * money rather than on cycles: the comparison below refuses the *next*
   * cycle, and `buildArgs` gives the cycle about to spawn what is left of this
   * figure as `--max-budget-usd`. Without the second, a run one cent under its
   * limit was authorised for a cycle of any size at all.
   */
  maxRunCostUSD: number | null;
  /**
   * Stop when this run costs more than this multiple of its own task's median.
   *
   * Null or <= 1 is off. Relative where `maxRunCostUSD` is absolute: a limit
   * has to be set high enough for the worst legitimate run, which leaves it
   * blind to a run that is merely three times its own normal - and MEASURED on
   * this loop, the same task varies 2.28x run to run, so the tail is where the
   * money is rather than the mean.
   */
  maxRunCostFactor: number | null;
  /**
   * Stop when this run alone has consumed this many tokens. null = no limit.
   *
   * No in-cycle equivalent: the CLI's own limit is denominated in dollars,
   * so this one really is bounded by a whole cycle under `between-cycles`.
   */
  maxRunTokens: number | null;
  /**
   * Cap on iterations ("work cycles" in the UI). `null` means no cap.
   *
   * The loop must always have a *monotone terminus* — a quantity that only ever
   * moves one way — or nothing would end it. `maxIterations` and
   * `maxDurationMinutes` are the only two that qualify: this run's own spend
   * stops accruing the moment a cycle is killed before it reports, and both
   * window fractions can fall as usage ages out. So `null` here is legal only
   * alongside a `maxDurationMinutes`.
   *
   * That rule is enforced in `POST /api/runs`, which can tell the user, and
   * refused again here as `no_terminus`. It is deliberately *not* enforced in
   * `normalizePolicy`, which has no error channel and must stay total.
   */
  maxIterations: number | null;
  /**
   * Cap on the minutes this run has **worked**: wall clock since it first
   * started, less every window it sat out. null = run for as long as it takes.
   *
   * Still a monotone terminus — worked time only moves one way, and the only
   * way to add to the parked total is to stop working — but deliberately no
   * longer a bound on how long a run may *exist*: one that parks repeatedly can
   * outlast its cap in wall clock by however long the 5-hour windows kept it
   * waiting. `maxIterations` is the terminus that bounds that.
   */
  maxDurationMinutes: number | null;
  /** When a tripped guard is acted on. */
  enforcement: EnforcementMode;
  /**
   * Ignore the agent's DONE and send it back to the same task, so the run ends
   * on a limit rather than on the agent's own judgement. The wording it is sent
   * back with is `settings.donePushbackPrompt`.
   */
  continueAfterDone: boolean;
}

export interface RunProgress {
  iterations: number;
  spentUSD: number;
  spentTokens: number;
  /**
   * Spend the guard acts on: `spentUSD` plus spend reconciled from cycles that
   * were killed before Claude Code reported theirs. Equal to `spentUSD` in the
   * ordinary case, and never displayed as the run's cost — the same split
   * `costUSD`/`costGuardUSD` already makes for windows, and for the same
   * reason: what is shown stays a floor of measured fact, what is guarded on
   * includes what could have been spent.
   */
  spentGuardUSD?: number;
  spentGuardTokens?: number;
  /**
   * What this run's own task has cost before, or null when too little is known.
   *
   * Passed in rather than read here, so `evaluateBudget` stays a pure function
   * of numbers - the query that builds it belongs to the caller, and a guard
   * that reached into the database would be untestable in exactly the place it
   * most needs to be tested.
   */
  costBaseline?: { medianUSD: number; samples: number } | null;
  startedAt: number | null;
  /**
   * Everything this run has spent parked since `startedAt`, including the park
   * it is in right now when the caller is one that can see an open one.
   *
   * `maxDurationMinutes` caps the minutes a run *worked*, so this is subtracted
   * from the wall clock below. Optional and defaulting to zero: a caller with
   * no park to report says nothing, and the arithmetic then reads exactly as it
   * did. Never negative — `elapsedMinutes` floors at zero rather than trusting
   * it, because a total larger than the span is a bug in the accumulator and
   * letting it run the clock backwards would turn the terminus off.
   */
  pausedMs?: number;
  /**
   * Work cycles a task check has granted this run past `maxIterations` —
   * `runs.validation_cycles`, read off the row by the caller for
   * `costBaseline`'s reason.
   *
   * It widens the `iterations` check and nothing else. A grant is permission to
   * *ask* for another cycle, so duration, run spend, both windows and the order
   * they are read in stay exactly what they are without one — and the widened
   * cap is still a terminus, because `maxValidationCycles` caps the column
   * and the column only ever goes up. Optional and defaulting to zero, so a
   * caller with no grant to report reads exactly as it did.
   */
  grantedCycles?: number;
}

export type BudgetMeter = {
  label: string;
  value: number;
  limit: number;
  unit: "fraction" | "usd" | "tokens" | "count" | "minutes";
};

import { outlierVerdict } from "./costBaseline";

export type BudgetStopCode =
  | "weekly_fraction"
  | "session_fraction"
  | "run_cost"
  /**
   * Not a limit: this run has left its own task's cost distribution. Its own
   * code because "you set a limit and reached it" and "this is three times what
   * this task normally costs" are different things to have happened, and an
   * operator triaging a stopped run wants to know which.
   */
  | "run_cost_outlier"
  | "run_tokens"
  | "iterations"
  | "duration"
  /** Everything one press of Run on a workflow has spent, across its blocks. */
  | "instance_cost"
  /** Everything this installation has spent, across every run, block and chat. */
  | "install_cost"
  /**
   * The install's own ceiling on the 5-hour and the weekly window, as a share
   * of it. Two codes rather than one because they are two settings an operator
   * can switch separately, and because the sentences differ: only the 5-hour
   * window names a reset it will wait for.
   */
  | "install_session"
  | "install_weekly"
  | "no_ceiling"
  | "no_terminus"
  /**
   * A workflow's spending limit over members whose provider reports no cost
   * (Codex, the local model), so nothing they spend reaches the figure it
   * compares. About configuration, like `no_ceiling`, and acted on nowhere.
   */
  | "unmetered";

/**
 * A union rather than one object with optional fields, so that `resumeAt` is
 * unreachable without first narrowing to the paused case. The alternative — an
 * optional `disposition` — lets a caller read a pause as a stop and still
 * compile, which is the one mistake this type exists to prevent.
 */
export type BudgetVerdict =
  | { allowed: true; meters: BudgetMeter[] }
  | {
      allowed: false;
      code: BudgetStopCode;
      reason: string;
      disposition: "stop";
      meters: BudgetMeter[];
    }
  | {
      allowed: false;
      /**
       * Only one *window* can be waited out, and this is it: the 5-hour window
       * is the sole quantity here that refills on its own, on a schedule, with no
       * configuration. The weekly window does not qualify — in its default
       * rolling mode it has no reset instant at all, only a total that decays
       * over days.
       *
       * Two codes share the shape rather than one, because both are that same
       * window: the run's own `maxSessionFraction` and the install's
       * `installSessionFractionLimit`. They are kept apart so the row a park
       * leaves and the ending a run stops on name the limit that was reached.
       */
      code: "session_fraction" | "install_session";
      reason: string;
      disposition: "pause";
      /** Epoch ms at which the run should try again. */
      resumeAt: number;
      meters: BudgetMeter[];
    };

/**
 * The ending a run stopped on this verdict code records.
 *
 * `iterations` is the one that is not a guard ending: the cycle cap is the run
 * having used what it was given, which `cycle_cap` names and which is the
 * ending a count of runs most wants told apart from a tripped limit. Every
 * other code is the guard it names. The template type is what keeps
 * `RunEndingGuard` in step with this union — a code added here and not there
 * stops this compiling.
 */
export function guardEnding(code: BudgetStopCode): RunEndingCode {
  return code === "iterations" ? "cycle_cap" : `guard:${code}`;
}

/**
 * Codes a mid-cycle check may act on.
 *
 * `iterations` is excluded because the loop increments before it spawns, so a
 * live check would read the run as over its cap and kill the very cycle the
 * guard just authorised. `no_ceiling` and `no_terminus` are excluded because
 * they describe configuration that was checked before the cycle started —
 * re-reading them mid-flight means a Settings edit in another browser tab kills
 * a running agent.
 */
export const LIVE_ENFORCEABLE_CODES: readonly BudgetStopCode[] = [
  "duration",
  "run_cost",
  "run_tokens",
  "weekly_fraction",
  "session_fraction",
  // The install's own ceiling on the same two windows, and on the tick for the
  // same reason the two above are: the figure moves off a fresh
  // `currentSnapshot()`, which the ticker already takes once for every run in
  // flight, so a Claude run is cut mid-cycle when the install's percentage is
  // reached rather than only at its next cycle boundary.
  "install_session",
  "install_weekly",
];

/**
 * Codes a run may actually be *ended* on, once it exists.
 *
 * `INSTANCE_ENFORCEABLE_CODES`' reasoning, one level down, and the argument is
 * the same one word for word — which is why this list exists rather than a
 * second policy: `no_ceiling` is checked **at the door**, where there is a
 * person and an error channel (`POST /api/runs`, and the reopen route), and is
 * deliberately not acted on afterwards. `fraction` going null under a run in
 * flight is not the operator having failed to set a ceiling. On a stock install
 * ceilings ship null by design and that reading comes from the provider, which
 * is discarded after an hour without a fresh answer — so an unreachable
 * Anthropic host would otherwise end every fraction-guarded run at its next
 * cycle boundary, block every queued one (cascading `blocked` down every chain
 * behind it) and let the sweeper end every parked one. Turning a provider
 * outage into a stopped fleet is a worse failure than the one the refusal
 * exists to prevent, and recovery is one manual reopen per run.
 *
 * It is not silently ignored either. The `budget` event the check writes carries
 * `enforceable: false`, and both consumers read it: the run's feed says the
 * guard could not be read and the run carried on, and stdout gets
 * `run.guard_unreadable` at `info` rather than a tripped guard at `warn`. The
 * same answer this app already gives for a live spending limit whose telemetry
 * never arrived and for an instance limit that could not be read — and the run
 * carries on under its remaining guards, which are per-run and still bind.
 *
 * `no_terminus` stays on this list and is not a second configuration code to
 * treat the same way: it says nothing would ever end the run, so ignoring it
 * would leave an agent nothing stops. It is also refused at the same door.
 *
 * `run_cost_outlier` is on it because it is a verdict on what this run measured
 * itself spending, not on a reading that went away — and because
 * `evaluateBudget` returns it above the token and window checks, so carrying a
 * run past it also leaves `maxRunTokens` and both fraction guards unread for as
 * long as the run stays an outlier. It arrived after this list and was missed,
 * which is how a run at ten times its task's median spawned another cycle under
 * a reason saying it had been stopped. It is not on `LIVE_ENFORCEABLE_CODES`:
 * the live `progress()` carries no baseline, so a mid-cycle check never reaches
 * it.
 */
export const RUN_ENFORCEABLE_CODES: readonly BudgetStopCode[] = [
  "duration",
  "run_cost",
  "run_cost_outlier",
  "run_tokens",
  "weekly_fraction",
  "session_fraction",
  "iterations",
  "instance_cost",
  "install_cost",
  // The install's window ceiling, Claude runs only — the gate is
  // `installWindowVerdictForRun`, not this list. On it because it is a fact
  // about a window that was read, in the same way `install_cost` is a fact
  // about money that was spent: `no_ceiling`, which the same verdict returns
  // for a window it could not read, is not on it and never reaches here.
  "install_session",
  "install_weekly",
  "no_terminus",
];

/** Whether a refusal is one a run in flight may be ended on. */
export function enforceableForRun(verdict: BudgetVerdict): boolean {
  return verdict.allowed || RUN_ENFORCEABLE_CODES.includes(verdict.code);
}

/**
 * Slack past the window boundary before a parked run tries again.
 *
 * The boundary comes from transcripts, which are flushed as turns complete, so
 * waking exactly at `endsAt` risks reading the closing window one last time and
 * parking again in a tight loop.
 */
export const RESUME_MARGIN_MS = 60_000;

/**
 * How old the provider's own percentage may be before a verdict reached on it
 * says how old it was.
 *
 * The same 5 minutes as `planUsage.REFRESH_MS`, written out here rather than
 * imported: that module reads the filesystem and this one is pure and
 * synchronous, and one number restated with the reason beside it is cheaper
 * than an import that drags `node:fs` into every caller of this file. Past
 * this the reading has aged beyond the point where the source itself would
 * still call it current, which is exactly when the difference between "the
 * window is at 61%" and "the window was at 61% fifty-eight minutes ago" starts
 * to matter — a distinction neither the guard nor the run log could make.
 *
 * It is a *disclosure* threshold and deliberately not a refusal one. Discarding
 * a stale reading would leave the guard with nothing to read, and a percentage
 * that is behind reality is still a floor under it; what is unsafe is acting on
 * one while believing it is fresh.
 */
export const STALE_PLAN_READING_MS = 300_000;

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/**
 * How old the provider reading behind a window's fraction is, or null.
 *
 * Null covers both "this window's fraction is derived, so there is no cached
 * reading behind it" and "the provider never answered" — in neither case is
 * there an age to disclose. `fractionMetric` is what says which of the two
 * sources the number came from, so it is what this reads.
 */
export function planReadingAgeMs(
  snapshot: UsageSnapshot,
  window: WindowState,
  now: number,
): number | null {
  const plan = snapshot.plan ?? null;
  if (plan === null || window.fractionMetric !== "plan") return null;
  return Math.max(0, now - plan.fetchedAt);
}

/** What a verdict adds when the reading it was reached on had aged. */
function stalenessNote(ageMs: number | null): string {
  if (ageMs === null || ageMs < STALE_PLAN_READING_MS) return "";
  const minutes = Math.round(ageMs / 60_000);
  return ` The provider's own reading was ${minutes} ${
    minutes === 1 ? "minute" : "minutes"
  } old when this was decided.`;
}

/**
 * Where one window stands against one fraction threshold.
 *
 * The **only** implementation of that comparison in this app, because it reads
 * two different fields for two different questions and getting either the wrong
 * way round is silent:
 *
 * - "is there a ceiling at all" reads `fraction`. That is the reading the meter
 *   shows, and — this is the part that is easy to assume wrongly — it is *not*
 *   only the configured ceiling. `windows.ts` prefers the provider's own
 *   utilisation from `planUsage.ts` when it answered, so a window can have a
 *   perfectly good `fraction` with nothing typed into Settings, and refusing
 *   that as "no ceiling" would disable a guard the provider is happy to feed.
 *   `guardFraction` is null exactly when `fraction` is (`buildWindow` derives
 *   both from the same ceiling, and `makeWindow` sets both from the plan
 *   reading), so either would answer this — `fraction` is what the refusal
 *   below says out loud, and a missing ceiling is a configuration fact rather
 *   than a pricing one.
 * - "is it past the threshold" reads `guardFraction`. A model with no known
 *   price contributes $0 to the displayed cost, so a window made entirely of
 *   one has `fraction === 0` and no threshold could ever be crossed — the guard
 *   would quietly stop existing the week a new model ships.
 *
 * `at` is the guard's reading, so a caller that prints it prints the number the
 * decision was made on.
 */
export type WindowGuardReading =
  | { state: "no-ceiling" }
  | { state: "over"; at: number }
  | { state: "under"; at: number };

export function readWindowGuard(
  window: WindowState,
  threshold: number,
): WindowGuardReading {
  if (window.fraction === null) return { state: "no-ceiling" };
  const at = window.guardFraction ?? 0;
  return at >= threshold ? { state: "over", at } : { state: "under", at };
}

/**
 * What a fraction guard with nothing to read is told, in one place.
 *
 * Two readers — the door, which refuses, and the pre-cycle guard, which now
 * only logs — so the wording lives here rather than at either. It names both
 * causes because there are two and they need different actions: the provider's
 * own utilisation is what a stock install measures against, and it can simply
 * be unavailable for a while, where a typed ceiling is a thing to go and set.
 */
const NO_READING_REASON: Record<"weekly" | "session", string> = {
  weekly:
    "A weekly-fraction guard is set but that window has no reading to " +
    "measure against: the provider's own utilisation was not available and " +
    "no weekly ceiling is configured. Set one in Settings, by hand or by " +
    "estimating one from your own history, or wait for the provider's " +
    "reading to come back.",
  session:
    "A session-fraction guard is set but the 5-hour window has no reading to " +
    "measure against: the provider's own utilisation was not available and " +
    "no 5-hour ceiling is configured. Set one in Settings, by hand or by " +
    "estimating one from your own history, or wait for the provider's " +
    "reading to come back.",
};

/** `NO_READING_REASON` for a Codex run, whose windows come from the Codex CLI alone. */
const CODEX_NO_READING_REASON: Record<"weekly" | "session", string> = {
  weekly:
    "A weekly-fraction guard is set but Codex's weekly window has no reading: " +
    "the Codex CLI did not report this account's usage. Check the Codex " +
    "sign-in under Settings, or drop the guard.",
  session:
    "A session-fraction guard is set but Codex's 5-hour window has no reading: " +
    "the Codex CLI did not report this account's usage. Check the Codex " +
    "sign-in under Settings, or drop the guard.",
};

/**
 * The refusal a fraction guard with nothing to read earns **at a door**.
 *
 * `RUN_ENFORCEABLE_CODES` moves this condition out of the pre-cycle guard, so
 * something has to say it where there is still a person: `POST /api/runs`, the
 * reopen route and the fleet pick-up (per run, in `reopenFleet`) call this
 * before anything is created or put back. Separate from
 * `evaluateBudget` rather than a mode of it, because the door has no progress
 * to evaluate — no cycles used, no clock running, no spend — and putting a
 * zeroed `RunProgress` through the full guard would answer about limits that
 * cannot have been reached yet. It reads exactly what the guard reads,
 * `readWindowGuard`, so the two cannot disagree about whether a window has a
 * reading.
 */
export function windowGuardRefusal(
  policy: BudgetPolicy,
  snapshot: UsageSnapshot,
  provider: RunProviderDTO | null = null,
): string | null {
  // A Codex run's windows are the Codex account's, which have no typed
  // ceiling to fall back on, so "set one in Settings" would send the operator
  // to a field that cannot help.
  const reasons = provider === "codex" ? CODEX_NO_READING_REASON : NO_READING_REASON;
  if (
    policy.maxWeeklyFraction !== null &&
    readWindowGuard(snapshot.weekly, policy.maxWeeklyFraction).state ===
      "no-ceiling"
  ) {
    return reasons.weekly;
  }
  if (
    policy.maxSessionFraction !== null &&
    readWindowGuard(snapshot.session, policy.maxSessionFraction).state ===
      "no-ceiling"
  ) {
    return reasons.session;
  }
  return null;
}

/**
 * Which provider's windows a run's fraction guards are read against.
 *
 * `startRun`'s own choice, repeated: a Codex run reads the Codex account's
 * windows and every other run reads Claude's, `local` included. Two names
 * rather than the provider column, because the guard has two readings to give
 * and a snapshot is fetched once per reading, not once per run.
 */
export type GuardWindows = "claude" | "codex";

/** The readings a bulk pick-up judges each run's fraction guards against. */
export type GuardSnapshots = Partial<Record<GuardWindows, UsageSnapshot>>;

export const guardWindowsOf = (run: {
  provider: RunProviderDTO | null;
}): GuardWindows => (run.provider === "codex" ? "codex" : "claude");

/** Whether the budget a pick-up would hand a run carries a fraction guard. */
export function carriesFractionGuard(budget: Record<string, unknown>): boolean {
  const policy = normalizePolicy(budget);
  return policy.maxWeeklyFraction !== null || policy.maxSessionFraction !== null;
}

/**
 * `windowGuardRefusal` for one run of a bulk pick-up: a fraction guard with
 * nothing to read, said where there is a person.
 *
 * Shared by the two bulk doors that put runs back without a person at each one
 * — the fleet pick-up and the restart notice's — because `reopenRun` carries a
 * stored fraction forward without asking, and the pre-cycle guard no longer
 * ends a run over `no_ceiling` (`RUN_ENFORCEABLE_CODES`): a pick-up that does
 * not ask puts a run back to work with its guard unread. A reading that was not
 * fetched is refused the same way and says so, rather than being read as one
 * that was fine — a guard that could not be checked is not one that passed, and
 * a caller that hands in no readings gets every fraction-guarded run refused,
 * which is the safe way to be wrong.
 */
export function fractionGuardRefusal(
  run: { provider: RunProviderDTO | null },
  budget: Record<string, unknown>,
  snapshots: GuardSnapshots,
): string | null {
  const policy = normalizePolicy(budget);
  if (policy.maxWeeklyFraction === null && policy.maxSessionFraction === null) {
    return null;
  }
  const snapshot = snapshots[guardWindowsOf(run)];
  if (!snapshot) {
    return "Its usage window could not be read just now, so a fraction guard on it could not be checked. Try again.";
  }
  return windowGuardRefusal(policy, snapshot, run.provider);
}

/**
 * The refusal a run under a provider this app cannot meter earns **at a door**,
 * when nothing in its policy would bound it.
 *
 * The condition is the same one `no_terminus` tests, and that is not an
 * oversight: `maxIterations` and `maxDurationMinutes` are the only two monotone
 * termini either way, so "one of them must be present" is already the rule for
 * every run. What changes with the provider is *why*, and the why is the whole
 * of what this adds. A Claude run refused for no terminus still had three other
 * limits doing real work — the window fractions read this account's own
 * utilisation, and `maxRunCostUSD` reaches the cycle as `--max-budget-usd`. For
 * a provider whose usage this app cannot read, all three are decoration: the
 * fractions measure a population this run is not in, and no in-cycle limit is
 * handed to a CLI there is no adapter for. Telling that operator only "nothing
 * would ever end it" would leave them believing the fractions they set were the
 * safety net they are not.
 *
 * A Codex run's fractions read the Codex account's own windows now
 * (`codexAccount.ts`), so for that provider they are real guards — and still
 * not termini, because a window refills. The sentence says that instead of the
 * population argument, which is the local provider's alone.
 *
 * So it is checked *before* the generic refusal, both refusals stay reachable,
 * and the more specific sentence is the one a person sees. Constraint C2 in
 * `proposals/ProviderFallback/01-constraints.md`.
 *
 * A `null` provider is a row with no answer recorded rather than a claim of
 * anything, and this build only ever writes one at the same door that would
 * have refused it — so it is treated as Claude here and nowhere that renders.
 */
export function providerTerminusRefusal(
  provider: RunProviderDTO | null,
  policy: BudgetPolicy,
): string | null {
  if (provider === null || provider === "claude") return null;
  if (policy.maxIterations !== null || policy.maxDurationMinutes !== null) {
    return null;
  }
  if (provider === "codex") {
    return (
      "A Codex run needs a work-cycle limit or a time limit. Its window guards " +
      "read the Codex account's own windows, which refill rather than end a " +
      "run, and its spending limit reaches no cycle, so those three would " +
      "leave nothing to end it."
    );
  }
  return (
    `A ${RUN_PROVIDER_LABEL[provider]} run needs a work-cycle limit or a time ` +
    "limit. Neither window guard constrains it — those percentages measure " +
    "Claude usage, which this run does not add to — and its spending limit " +
    "reaches no cycle, so those three would leave nothing to end it."
  );
}

/**
 * Why a run ended at its cycle cap, shared by the pre-cycle guard and the
 * loop's post-cycle check so the two cannot say different things.
 *
 * A granted cycle is named rather than folded into the total: a run that ends
 * on a cap the operator never typed has to say where the rest of it came from,
 * or "used all 2" beside a limit of 1 reads as a guard that miscounted.
 *
 * **And the grant is not attributed.** Two doors open one here — the check on
 * the run's task, and Second Guessing — and this function is handed their sum,
 * so naming either would be a claim about a check that may never have run.
 * `closeRun` appends Second Guessing's own sentence when one was granted, which
 * is where the operator learns which door it was; a stop reason guessing first
 * and being contradicted a line later is worse than not guessing.
 */
export function cycleCapReason(maxIterations: number, granted: number): string {
  if (granted <= 0) {
    return `Used all ${maxIterations} work ${
      maxIterations === 1 ? "cycle" : "cycles"
    } allowed for this run.`;
  }
  return `Used all ${maxIterations + granted} work cycles allowed for this run: the ${maxIterations} it was given and ${granted} more granted to it past that limit.`;
}

/**
 * The milliseconds a run has worked: the wall clock since it started, less every
 * park. The one definition, because the duration guard below and the wait ceiling
 * `backgroundWork.ts` derives from its remainder have to agree on what "used" is
 * — a ceiling measured against a different clock lets a cycle outlive the very
 * limit it was computed from, or ends one that the guard would have let finish.
 *
 * Floored at zero rather than trusting `pausedMs`: a park total larger than the
 * span is a bug in the accumulator, and letting it run the clock backwards would
 * turn the terminus off.
 */
export function workedMs(
  startedAt: number | null,
  pausedMs: number | undefined,
  now: number,
): number {
  return startedAt ? Math.max(0, now - startedAt - (pausedMs ?? 0)) : 0;
}

export function evaluateBudget(
  policy: BudgetPolicy,
  snapshot: UsageSnapshot,
  progress: RunProgress,
  now = Date.now(),
): BudgetVerdict {
  const meters: BudgetMeter[] = [];

  // Worked minutes, not wall clock: every park since `startedAt` comes back off
  // the span. A run that sits out a 5-hour window must come back with the time
  // it had when it parked, or the duration guard ends it on the first check
  // after a resume for hours in which it did nothing and spent nothing.
  //
  // This stays a terminus because what it measures still only ever goes up
  // while the run is working, and nothing a run does subtracts from it — the
  // only way to add to `pausedMs` is to stop working. It is no longer a bound
  // on how long a run may exist: a run that parks repeatedly can outlive its cap
  // in wall clock by however long the windows kept it waiting. `maxIterations`
  // is the terminus that did not move.
  const elapsedMinutes = workedMs(progress.startedAt, progress.pausedMs, now) / 60_000;

  // Both read the guard figure rather than the reported one, for the same
  // reason the window meters below do: what the run page shows should be what
  // the guard decided on.
  const spentUSD = progress.spentGuardUSD ?? progress.spentUSD;
  const spentTokens = progress.spentGuardTokens ?? progress.spentTokens;
  const granted = progress.grantedCycles ?? 0;

  if (policy.maxIterations !== null) {
    meters.push({
      label: "Work cycles used",
      value: progress.iterations,
      limit: policy.maxIterations + granted,
      unit: "count",
    });
  }
  if (policy.maxRunCostUSD !== null) {
    meters.push({
      label: "Spent on this run",
      value: spentUSD,
      limit: policy.maxRunCostUSD,
      unit: "usd",
    });
  }
  if (policy.maxRunTokens !== null) {
    meters.push({
      label: "Tokens used by this run",
      value: spentTokens,
      limit: policy.maxRunTokens,
      unit: "tokens",
    });
  }
  // These meters report `guardFraction`, the figure actually compared below,
  // so what the run page shows is what the guard decided on. It matches the
  // dashboard's meter unless the window contains a model with no known price.
  if (policy.maxWeeklyFraction !== null && snapshot.weekly.guardFraction !== null) {
    meters.push({
      label: "Weekly window",
      value: snapshot.weekly.guardFraction,
      limit: policy.maxWeeklyFraction,
      unit: "fraction",
    });
  }
  if (
    policy.maxSessionFraction !== null &&
    snapshot.session.guardFraction !== null
  ) {
    meters.push({
      label: "5-hour window",
      value: snapshot.session.guardFraction,
      limit: policy.maxSessionFraction,
      unit: "fraction",
    });
  }
  if (policy.maxDurationMinutes !== null) {
    meters.push({
      label: "Time worked",
      value: elapsedMinutes,
      limit: policy.maxDurationMinutes,
      unit: "minutes",
    });
  }

  const block = (code: BudgetStopCode, reason: string): BudgetVerdict => ({
    allowed: false,
    code,
    reason,
    disposition: "stop",
    meters,
  });

  const park = (reason: string, resumeAt: number): BudgetVerdict => ({
    allowed: false,
    code: "session_fraction",
    reason,
    disposition: "pause",
    resumeAt,
    meters,
  });

  // Same reasoning as the "no ceiling" refusal below: a rule that cannot bind
  // is refused, not ignored. POST /api/runs rejects this combination outright,
  // so reaching it here means the policy came from somewhere other than this
  // app's form — refuse rather than spawn an agent nothing would ever stop.
  if (policy.maxIterations === null && policy.maxDurationMinutes === null) {
    return block(
      "no_terminus",
      "This run has no work-cycle limit and no time limit, so nothing would " +
        "ever end it.",
    );
  }

  if (
    policy.maxIterations !== null &&
    progress.iterations >= policy.maxIterations + granted
  ) {
    return block("iterations", cycleCapReason(policy.maxIterations, granted));
  }

  if (
    policy.maxDurationMinutes !== null &&
    elapsedMinutes >= policy.maxDurationMinutes
  ) {
    return block(
      "duration",
      `Reached the ${policy.maxDurationMinutes}-minute time limit for this run.`,
    );
  }

  if (policy.maxRunCostUSD !== null && spentUSD >= policy.maxRunCostUSD) {
    return block(
      "run_cost",
      `This run has spent $${spentUSD.toFixed(2)}, reaching its $${policy.maxRunCostUSD.toFixed(2)} spending limit.`,
    );
  }

  // AFTER the absolute limit and before the token one. A run that has hit
  // both should be reported as having hit the limit it was given, because that
  // is the one the operator set on purpose; the outlier code is for the run
  // nobody set anything for.
  const outlier = outlierVerdict({
    spentUSD,
    baseline: progress.costBaseline ?? null,
    factor: policy.maxRunCostFactor ?? null,
  });
  if (outlier.over) {
    return block("run_cost_outlier", outlier.reason);
  }

  if (policy.maxRunTokens !== null && spentTokens >= policy.maxRunTokens) {
    return block(
      "run_tokens",
      `This run has used ${spentTokens.toLocaleString()} tokens, reaching its token limit.`,
    );
  }

  // A fraction-of-limit rule is only meaningful when there is a reading to
  // measure against, and the verdict says so rather than passing silently: a
  // run proceeding under a guard the user believes is active is the failure
  // this refusal exists to prevent. What is done with it is the caller's, and
  // it is deliberately not "end the run" — see `RUN_ENFORCEABLE_CODES`, which
  // moves this one code to the door and leaves a log line here.
  // Which field answers which question is `readWindowGuard`'s business.
  //
  // It is *held* rather than returned where it is found, because returning it
  // there disables every guard below it. `no_ceiling` is the one refusal
  // nothing acts on, so an install whose weekly window has no reading — the
  // ordinary state of a stock install while the provider is unreachable — would
  // otherwise never reach the session check at all: a `live-resume` run at 97%
  // of a 50% 5-hour guard logs a line about the *weekly* guard and spawns the
  // cycle anyway, and a workflow member created after its press (a deferred
  // node, a loop pass, an emitted run) never passes `windowGuardRefusal`, so
  // nothing catches it at the door either.
  // A guard that can be read still wins, in the documented order, and the held
  // refusal is returned only once every readable one has passed.
  let unreadable: BudgetVerdict | null = null;

  if (policy.maxWeeklyFraction !== null) {
    const weekly = readWindowGuard(snapshot.weekly, policy.maxWeeklyFraction);
    if (weekly.state === "no-ceiling") {
      // `??=` throughout, so the window checked first names the refusal — the
      // same precedence `windowGuardRefusal` gives it at the door.
      unreadable ??= block("no_ceiling", NO_READING_REASON.weekly);
    }
    if (weekly.state === "over") {
      return block(
        "weekly_fraction",
        `Weekly window is at ${pct(weekly.at)}, at or past the ${pct(policy.maxWeeklyFraction)} guard.` +
          stalenessNote(planReadingAgeMs(snapshot, snapshot.weekly, now)),
      );
    }
  }

  if (policy.maxSessionFraction !== null) {
    const session = readWindowGuard(snapshot.session, policy.maxSessionFraction);
    if (session.state === "no-ceiling") {
      unreadable ??= block("no_ceiling", NO_READING_REASON.session);
    }
    if (session.state === "over") {
      const at = pct(session.at);
      const guard = pct(policy.maxSessionFraction);
      const aged = stalenessNote(planReadingAgeMs(snapshot, snapshot.session, now));
      // A full 5-hour window is the one tripped guard that comes back on its
      // own, so it is the one a run can wait out. Every check above measures
      // something that only moves one way — cycles used, minutes worked, this
      // run's own spend, the weekly window — and they are ordered ahead of it
      // deliberately: a run that is out of time *and* out of window must end,
      // not park, or the clock stops being a terminus. Sharper now that parked
      // time is subtracted: waiting cannot give a run its worked minutes back,
      // so parking on a duration verdict is a wait for an answer that cannot
      // change. Keep that order.
      if (policy.enforcement === "live-resume") {
        return park(
          `5-hour window is at ${at}, at or past the ${guard} guard. ` +
            "Waiting for the next 5-hour window." +
            aged,
          snapshot.session.endsAt + RESUME_MARGIN_MS,
        );
      }
      return block(
        "session_fraction",
        `5-hour window is at ${at}, at or past the ${guard} guard.` + aged,
      );
    }
  }

  // Last, and only here: a park is a decision about a guard that *was* read, so
  // it must have had its chance above before a guard that could not be read
  // gets to speak.
  if (unreadable !== null) return unreadable;

  return { allowed: true, meters };
}

/**
 * Why a budget number off the wire is not one this app will store, or `null`
 * when it is.
 *
 * `normalizePolicy` and `normalizeInstanceBudget` fold every value that is not
 * a positive number to "off", and "off" is a run with no guard on it. That is
 * right for a stored blob read back a second time and wrong for a person's
 * typo: `"5O"`, `"$5"` and `-5` would each save a run, a template or a workflow
 * with no spending limit and answer 200. So each door that has somebody to tell
 * asks this first and refuses with the sentence it returns.
 *
 * What stays off, because the form says it that way: absent, `null`, `""` and
 * `0`. Anything else that is not a finite, non-negative number or numeric string
 * is refused — including `true`, which `Number()` reads as 1 and which would
 * save as a $1 limit. Worded as `optionalNumber` words it in the settings route,
 * which calls this for that reason: one sentence for one mistake.
 */
export function budgetNumberRefusal(field: string, value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") {
    return `${field} must be a number or blank; got ${JSON.stringify(value)}.`;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return `${field} must be a non-negative number or blank; got ${JSON.stringify(value)}.`;
  }
  return null;
}

/**
 * Why a window guard a person typed above 100% is refused, or `null`.
 *
 * Every fraction this app stores is a 0–1 number, and every normalizer reads
 * anything above 1 as a percentage typed as 0–100 and divides it by a hundred —
 * the dual reading the run form and the chat's cards rely on. At a door that
 * second division is silent and permanent: `1.5` meaning 150% is stored as a
 * 1.5% guard that trips almost at once, and there is nothing on the wire saying
 * which reading was meant. So a door with somebody in front of it refuses
 * rather than guessing.
 *
 * Shared by the two doors that have to say it: `normalizeTemplateInput`, and
 * `PUT /api/settings` for the install's own two window limits. Blank, absent and
 * non-numeric are left to `budgetNumberRefusal`, which has the sentence for
 * them — and at `normalizeTemplateInput` that check runs first, so a value that
 * is not a number or a string (`["2"]`, `true`) is refused before this one is
 * reached rather than folding through to `normalizePolicy`.
 */
export function fractionAboveOneRefusal(
  field: string,
  label: string,
  value: unknown,
): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return null;
  return (
    `${field} (${label}) is ${String(value)}, but a window guard is ` +
    "a fraction from 0 to 1 — 0.8 for 80%. Above 1 it would be read as a " +
    "percentage and divided by 100."
  );
}

/** Every field of a run's policy that `normalizePolicy` reads through `num`. */
const POLICY_NUMBER_FIELDS: ReadonlyArray<keyof BudgetPolicy> = [
  "maxWeeklyFraction",
  "maxSessionFraction",
  "maxRunCostUSD",
  "maxRunCostFactor",
  "maxRunTokens",
  "maxIterations",
  "maxDurationMinutes",
];

/**
 * The first number in a run's budget that `normalizePolicy` would fold to a
 * different meaning than the one typed, as a sentence naming it — or `null`.
 *
 * `maxIterations` is on the list although it fails closed, to one cycle: `"5O"`
 * is a person asking for five and being given one under a 200.
 *
 * `normalizePolicy` keeps its own lenience, for the reason its comment gives. A
 * door calls this first, with the budget object it is about to normalise and
 * the name its caller knows that object by.
 */
export function policyNumberRefusal(
  rawBudget: Record<string, unknown>,
  label = "budget",
): string | null {
  for (const key of POLICY_NUMBER_FIELDS) {
    const refusal = budgetNumberRefusal(`${label}.${key}`, rawBudget[key]);
    if (refusal) return refusal;
  }
  return null;
}

export function normalizePolicy(raw: unknown): BudgetPolicy {
  // A string or a number made the `in` test below throw. Read as no fields set
  // rather than refused, for the totality reason given below; refusing a wrong
  // type is each door's job, where there is somebody to tell.
  const o: Record<string, unknown> = isJsonObject(raw) ? raw : {};
  const num = (v: unknown, fallback: number | null): number | null => {
    if (v === null || v === undefined || v === "") return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const frac = (v: unknown): number | null => {
    const n = num(v, null);
    if (n === null) return null;
    // Accept either 0–1 or a percentage typed as 0–100.
    return n > 1 ? Math.min(n / 100, 1) : n;
  };

  // The one rule that may not be switched off by accident, so the only way to
  // ask for an uncapped loop is an explicit `null`. A blank field, a zero, a
  // negative and a missing key all still mean one cycle — the same coercion
  // this has always done. Whether that null is *legal* is decided in
  // POST /api/runs, which can tell the user; this function has no error channel
  // and must stay total, because it runs a second time over an already-stored
  // policy in startRun and a run that was legal when it was created must not
  // become fatal at restart.
  const maxIterations: number | null = !("maxIterations" in o)
    ? 1
    : o.maxIterations === null
      ? null
      : Math.max(1, Math.floor(num(o.maxIterations, 1) ?? 1));

  // Degrades rather than throws, for the same reason. POST /api/runs rejects an
  // unrecognised mode outright, so this branch is only ever reached by a blob
  // written by an older or newer build — and "behave like it always did" is the
  // safe reading of a mode this build does not understand.
  const enforcement: EnforcementMode = (
    ENFORCEMENT_MODES as readonly string[]
  ).includes(String(o.enforcement))
    ? (o.enforcement as EnforcementMode)
    : "between-cycles";

  return {
    maxWeeklyFraction: frac(o.maxWeeklyFraction),
    maxSessionFraction: frac(o.maxSessionFraction),
    maxRunCostUSD: num(o.maxRunCostUSD, null),
    maxRunCostFactor: num(o.maxRunCostFactor, null),
    maxRunTokens: num(o.maxRunTokens, null),
    maxIterations,
    maxDurationMinutes: num(o.maxDurationMinutes, null),
    enforcement,
    // `=== true`, not `Boolean(...)`: this flag makes a run refuse to stop when
    // the agent says it is finished, so a string "false" off the wire must read
    // as off, not as on. Fail safe beats fail consistent.
    continueAfterDone: o.continueAfterDone === true,
  };
}

/* ------------------------------------------------------------------ */
/* The whole of one press of Run                                       */
/* ------------------------------------------------------------------ */

/**
 * Limits on a workflow instance rather than on one run.
 *
 * Per-run guards bound one block. A graph of ten blocks under a $5 run limit is
 * a $50 workflow with nothing standing between the operator and that number,
 * which is what this bounds.
 *
 * **There is no monotone terminus here, and none is needed.** The run loop
 * requires one because the loop itself manufactures the next unit of work: with
 * every guard switched off nothing would ever end it, so `maxIterations` and
 * `maxDurationMinutes` are the two quantities that only move one way and one of
 * them must be set. An instance manufactures nothing. It is a finite graph
 * created in a single pass, every member of which already carries its own
 * terminus — enforced by `POST /api/runs`, and refused again as `no_terminus`
 * above — so an instance with all three of these null still ends, when its last
 * member does. These are *early* stops on a thing that was already going to
 * stop, which is why all three are nullable together and why the illegal-pair
 * check that `maxIterations` needs has no analogue here.
 */
export interface InstanceBudgetPolicy {
  /** Everything this instance's blocks spend, together. null = no limit. */
  maxInstanceCostUSD: number | null;
  /** Stop the whole instance once the 5-hour window passes this (0–1). */
  maxSessionFraction: number | null;
  /** Stop the whole instance once the weekly window passes this (0–1). */
  maxWeeklyFraction: number | null;
}

export interface InstanceProgress {
  /**
   * What the members' own CLIs measured, summed. A **floor**: a cycle in flight
   * has emitted no `result`, so it contributes nothing here for its whole
   * duration. Displayed, never guarded on.
   */
  spentUSD: number;
  /**
   * What the guard acts on: `spentUSD`, plus every member's reconciled estimate
   * for cycles killed before they reported, plus what telemetry says the cycles
   * in flight have cost so far. Equal to `spentUSD` when nothing is running and
   * nothing was ever killed.
   *
   * The same display-versus-guard split `costUSD`/`costGuardUSD` makes for a
   * window and `spentUSD`/`spentGuardUSD` makes for a run, for the same reason:
   * what is shown stays a floor of measured fact, what is guarded on includes
   * what could have been spent.
   */
  spentGuardUSD: number;
  /**
   * Members in **neither** figure, because their provider reports no cost.
   *
   * Not `InstanceSpend.unmeasured`, which also counts a block turn that died
   * before reporting: that turn's estimate is in `spentGuardUSD`, so the guard
   * can see it. A Codex member is the one subject the guard cannot see at all,
   * and without this count an all-Codex instance compares $0 with its limit at
   * every boundary and passes — a limit reading nothing and saying nothing.
   */
  unmetered: number;
}

/**
 * Codes a workflow instance may actually be halted on.
 *
 * `LIVE_ENFORCEABLE_CODES`'s reasoning, applied to the one code it excludes for
 * being about configuration rather than about spending. `no_ceiling` is checked
 * **at the door** — `startWorkflow`, which has an error channel and refuses the
 * press of Run by name — and deliberately not acted on afterwards, because
 * `fraction` going null under a running instance is not the operator having
 * failed to set a ceiling. On a stock install that reading comes from the
 * provider (`planUsage.ts`, preferred over any configured ceiling), and it is
 * discarded after an hour without a fresh answer: an unreachable Anthropic host
 * would otherwise halt every workflow carrying a fraction guard, killing the
 * in-flight cycles of every one of their blocks. Turning a provider outage into
 * a stopped graph is a worse failure than the one the refusal exists to prevent.
 *
 * It is not silently ignored either. The run whose check found it logs a line
 * saying the guard had nothing to read — the same answer this app already gives
 * for a live spending limit whose telemetry never arrived, and for the same
 * reason: a guard reading nothing refuses nothing and looks exactly like a guard
 * that was never reached.
 *
 * `unmetered` is left off for the same pair of reasons: it is configuration —
 * a dollar limit over members whose provider reports no dollars — and acting
 * on it would halt every graph holding a Codex block at its first boundary.
 * It is not refused at the door either, since nothing exists there to count;
 * the editor and the workflow page say it beside the limit instead.
 */
export const INSTANCE_ENFORCEABLE_CODES: readonly BudgetStopCode[] = [
  "instance_cost",
  "weekly_fraction",
  "session_fraction",
];

/** Nothing is set, so there is no guard to evaluate and no card to render. */
export function instanceBudgetIsOff(policy: InstanceBudgetPolicy): boolean {
  return (
    policy.maxInstanceCostUSD === null &&
    policy.maxSessionFraction === null &&
    policy.maxWeeklyFraction === null
  );
}

/**
 * Whether one press of Run may put another block to work.
 *
 * Deliberately the same `BudgetVerdict`, the same `BudgetStopCode` vocabulary
 * and the same `readWindowGuard` reading as the per-run guard above — an
 * instance limit that used its own words for "no ceiling configured", or that
 * compared against `fraction` where the run guard compares against
 * `guardFraction`, would be a second set of budget rules to keep in step.
 *
 * What it does **not** share is the run guard's body, and the two differences
 * are why: an instance has no terminus to require (see `InstanceBudgetPolicy`),
 * and no `pause` disposition. Parking is for the one quantity that refills on
 * its own, and it is a decision about *a run* — it yields the run's folder and
 * keeps its checkout so the same conversation resumes later. An instance holds
 * no folder and no session; "park the graph" would mean parking every member
 * individually under limits none of them was given, so an instance that is over
 * its budget stops, and starting again is a press of Run.
 */
export function evaluateInstanceBudget(
  policy: InstanceBudgetPolicy,
  snapshot: UsageSnapshot,
  progress: InstanceProgress,
): BudgetVerdict {
  const meters: BudgetMeter[] = [];

  if (policy.maxInstanceCostUSD !== null) {
    meters.push({
      label: "Spent by this workflow run",
      // The guard's figure, so the card shows what the decision was made on —
      // the same choice the run meters make.
      value: progress.spentGuardUSD,
      limit: policy.maxInstanceCostUSD,
      unit: "usd",
    });
  }
  if (policy.maxWeeklyFraction !== null && snapshot.weekly.guardFraction !== null) {
    meters.push({
      label: "Weekly window",
      value: snapshot.weekly.guardFraction,
      limit: policy.maxWeeklyFraction,
      unit: "fraction",
    });
  }
  if (
    policy.maxSessionFraction !== null &&
    snapshot.session.guardFraction !== null
  ) {
    meters.push({
      label: "5-hour window",
      value: snapshot.session.guardFraction,
      limit: policy.maxSessionFraction,
      unit: "fraction",
    });
  }

  const block = (code: BudgetStopCode, reason: string): BudgetVerdict => ({
    allowed: false,
    code,
    reason,
    disposition: "stop",
    meters,
  });

  // Spend first, for the reason the run guard checks its own spend before the
  // windows: it is the one quantity here that only grows, so a verdict from it
  // is settled, where a window fraction can fall back under the threshold on
  // the next reading.
  if (
    policy.maxInstanceCostUSD !== null &&
    progress.spentGuardUSD >= policy.maxInstanceCostUSD
  ) {
    return block(
      "instance_cost",
      `This workflow run has spent $${progress.spentGuardUSD.toFixed(2)} across its blocks, ` +
        `reaching its $${policy.maxInstanceCostUSD.toFixed(2)} limit for the whole workflow.`,
    );
  }

  // Held rather than returned, for `evaluateBudget`'s reason one level up: these
  // codes are on nothing's enforceable list, so returning one where it is found
  // makes an unreadable weekly window switch the 5-hour guard off silently for
  // every block of the instance. The refusal is returned once every guard that
  // *can* be read has passed, and `??=` keeps the check order's wording in front.
  let unreadable: BudgetVerdict | null = null;

  // Below the comparison, so the members the limit *can* see still trip it.
  // Said rather than acted on, the run form's answer to `maxRunCostUSD` on a
  // Codex run: each member is bounded by its own cycles or time, and halting
  // every graph with a Codex block in it would turn the limit into a refusal
  // to run. The caller logs it once per segment, which is what keeps a limit
  // that cannot see a member from looking like one that holds.
  if (policy.maxInstanceCostUSD !== null && progress.unmetered > 0) {
    unreadable = block(
      "unmetered",
      `This workflow's $${policy.maxInstanceCostUSD.toFixed(2)} spending limit cannot see ` +
        `${progress.unmetered} of its runs: they are on a provider that reports no cost, ` +
        "so nothing they spend reaches the figure it compares.",
    );
  }

  if (policy.maxWeeklyFraction !== null) {
    const weekly = readWindowGuard(snapshot.weekly, policy.maxWeeklyFraction);
    if (weekly.state === "no-ceiling") {
      unreadable ??= block(
        "no_ceiling",
        "This workflow stops at a share of the weekly window, but no weekly " +
          "ceiling is configured. Set one in Settings, by hand or by estimating " +
          "one from your own history, before using this guard.",
      );
    }
    if (weekly.state === "over") {
      return block(
        "weekly_fraction",
        `Weekly window is at ${pct(weekly.at)}, at or past this workflow's ${pct(policy.maxWeeklyFraction)} guard.`,
      );
    }
  }

  if (policy.maxSessionFraction !== null) {
    const session = readWindowGuard(snapshot.session, policy.maxSessionFraction);
    if (session.state === "no-ceiling") {
      unreadable ??= block(
        "no_ceiling",
        "This workflow stops at a share of the 5-hour window, but no 5-hour " +
          "ceiling is configured. Set one in Settings, by hand or by estimating " +
          "one from your own history, before using this guard.",
      );
    }
    if (session.state === "over") {
      return block(
        "session_fraction",
        `5-hour window is at ${pct(session.at)}, at or past this workflow's ${pct(policy.maxSessionFraction)} guard.`,
      );
    }
  }

  if (unreadable !== null) return unreadable;

  return { allowed: true, meters };
}

/**
 * Read an instance budget off the wire or out of a stored blob.
 *
 * Total and idempotent, for `normalizePolicy`'s reasons: it runs once on the
 * saved form and again every time the stored row is read back, so a term that
 * is not idempotent would turn a workflow that saved cleanly into one that
 * cannot be started. `null`, `""`, `0` and a negative all mean **off**, which is
 * this app's standing rule for every budget field — there is no default limit to
 * restore, because a limit nobody typed is not a limit.
 */
export function normalizeInstanceBudget(raw: unknown): InstanceBudgetPolicy {
  const o = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const frac = (v: unknown): number | null => {
    const n = num(v);
    if (n === null) return null;
    // Accept either 0–1 or a percentage typed as 0–100, exactly as a run's
    // fraction guards do — the form asks for a percentage.
    return n > 1 ? Math.min(n / 100, 1) : n;
  };

  return {
    maxInstanceCostUSD: num(o.maxInstanceCostUSD),
    maxSessionFraction: frac(o.maxSessionFraction),
    maxWeeklyFraction: frac(o.maxWeeklyFraction),
  };
}

const INSTANCE_NUMBER_FIELDS: ReadonlyArray<keyof InstanceBudgetPolicy> = [
  "maxInstanceCostUSD",
  "maxSessionFraction",
  "maxWeeklyFraction",
];

/**
 * `policyNumberRefusal` for an instance budget: the first of its three limits
 * that `normalizeInstanceBudget` would fold to off although something was typed,
 * as a sentence naming it — or `null`.
 */
export function instanceBudgetNumberRefusal(
  rawBudget: Record<string, unknown>,
  label = "instanceBudget",
): string | null {
  for (const key of INSTANCE_NUMBER_FIELDS) {
    const refusal = budgetNumberRefusal(`${label}.${key}`, rawBudget[key]);
    if (refusal) return refusal;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* The whole of what this installation spends                          */
/* ------------------------------------------------------------------ */

/**
 * How far back the install's spend limit looks.
 *
 * A **rolling** 24 hours, not a calendar day, and both halves of that are
 * deliberate. A calendar day would have to be cut in some zone — the container
 * runs in UTC and the operator does not, which is the failure `zonedMidnight`
 * already exists to fix for `/usage`'s calendar history — and a guard cut in the
 * wrong zone refuses work for hours or authorises it for hours. It would also
 * be a cliff every run in the install crosses at the same instant, which is the
 * lockstep this app already has enough of.
 *
 * Fixed rather than configurable: a second field to get wrong, for a period
 * nobody has asked to vary. The number the operator types is the money.
 */
export const INSTALL_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The one limit here that is about the *installation* rather than about a run,
 * a press of Run, or a chat turn.
 *
 * Every other guard in this module bounds one thing that spends: `maxRunCostUSD`
 * a run, `maxInstanceCostUSD` a workflow instance, `chatTurnBudgetUSD` a turn.
 * None of them bounds the total, and nothing bounds the *rate* at which new
 * spenders are created — `promoteQueued` starts the next queued run the instant
 * a slot frees, a schedule presses Run with nobody present, and an orchestrator
 * block starts up to `MAX_FAN_OUT` runs with no approval — so the fleet's spend
 * is `waves × concurrency × per-run limit` with no term under an operator-set
 * maximum. This is that term.
 *
 * It is **not** the calendar rollup wearing a different hat. `buildPeriods`
 * measures history against a weekly ceiling spread over a day or a month, which
 * is a threshold nobody set, and `CLAUDE.md` is right that it must never reach a
 * guard. This is a number the operator typed, meaning what it says, compared
 * against money this app itself recorded spending.
 *
 * One field, so no `no_ceiling` analogue and no terminus question: an install
 * that has spent nothing is under any limit, and the reading only grows within
 * the window and only shrinks as spend ages out of it.
 */
export interface InstallBudgetPolicy {
  /** USD across `INSTALL_WINDOW_MS`, for everything. null = no limit. */
  maxInstallCostUSD: number | null;
}

export interface InstallProgress {
  /**
   * What was measured: every run's `spent_usd`, every orchestrator block's
   * `cost_usd` and every chat's `cost_usd` inside the window. A **floor**, for
   * `InstanceProgress.spentUSD`'s reason — a cycle in flight has reported
   * nothing. Displayed, never guarded on.
   */
  spentUSD: number;
  /**
   * What the guard acts on: the above, plus every run's reconciled estimate for
   * cycles killed before they reported, plus what telemetry says the cycles in
   * flight have cost so far. The same display-versus-guard split `costUSD`/
   * `costGuardUSD` makes for a window and `instanceSpend` makes for one press of
   * Run, and for the same reason.
   */
  spentGuardUSD: number;
}

/** Nothing is set, so there is no limit to evaluate and no meter to fill. */
export function installBudgetIsOff(policy: InstallBudgetPolicy): boolean {
  return policy.maxInstallCostUSD === null;
}

/**
 * Whether this installation may start something else that spends.
 *
 * Deliberately the same `BudgetVerdict` and the same `BudgetStopCode`
 * vocabulary as the two guards above — a third set of budget words for the same
 * kind of decision would be a third thing to keep in step — and pure for
 * `evaluateInstanceBudget`'s reason: what reads the database is the caller.
 */
export function evaluateInstallBudget(
  policy: InstallBudgetPolicy,
  progress: InstallProgress,
): BudgetVerdict {
  const meters: BudgetMeter[] = [];

  if (policy.maxInstallCostUSD !== null) {
    meters.push({
      label: "Spent by this install",
      // The guard's figure, so a card shows what the decision was made on —
      // the same choice the run and instance meters make.
      value: progress.spentGuardUSD,
      limit: policy.maxInstallCostUSD,
      unit: "usd",
    });
  }

  if (
    policy.maxInstallCostUSD !== null &&
    progress.spentGuardUSD >= policy.maxInstallCostUSD
  ) {
    return {
      allowed: false,
      code: "install_cost",
      reason:
        `This install has spent $${progress.spentGuardUSD.toFixed(2)} in the last ` +
        `${INSTALL_WINDOW_MS / 3_600_000} hours, reaching the $${policy.maxInstallCostUSD.toFixed(2)} ` +
        "limit set in Settings for everything it runs. Nothing new will start " +
        "until spend ages out of that window or the limit is raised.",
      disposition: "stop",
      meters,
    };
  }

  return { allowed: true, meters };
}

/**
 * Read the install limit off a settings value.
 *
 * `normalizeInstanceBudget`'s rules, for its reasons: total, idempotent, and
 * `null`/`""`/`0`/negative all meaning **off**, which is this app's standing
 * rule for every budget field — there is no default limit to restore, because a
 * limit nobody typed is not a limit.
 */
export function normalizeInstallBudget(raw: unknown): InstallBudgetPolicy {
  const o = (raw ?? {}) as Record<string, unknown>;
  const v = o.maxInstallCostUSD;
  if (v === null || v === undefined || v === "") {
    return { maxInstallCostUSD: null };
  }
  const n = Number(v);
  return {
    maxInstallCostUSD: Number.isFinite(n) && n > 0 ? n : null,
  };
}

/**
 * The install's own ceiling on Claude's two windows, as a share of each.
 *
 * The install's dollar limit above bounds what this app *spent*; this bounds
 * what the subscription itself has been asked to do, which is the figure the
 * operator actually runs out of and the one this app cannot pay more for. Both
 * are install-wide, and they are two policies rather than one because they are
 * switched independently, read independently, and refused by different
 * sentences — the way `InstallBudgetPolicy` and `InstanceBudgetPolicy` are two
 * budgets rather than one object.
 *
 * Claude's windows only, and that is a decision rather than an omission: a
 * `local` or a `codex` run spends no part of a Claude subscription, so refusing
 * it here would stop work that costs nothing against the limit. The caller that
 * reads these settings holds that line: the reading is `currentSnapshot()`,
 * which is Claude's windows and no other's, so the exclusion is a question of
 * provider and is asked by `installWindowVerdictForRun` below.
 */
export interface InstallWindowPolicy {
  /** Share of the 5-hour window at which this install stops spending Claude. null = off. */
  maxSessionFraction: number | null;
  /** Share of the weekly window. null = off. */
  maxWeeklyFraction: number | null;
}

/** Nothing is set, so there is no limit to evaluate and no meter to fill. */
export function installWindowPolicyIsOff(policy: InstallWindowPolicy): boolean {
  return policy.maxSessionFraction === null && policy.maxWeeklyFraction === null;
}

/**
 * Whether Claude spending may go on, judged on the two windows rather than on
 * money.
 *
 * The same `BudgetVerdict` and the same `readWindowGuard` reading as all three
 * guards above — a fourth set of budget words for the same comparison would be a
 * fourth thing to keep in step — and pure for their reason: what reads the
 * transcripts is the caller (`installBudget.ts`).
 *
 * It compares `guardFraction` and never `fraction`, for `readWindowGuard`'s
 * reason, which is also the reason the figure prefers Anthropic's own
 * utilisation over a typed ceiling when the provider answered. `reservedHeadroomFraction` is not folded in here or anywhere else: it
 * shrinks a typed dollar ceiling before the meters are built, and a percentage
 * read off the provider's own utilisation has no headroom taken out of it.
 *
 * Weekly before 5-hour, and an unreadable window held rather than returned
 * where it is found — both exactly as `evaluateBudget` does it, and for the same
 * two reasons: an install whose weekly window has no reading is the ordinary
 * state of a stock install while the provider is unreachable, so returning
 * there would switch the 5-hour limit off silently for the whole install; and a
 * guard that *was* read has had its chance before one that could not be.
 *
 * No `pause` disposition and no `resumeAt`. Parking is a decision about a run,
 * and there is no run here: what this verdict answers is "may something new
 * start", so the caller refuses and the next attempt reads the window again.
 * The 5-hour sentence still names its reset, because the person reading a
 * refusal wants to know whether to wait. A caller that *does* have a run turns
 * this verdict into that run's park through `installWindowParkForRun` below,
 * which holds the mode and code gates for it.
 */
export function evaluateInstallWindowGuard(
  policy: InstallWindowPolicy,
  session: WindowState,
  weekly: WindowState,
): BudgetVerdict {
  const meters: BudgetMeter[] = [];

  if (policy.maxWeeklyFraction !== null && weekly.guardFraction !== null) {
    meters.push({
      label: "Weekly window",
      value: weekly.guardFraction,
      limit: policy.maxWeeklyFraction,
      unit: "fraction",
    });
  }
  if (policy.maxSessionFraction !== null && session.guardFraction !== null) {
    meters.push({
      label: "5-hour window",
      value: session.guardFraction,
      limit: policy.maxSessionFraction,
      unit: "fraction",
    });
  }

  const block = (code: BudgetStopCode, reason: string): BudgetVerdict => ({
    allowed: false,
    code,
    reason,
    disposition: "stop",
    meters,
  });

  let unreadable: BudgetVerdict | null = null;

  if (policy.maxWeeklyFraction !== null) {
    const reading = readWindowGuard(weekly, policy.maxWeeklyFraction);
    if (reading.state === "no-ceiling") {
      unreadable ??= block(
        "no_ceiling",
        "This install stops at a share of the weekly window, but that window " +
          `has no reading to measure against: the provider's own utilisation ` +
          `was not available and no weekly ceiling is configured. Set one under ` +
          `${INSTALL_WINDOW_SETTINGS}, or wait for the provider's reading to ` +
          "come back.",
      );
    }
    if (reading.state === "over") {
      return block(
        "install_weekly",
        `The weekly window is at ${pct(reading.at)}, at or past this install's ` +
          `${pct(policy.maxWeeklyFraction)} limit. No new Claude run, review, ` +
          "assist or chat turn will start until it falls back under the limit. " +
          "A rolling weekly window has no reset instant; the total decays as " +
          `the days behind it age out. It is set under ${INSTALL_WINDOW_SETTINGS}. ` +
          `${INSTALL_WINDOW_EXEMPT}`,
      );
    }
  }

  if (policy.maxSessionFraction !== null) {
    const reading = readWindowGuard(session, policy.maxSessionFraction);
    if (reading.state === "no-ceiling") {
      unreadable ??= block(
        "no_ceiling",
        "This install stops at a share of the 5-hour window, but that window " +
          `has no reading to measure against: the provider's own utilisation ` +
          `was not available and no 5-hour ceiling is configured. Set one under ` +
          `${INSTALL_WINDOW_SETTINGS}, or wait for the provider's reading to ` +
          "come back.",
      );
    }
    if (reading.state === "over") {
      return block(
        "install_session",
        `The 5-hour window is at ${pct(reading.at)}, at or past this install's ` +
          `${pct(policy.maxSessionFraction)} limit. No new Claude run, review, ` +
          `assist or chat turn will start until then; the next 5-hour window ` +
          `opens at ${fmtDateTime(session.endsAt)}. It is set under ` +
          `${INSTALL_WINDOW_SETTINGS}. ${INSTALL_WINDOW_EXEMPT}`,
      );
    }
  }

  if (unreadable !== null) return unreadable;

  return { allowed: true, meters };
}

/**
 * Read the install's two window limits off settings.
 *
 * `normalizeInstallBudget`'s rules for its reasons — total, idempotent, and
 * `null`/`""`/`0`/negative all meaning **off** — plus `normalizePolicy`'s dual
 * reading of a fraction above 1, because it runs over a stored value on every
 * call and has no error channel. Refusing a value above 1 at the door is
 * `fractionAboveOneRefusal`'s job, and this keeps the lenience so a value
 * written by a build that did not refuse cannot become a guard that never fires
 * on the reading of a settings page that re-sends what it was given.
 */
export function normalizeInstallWindowPolicy(
  raw: unknown,
): InstallWindowPolicy {
  const o = (raw ?? {}) as Record<string, unknown>;
  const frac = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 1 ? Math.min(n / 100, 1) : n;
  };
  return {
    maxSessionFraction: frac(o.maxSessionFraction),
    maxWeeklyFraction: frac(o.maxWeeklyFraction),
  };
}

/**
 * The install's window verdict for one run, or `null` when there is nothing to
 * judge.
 *
 * Two things are folded in here so that the doors that act on this limit
 * cannot each get one of them wrong, and both are silent when wrong:
 *
 * **The provider gate, which nothing below can hold.** A `local` or a `codex`
 * run spends no part of a Claude subscription, so a limit over Claude's
 * windows must not stop them — and `evaluateInstallWindowGuard` is judged on a
 * reading built from this machine's transcripts, which is Claude's usage and no
 * other's, so asking it about a local run would refuse work that costs nothing
 * against the limit. `null` is a row with no provider recorded rather than a
 * claim of anything, and is treated as Claude here for the reason
 * `providerTerminusRefusal` gives: this build writes one only at the same door
 * that would have refused it.
 *
 * **The off check**, so a caller reads the setting, calls this, and acts on what
 * comes back without having to remember that `null` on both is "no limit" rather
 * than "nothing to say". It is `null` for an off limit and for a non-Claude run,
 * which is the same answer either way: nothing to act on.
 */
export function installWindowVerdictForRun(
  provider: RunProviderDTO | null,
  policy: InstallWindowPolicy,
  snapshot: Pick<UsageSnapshot, "session" | "weekly">,
): BudgetVerdict | null {
  if (!spendsClaudeWindows(provider)) return null;
  if (installWindowPolicyIsOff(policy)) return null;
  return evaluateInstallWindowGuard(policy, snapshot.session, snapshot.weekly);
}

/**
 * Whose windows this limit measures, named.
 *
 * The provider line above, lifted out because the callers that decide **which
 * reading to fetch** have to hold the same one: a batch of `local` and `codex`
 * runs needs no Claude transcript scan, and a door that fetched one only for
 * `provider === "claude"` would leave a row with no provider recorded — read as
 * Claude everywhere else — being passed for want of a reading nobody asked for.
 */
export function spendsClaudeWindows(provider: RunProviderDTO | null): boolean {
  return provider === null || provider === "claude";
}

/**
 * The sentence a door shows for a limit it judges, off the reading it already has.
 *
 * `installWindowVerdictForRun` with the provider gate and the off check folded
 * in, which is every creation door's shape: it asks once, with a snapshot it
 * fetched before an `await`-free call, and shows the sentence or admits. Two
 * things it does differently from the verdict it wraps, both deliberate and
 * both silent when wrong:
 *
 * **A window with no reading is refused here.** The same posture
 * `fractionGuardRefusal` takes over a per-run fraction it cannot read, and the
 * same argument: a creation door is the moment with a person and an error
 * channel, and admitting past an unreadable window would leave the operator
 * believing a limit is active. The assist door in `review.ts` does the opposite
 * and returns `null` on `no_ceiling`, because there is somebody present who can
 * see the meters and "nothing to compare against" is the answer its own
 * unconfigured-ceiling case already gave.
 *
 * **A `local` or `codex` provider is admitted**, by the provider gate above —
 * so a door asks it of every block or proposal it is about to create, and the
 * one it refuses names that block rather than the whole press.
 */
export function installWindowDoorRefusal(
  provider: RunProviderDTO | null,
  policy: InstallWindowPolicy,
  reading: Pick<UsageSnapshot, "session" | "weekly">,
): string | null {
  const verdict = installWindowVerdictForRun(provider, policy, reading);
  return verdict === null || verdict.allowed ? null : verdict.reason;
}

/**
 * What a door that puts a stopped run back owes this limit: the refusal for that
 * run, or `null` when the limit has nothing to say about it.
 *
 * The three put-back doors — `reopenFleet`, `reopenRestartClosed` and
 * `POST /api/runs/[id]/reopen` — all fetch their readings *before* a synchronous
 * loop and hand them in, so this takes the Claude reading rather than scanning
 * for one. `installWindowDoorRefusal` holds the provider line, which is what
 * keeps a `local` or a `codex` run in the same batch admitted: this limit bounds
 * a share of a Claude subscription and those two spend none of it.
 *
 * A Claude-ward run with no reading in hand is **refused**, which is
 * `fractionGuardRefusal`'s posture one line below it at the same doors and
 * `installWindowDoorRefusal`'s own at a creation door: a limit nobody can
 * measure is not one that passed. Every route reaches that branch only by not
 * fetching what its own `…GuardWindows` helper named, so it is a future caller's
 * mistake rather than an operator's — and the safe way for that to be wrong is a
 * run that stays stopped. Not asked at all when the limit is off, so an install
 * that never turned it on pays nothing for the check.
 */
export function installWindowReopenRefusal(
  provider: RunProviderDTO | null,
  policy: InstallWindowPolicy,
  claude: Pick<UsageSnapshot, "session" | "weekly"> | undefined,
): string | null {
  if (installWindowPolicyIsOff(policy)) return null;
  if (!spendsClaudeWindows(provider)) return null;
  if (!claude) {
    return "This install stops Claude at a share of its windows, but that window " +
      "could not be read just now, so this run was not judged against it. Try again.";
  }
  return installWindowDoorRefusal(provider, policy, claude);
}

/**
 * Where the two window limits are set, named inside every sentence about them.
 *
 * The group rather than the section, because "Spending limits" is the heading
 * the two fields sit under and the section's own title ("Default guard set")
 * says nothing about a limit. `LimitsSection` on that page is *not* where they
 * are, and sending somebody to it would send them to the ceilings these limits
 * are measured against.
 */
const INSTALL_WINDOW_SETTINGS = "Settings → Default guard set → Spending limits";

/** The exemption every sentence about these limits has to carry, see above. */
const INSTALL_WINDOW_EXEMPT =
  "A local or Codex run spends none of it and is never stopped by it.";

/**
 * When a `live-resume` run may look again at an install window refusal, or
 * `null` for "do not park this one".
 *
 * The treatment a run's own `maxSessionFraction` gets, and only that one code
 * gets it: the 5-hour window is the sole quantity here that refills on its own,
 * on a schedule, with no configuration — which is `RESUME_MARGIN_MS`' reason and
 * `evaluateBudget`'s, and the weekly limit has no reset instant at all in its
 * default rolling mode. `install_weekly` is checked ahead of the 5-hour one by
 * `evaluateInstallWindowGuard`, so a run over both is stopped rather than parked
 * here too, exactly as `evaluateBudget`'s order does for a run over both.
 *
 * The margin is the same one and for the same reason: the boundary comes from
 * transcripts that are flushed as turns complete, so waking exactly at `endsAt`
 * reads the closing window one last time.
 *
 * `evaluateInstallWindowGuard` deliberately returns no `pause` disposition —
 * parking is a decision about a run and there is no run in a pure verdict — so
 * this is where that decision is taken, and both sites that act on the verdict
 * take it here rather than spelling `code === "install_session" &&
 * enforcement === "live-resume"` out twice.
 */
export function installWindowResumeAt(
  enforcement: EnforcementMode,
  verdict: BudgetVerdict,
  session: WindowState,
): number | null {
  if (verdict.allowed) return null;
  if (verdict.code !== "install_session") return null;
  if (enforcement !== "live-resume") return null;
  return session.endsAt + RESUME_MARGIN_MS;
}

/**
 * The park a run waits out on the install's 5-hour limit, as a `BudgetVerdict`,
 * or `null` when there is nothing to wait out.
 *
 * `installWindowResumeAt` answers the two loop doors, which act on the instant
 * alone; this answers the third reader, `planPausedRun`, which needs a verdict
 * because the question there is not "when" but "does this clear the pause".
 * Turning the same answer into a verdict here rather than at that call keeps the
 * mode gate and the code gate in the one function that holds them — a sweeper
 * that spelled them out again would be a third copy of "only the 5-hour one, and
 * only under `live-resume`", and the failure of a stale copy is a fleet that
 * parks or resumes wrongly and looks busy either way.
 *
 * `null` for a `local` or `codex` run's verdict, an off limit, the weekly code
 * and any mode but `live-resume`, because `installWindowResumeAt` returns `null`
 * for each — and a run parked on the weekly code never parks in the first place,
 * since the pre-cycle guard ends a run on it.
 */
export function installWindowParkForRun(
  enforcement: EnforcementMode,
  verdict: BudgetVerdict,
  session: WindowState,
): BudgetVerdict | null {
  const resumeAt = installWindowResumeAt(enforcement, verdict, session);
  // `installWindowResumeAt` already answers `null` for an allowed verdict; this is
  // the narrowing that lets `reason` and `meters` be read off it.
  if (resumeAt === null || verdict.allowed) return null;
  return {
    allowed: false,
    code: "install_session",
    reason: verdict.reason,
    disposition: "pause",
    resumeAt,
    meters: verdict.meters,
  };
}

/**
 * What a dollar limit that bounds a run from *outside* has left, at one moment.
 *
 * The install's rolling limit and a workflow's `maxInstanceCostUSD` both judge
 * other runs by a figure that includes this run's cycle in flight, so the most
 * that cycle may add to it is what the limit has left, the amount the guard
 * would end the run at between cycles. Handed to the CLI as `--max-budget-usd`
 * that is a bound on a real cycle and no guess: nothing the guard would have
 * allowed is cut off by it.
 */
export interface SpendHeadroom {
  /** Which limit this is, for the sentence that names it when the CLI stops there. */
  scope: "install" | "workflow";
  limitUSD: number;
  /** The guard figure the limit was compared against, never the measured floor. */
  spentGuardUSD: number;
  /**
   * `limitUSD - spentGuardUSD`, floored at 0. Zero is *exhausted*, which the
   * pre-cycle guard has ended the run for before anything reads this; it stays
   * a number rather than becoming `null` because `null` is "no limit applies",
   * and the two must never be confusable at the one place a budget is handed
   * to a child.
   */
  leftUSD: number;
}

/**
 * The headroom under one dollar limit, or `null` when none is configured.
 *
 * Pure, for `evaluateInstallBudget`'s reason: what reads the figure is the
 * caller. `null` means no dollar limit applies; a workflow bounded only by
 * window fractions is out of scope, because a fraction is not a number of
 * dollars a child can be handed.
 */
export function spendHeadroom(
  scope: SpendHeadroom["scope"],
  limitUSD: number | null,
  spentGuardUSD: number,
): SpendHeadroom | null {
  if (limitUSD === null) return null;
  return {
    scope,
    limitUSD,
    spentGuardUSD,
    leftUSD: Math.max(0, limitUSD - spentGuardUSD),
  };
}

/**
 * The tighter of two headrooms: the limit that would stop the run first.
 *
 * A tie goes to the install, the wider limit, which the pre-cycle guard also
 * asks first. Either side `null` is the other one, and both `null` is no bound.
 */
export function tighterHeadroom(
  install: SpendHeadroom | null,
  workflow: SpendHeadroom | null,
): SpendHeadroom | null {
  if (install === null) return workflow;
  if (workflow === null) return install;
  return workflow.leftUSD < install.leftUSD ? workflow : install;
}
