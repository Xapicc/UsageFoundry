import type { UsageEntry } from "./transcripts";
import {
  type TokenCounts,
  ZERO_TOKENS,
  addTokens,
  addTokensInto,
  totalTokens,
} from "./pricing";
import {
  type ToolCall,
  type ToolComposition,
  buildToolComposition,
} from "./toolComposition";

/**
 * Rolls raw usage entries up into the limit windows Claude Code actually
 * enforces: a 5-hour session block and a weekly quota.
 *
 * Caveat that the UI must keep visible: Anthropic does not publish the numeric
 * value of a subscription's limits, and there is no endpoint to read them. The
 * *windows* here are real and computed from your own data; the *ceilings* they
 * are measured against come from user configuration and are estimates.
 */

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * One limit window as the provider itself reports it.
 *
 * This is the only figure here that is not derived. Everything else in this
 * module is our arithmetic over local transcripts measured against a ceiling
 * somebody typed; this is Anthropic's own answer for the account, covering
 * every surface that shares the allowance — Claude Code, the web app, Desktop,
 * Cowork — including all the ones that leave nothing on this disk to read.
 */
export interface PlanWindow {
  /** 0–1. The provider reports a percentage; `planUsage.ts` divides. */
  utilization: number;
  /** Epoch ms at which the window resets, or null when none is named. */
  resetsAt: number | null;
}

export interface PlanUsage {
  /** The 5-hour window. */
  session: PlanWindow | null;
  /** The seven-day window. */
  weekly: PlanWindow | null;
  /**
   * Weekly walls scoped to one model family ("Opus", "Fable").
   *
   * Each is a ceiling in its own right and can stop a run while the all-model
   * weekly window is nowhere near full, so the guard takes the worst of them
   * (`guardFraction`) while the meter keeps reporting the window it is
   * labelled with. Empty on an account that has none.
   */
  scopedWeekly: Array<{ label: string; window: PlanWindow }>;
  /** Epoch ms this was read from the provider — it is cached, so it ages. */
  fetchedAt: number;
}

export interface Aggregate {
  tokens: TokenCounts;
  costUSD: number;
  /**
   * The same turns priced as `guardCostOf` (`pricing.ts`) prices them for a
   * limit: dearer than `costUSD` wherever the record leaves the price open, and
   * equal to it where nothing is open. Acted on by the budget guard; never
   * render the dollar figure — `costUSD` is the reported one, and it stays a
   * floor rather than a guess. Its share of a ceiling is drawn as the hatched
   * band (`guardFraction`).
   */
  costGuardUSD: number;
  entryCount: number;
}

export const ZERO_AGGREGATE: Aggregate = {
  tokens: ZERO_TOKENS,
  costUSD: 0,
  costGuardUSD: 0,
  entryCount: 0,
};

export function aggregate(entries: UsageEntry[]): Aggregate {
  let tokens = ZERO_TOKENS;
  let costUSD = 0;
  let costGuardUSD = 0;
  for (const e of entries) {
    tokens = addTokens(tokens, e.tokens);
    costUSD += e.costUSD;
    costGuardUSD += e.costGuardUSD;
  }
  return { tokens, costUSD, costGuardUSD, entryCount: entries.length };
}

export interface SessionBlock {
  startsAt: number;
  endsAt: number;
  /** Timestamp of the most recent entry in the block. */
  lastActivityAt: number;
  isActive: boolean;
  agg: Aggregate;
  models: string[];
  projects: string[];
}

/**
 * Turn an operator-supplied reset instant into the block boundary it implies.
 *
 * Anthropic restarts the 5-hour window on events that leave no trace in a
 * transcript — changing subscription tier is the known one — and from then on
 * the boundary derived from the entries is measuring against a window that no
 * longer exists. The transcripts cannot be corrected, so the reset instant the
 * user reads out of `/usage` is carried as configuration instead, and the
 * window it opened started five hours before it.
 */
function anchorOf(sessionResetAt: number | null): number | null {
  return sessionResetAt === null ? null : sessionResetAt - FIVE_HOURS_MS;
}

/**
 * Group entries into 5-hour session blocks.
 *
 * A block opens at its first entry and runs for five hours; the next one opens
 * at the first entry after that, which is the rule the provider states — the
 * window starts with your first message and lasts five hours.
 *
 * It does **not** floor the start to the hour. That was a guess, and a costly
 * one: Anthropic issues the reset instant itself, in the
 * `anthropic-ratelimit-unified-reset` response header, and Claude Code's own
 * renderer prints the minutes whenever they are non-zero — so resets plainly do
 * not land on the hour. Flooring moved every boundary up to 59 minutes early
 * and, because each block opens where the last one closed, that error carried
 * down the whole chain. The visible damage was not the clock: a window rolled
 * over early reads as a *fresh, empty* session while the provider is still
 * counting the old one, which is the reading the meter and the guard both act
 * on. Anchoring on the entry itself costs the latency of the opening turn
 * instead — the transcript records the response, not the request that opened
 * the window — which is seconds, and errs the other way: a boundary that is
 * late keeps counting spend against the window still being enforced, so the
 * guard trips early rather than late.
 *
 * `sessionResetAt` forces a boundary: a block open at that moment is closed
 * there, and the block that follows starts at the reset rather than at its own
 * first entry. Splitting rather than filtering keeps the pre-reset work in
 * history, where it did happen and did count.
 */
export function buildSessionBlocks(
  entries: UsageEntry[],
  now = Date.now(),
  sessionResetAt: number | null = null,
): SessionBlock[] {
  const anchor = anchorOf(sessionResetAt);
  const blocks: SessionBlock[] = [];
  let count = 0;
  let blockStart = 0;
  let lastTs = 0;

  // The open block's running totals, accumulated as entries arrive.
  //
  // `buildSnapshot` runs this over the whole history on every poll and before
  // every work cycle, and the per-boundary fold it used to pay — a fresh object
  // allocation per entry, then a `map` + `Set` + `aggregate` over each block —
  // was its single largest cost. Entries arrive time-sorted and a block is a
  // contiguous run of them, so accumulating per entry in arrival order returns
  // the same figures `aggregate` of the block would, and the sets gain their
  // members in first-seen order, which is the order the old `map` + `Set` gave
  // them.
  let tokens = { ...ZERO_TOKENS };
  let costUSD = 0;
  let costGuardUSD = 0;
  let models = new Set<string>();
  let projects = new Set<string>();

  const startFor = (ts: number) =>
    anchor !== null && ts >= anchor && ts < anchor + FIVE_HOURS_MS ? anchor : ts;

  const reset = () => {
    count = 0;
    tokens = { ...ZERO_TOKENS };
    costUSD = 0;
    costGuardUSD = 0;
    models = new Set();
    projects = new Set();
  };

  const adopt = (e: UsageEntry) => {
    // `addTokens` in place: a fresh object per entry is the allocation this
    // rewrite exists to remove, and the helper is the one definition of the
    // field list rather than a fourth copy of it.
    addTokensInto(tokens, e.tokens);
    costUSD += e.costUSD;
    costGuardUSD += e.costGuardUSD;
    models.add(e.model);
    if (e.project) projects.add(e.project);
    count += 1;
  };

  const flush = () => {
    if (count === 0) return;
    // A block that was still open when the provider reset the window ended
    // there, not five hours after its own first entry — so it also stops being
    // the active block, which is the whole point of the override.
    const endsAt =
      anchor !== null &&
      blockStart < anchor &&
      anchor < blockStart + FIVE_HOURS_MS
        ? anchor
        : blockStart + FIVE_HOURS_MS;
    blocks.push({
      startsAt: blockStart,
      endsAt,
      lastActivityAt: lastTs,
      isActive: now < endsAt,
      agg: { tokens, costUSD, costGuardUSD, entryCount: count },
      models: [...models],
      projects: [...projects],
    });
    reset();
  };

  for (const e of entries) {
    // No separate idle-gap rule: `blockStart <= lastTs` always holds, so a gap
    // of five hours has already carried `e` past the window. Reinstating one
    // would assert that going quiet ends a window early, which the provider
    // does not do — five hours elapse whether or not you spend them.
    const pastWindow = e.ts >= blockStart + FIVE_HOURS_MS;
    const crossedReset = anchor !== null && blockStart < anchor && e.ts >= anchor;
    if (count === 0 || pastWindow || crossedReset) {
      // No-op on the first entry, which opens a block rather than closing one.
      flush();
      blockStart = startFor(e.ts);
    }
    lastTs = e.ts;
    adopt(e);
  }
  flush();

  return blocks;
}

export interface WindowState {
  label: string;
  startsAt: number;
  endsAt: number;
  agg: Aggregate;
  /** Raw token volume in the window (cache reads counted at face value). */
  tokens: number;
  /** Equivalent API cost in the window — the cache-weighted measure. */
  costUSD: number;
  /**
   * Primary utilisation. The provider's own figure when we have it, then the
   * cost ceiling, then the token ceiling.
   *
   * The provider's figure leads because it is the answer rather than an
   * estimate of it: no price table, no ceiling to guess, and it counts the
   * surfaces this app cannot see. Measured on this machine, the derived
   * reading against a hand-typed ceiling was low by ~4x — right arithmetic,
   * wrong denominator — which is exactly the failure a percentage cannot
   * survive.
   *
   * Of the two derived readings cost is preferred, because a Claude Code
   * workload is overwhelmingly cache reads, which bill at 0.1x. Counting them
   * at face value against a raw-token ceiling measures conversation length far
   * more than it measures work, and the ratio swings with context size. Cost
   * already applies the 0.1x / 1.25x / 2x multipliers, so it is the stabler
   * proxy for "how much of my plan have I used".
   */
  fraction: number | null;
  /** Which metric `fraction` was derived from. */
  fractionMetric: "plan" | "cost" | "tokens" | null;
  /** The provider's own utilisation for this window, when it answered. */
  planFraction: number | null;
  /** Utilisation against the cost ceiling, when one is configured. */
  costFraction: number | null;
  /** Utilisation against the token ceiling, when one is configured. */
  tokenFraction: number | null;
  /**
   * What the budget guard compares against its threshold: the same preference
   * order as `fraction`, but on the cost `guardCostOf` (`pricing.ts`) gives
   * rather than `costOf`.
   *
   * Equal to `fraction` whenever nothing in the window is left open by its
   * records. When it is higher, the guard will stop a run before the displayed
   * meter looks full — the meter shows what is known to have been spent, the
   * guard acts on what could have been. The dashboard renders the gap rather
   * than letting the two silently disagree.
   *
   * On the provider's own figure the same split still applies, for two further
   * reasons. The weekly meter reports the all-model window it is labelled with,
   * while this takes the worst of that and every model-scoped weekly wall,
   * because being cut off by the Opus week is being cut off. (The one case
   * where the wall also reaches `fraction` is a payload that named no
   * all-model figure at all — there is nothing for the meter to report it
   * instead of, and `planFraction` stays null to say so.) And the provider's
   * percentage is *cached* — five minutes in the ordinary case, up to an hour
   * while requests are being refused — so the spend seen since it was fetched
   * carries it forward, at the rate the reading itself implies
   * (`planFractionCarriedForward`). The derived reading against a typed
   * ceiling is deliberately not taken: it is a fraction of a different
   * denominator, and it re-counts spend the percentage already includes. The
   * provider's figure can only be raised by the carry-forward, never lowered.
   */
  guardFraction: number | null;
  /**
   * The ceiling backing `fraction`, or null when the provider supplied the
   * fraction directly — it names a percentage and no number behind it.
   */
  limit: number | null;
  limitMetric: "plan" | "tokens" | "cost" | null;
  /**
   * When this window runs out at the current burn: the earliest of its own
   * candidates, each bounded by this window's reset, or null when none lands
   * before it.
   *
   * Per window because the snapshot's minimum cannot say whose it is. Read off
   * that one instant, the dashboard could not tell a session running out
   * before its reset from a week running out inside the same session, and
   * naming the wrong one tells the operator to wait for a reset that frees
   * nothing.
   */
  projectedExhaustionAt: number | null;
}

export interface WeeklyAnchor {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  /** Hour of day (0-23) in UTC at which the week rolls over. */
  hourUTC: number;
}

/** Start of the weekly quota period containing `now`. */
export function weekStart(now: number, anchor: WeeklyAnchor | null): number {
  if (!anchor) return now - WEEK_MS; // rolling 7-day window
  const d = new Date(now);
  const cur = new Date(
    Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      anchor.hourUTC,
      0,
      0,
      0,
    ),
  );
  // Walk back to the most recent anchor weekday at or before `now`.
  let delta = (cur.getUTCDay() - anchor.weekday + 7) % 7;
  cur.setUTCDate(cur.getUTCDate() - delta);
  if (cur.getTime() > now) cur.setUTCDate(cur.getUTCDate() - 7);
  return cur.getTime();
}

/**
 * The instant this install's weekly window rolls over, or null when nothing
 * names one and the week is a trailing total.
 *
 * One function because two surfaces have to agree on it: the weekly meter and
 * the "week" buckets on the history card directly beneath it. `buildPeriods`
 * used to consult `weeklyAnchor` alone, which `settings.ts` ships as null — so
 * a stock install drew ISO-Monday buckets under a meter bounded by the
 * provider's reset, and put two different seven-day totals on one page under
 * one word.
 *
 * The provider's instant outranks the operator's for the reason
 * `sessionResetOverrideAt` is outranked one window over: the anchor exists only
 * as a way to hand-correct a boundary this app could not observe.
 */
export function effectiveWeeklyReset(
  planWeekly: PlanWindow | null,
  weeklyAnchor: WeeklyAnchor | null,
  now: number,
): number | null {
  const named = planWeekly?.resetsAt ?? null;
  if (named === null) {
    return weeklyAnchor ? weekStart(now, weeklyAnchor) + WEEK_MS : null;
  }
  if (named > now) return named;

  // A reset instant recurs every seven days, so one that has already passed
  // still names where the *current* week opened — and `planUsage` re-serves the
  // last good reading on an age test alone, so the minutes after a rollover
  // routinely hold one. Rolling it forward rather than dropping it is what
  // keeps the old week out of the total: falling back to a trailing seven days
  // here would sum the whole of the week that just ended plus everything since.
  // The *percentage* does not roll forward with it — see `buildSnapshot`.
  return named + (Math.floor((now - named) / WEEK_MS) + 1) * WEEK_MS;
}

/**
 * The part of a provider reading that still describes a window open at `now`.
 *
 * A reading is live only until the instant it names. `planUsage` re-serves the
 * last good one on an age test alone, so a reading fetched at 05:58 naming
 * 06:00 is still served at 06:03 with no provider failure anywhere, and past
 * that instant it describes a window that has closed. Re-served against the one
 * that opened there it reports a nearly-full allowance on a window that has
 * spent nothing, and `evaluateBudget` refuses runs on the same figure while the
 * card shows it.
 *
 * One function because every surface that reads the percentage has to drop the
 * same readings: `buildSnapshot` for its meters and guards, the dashboard card
 * for the sentences under them, and the calibrate route for the ceiling it
 * divides by the percentage.
 *
 * - The 5-hour reading is retired by the test that retires the window it
 *   anchors: it describes the five hours ending at the instant it names.
 * - The weekly reading, and each model-scoped wall, which rolls over with the
 *   week it scopes. Only the percentage is dropped here. The weekly *instant*
 *   still names where the current week opened, and `effectiveWeeklyReset`
 *   rolls it forward.
 * - A reading that named no instant at all is an absence, not a rollover, and
 *   it stands: this source exists to see the surfaces that share the allowance
 *   and write nothing to this disk.
 */
export function currentPlanReading(plan: PlanUsage, now: number): PlanUsage {
  const isCurrentWeekly = (w: PlanWindow) => w.resetsAt === null || w.resetsAt > now;
  const isCurrentSession = (w: PlanWindow) =>
    w.resetsAt === null ||
    (w.resetsAt - FIVE_HOURS_MS <= now && now < w.resetsAt);
  return {
    session: plan.session && isCurrentSession(plan.session) ? plan.session : null,
    weekly: plan.weekly && isCurrentWeekly(plan.weekly) ? plan.weekly : null,
    scopedWeekly: plan.scopedWeekly.filter((s) => isCurrentWeekly(s.window)),
    fetchedAt: plan.fetchedAt,
  };
}

export interface LimitConfig {
  /** Primary: cost ceiling (USD) for one 5-hour block. */
  sessionCostLimit: number | null;
  /** Primary: cost ceiling (USD) for the weekly window. */
  weeklyCostLimit: number | null;
  /** Secondary: raw-token ceiling for one 5-hour block. */
  sessionTokenLimit: number | null;
  /** Secondary: raw-token ceiling for the weekly window. */
  weeklyTokenLimit: number | null;
  weeklyAnchor: WeeklyAnchor | null;
}

function fractionOf(value: number, limit: number | null): number | null {
  if (limit === null || limit <= 0) return null;
  return value / limit;
}

/**
 * A window measured against configured ceilings alone.
 *
 * The two metric fields are narrowed to the derived pair: the provider reports
 * a percentage for the 5-hour and weekly windows and for nothing else, so a
 * calendar bucket can never carry one and `buildWindow` cannot produce it.
 * `makeWindow` is the one place a first-party reading is layered on top.
 */
type DerivedWindow = Omit<
  WindowState,
  "label" | "planFraction" | "fractionMetric" | "limitMetric" | "projectedExhaustionAt"
> & {
  fractionMetric: "cost" | "tokens" | null;
  limitMetric: "cost" | "tokens" | null;
};

/**
 * Build a window, preferring the cost ceiling. Both fractions are exposed so
 * the UI can show the token view alongside without it driving any decision.
 *
 * Label-free and closure-free so the calendar-period rollup below measures a
 * bucket exactly the way `buildSnapshot` measures the two live windows — the
 * cost-over-tokens preference and the guard split are decisions this codebase
 * makes once.
 */
function buildWindow(
  startsAt: number,
  endsAt: number,
  agg: Aggregate,
  costLimit: number | null,
  tokenLimit: number | null,
): DerivedWindow {
  const tokens = totalTokens(agg.tokens);
  const costFraction = fractionOf(agg.costUSD, costLimit);
  const tokenFraction = fractionOf(tokens, tokenLimit);
  const useCost = costFraction !== null;
  // Same ceiling, same preference order — only the numerator differs, so
  // guardFraction is null exactly when fraction is, and the "no ceiling
  // configured" refusal keeps working off either.
  const guardCostFraction = fractionOf(agg.costGuardUSD, costLimit);

  return {
    startsAt,
    endsAt,
    agg,
    tokens,
    costUSD: agg.costUSD,
    fraction: costFraction ?? tokenFraction,
    fractionMetric: useCost ? "cost" : tokenFraction !== null ? "tokens" : null,
    costFraction,
    tokenFraction,
    guardFraction: guardCostFraction ?? tokenFraction,
    limit: useCost ? costLimit : tokenLimit,
    limitMetric: useCost ? "cost" : tokenFraction !== null ? "tokens" : null,
  };
}

/* ------------------------------------------------------------------ */
/* Agent attribution                                                   */
/* ------------------------------------------------------------------ */

/**
 * The bucket a turn with no sub-agent on it lands in.
 *
 * Named rather than written out twice, because the classifier below has to
 * recognise the same string the rollup emits: a turn that fell into this bucket
 * is main-thread work, not an agent whose definition has gone missing, and the
 * two must never read alike.
 */
export const MAIN_THREAD_BUCKET = "(main thread)";

/**
 * Where the definition behind an agent bucket lives — as far as this install
 * can see.
 *
 * The rollup itself stays exactly what it was: the transcript's own
 * `attributionAgent`, through the same `groupBy` as every other column, so the
 * buckets reconcile to the window total whatever this says. This is an
 * *annotation* on top of it, and the distinction it draws is a real one — an
 * agent the operator wrote down and an agent name that came from somewhere else
 * are different facts, and the card could not tell them apart.
 *
 *  - `main`     — no sub-agent on the turn at all.
 *  - `registry` — a saved agent in this install answers to that name.
 *  - `ambient`  — no saved agent does, but a definition on disk this app did
 *                 not write does. Those reach every child this app spawns and
 *                 always have; see `listAmbientAgents`.
 *  - `both`     — a saved agent *and* an ambient one share the name. Which of
 *                 the two the CLI used is not verified (CLAUDE.md records the
 *                 collision as unverified precisely here), so this says two
 *                 definitions exist rather than picking one and being quietly
 *                 wrong about who did the work.
 *  - `unknown`  — neither. A CLI built-in, a repository's own `.claude/agents`
 *                 in a checkout this classification cannot see, an agent since
 *                 deleted, or a turn from another machine's transcripts.
 *
 * Never null on a row `/usage` renders; null only when nothing looked the
 * names up, which is the orchestrator's guard path — see `buildSnapshot`.
 */
export type AgentOrigin = "main" | "registry" | "ambient" | "both" | "unknown";

/** Case-folded name → where its definition lives. Built by `agentOriginIndex`. */
export type AgentOriginIndex = ReadonlyMap<
  string,
  "registry" | "ambient" | "both"
>;

/** One name as both halves of the index key on it: trimmed and case-folded. */
function agentKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * The lookup the classifier wants, out of the two lists a caller can read.
 *
 * Case-folded because `idx_agents_name` is and because `getAgentByName` matches
 * that way: the name the CLI recorded and the name the operator saved are one
 * agent here for the same reason they are one row there.
 *
 * A saved name and an ambient one that collide produce `both` rather than one
 * winning. Nothing in this app knows which definition the CLI actually used, and
 * a row claiming the operator's own agent did work that a file on disk may have
 * done is exactly the quiet wrongness the registry exists to end.
 */
export function agentOriginIndex(
  registry: Iterable<string>,
  ambient: Iterable<string>,
): AgentOriginIndex {
  const index = new Map<string, "registry" | "ambient" | "both">();
  for (const name of registry) {
    const key = agentKey(name);
    if (key) index.set(key, "registry");
  }
  for (const name of ambient) {
    const key = agentKey(name);
    if (!key) continue;
    index.set(key, index.has(key) ? "both" : "ambient");
  }
  return index;
}

/**
 * Which of the five a bucket is, or null when no lookup was supplied.
 *
 * Pure, and deliberately unable to change what bucket a turn landed in: it is
 * handed the key the rollup already produced. A saved agent being renamed moves
 * nothing here — the transcript recorded the name the CLI registered at the
 * time, and the annotation simply stops matching, which is the truth.
 */
export function agentOrigin(
  bucket: string,
  index: AgentOriginIndex | null,
): AgentOrigin | null {
  if (bucket === MAIN_THREAD_BUCKET) return "main";
  if (index === null) return null;
  return index.get(agentKey(bucket)) ?? "unknown";
}

/** Roll entries up under an arbitrary label, most expensive first. */
function groupBy(
  entries: UsageEntry[],
  key: (e: UsageEntry) => string,
): Array<{ key: string; agg: Aggregate }> {
  const map = new Map<string, UsageEntry[]>();
  for (const e of entries) {
    const k = key(e);
    const bucket = map.get(k);
    if (bucket) bucket.push(e);
    else map.set(k, [e]);
  }
  return [...map.entries()]
    .map(([k, es]) => ({ key: k, agg: aggregate(es) }))
    .sort((a, b) => b.agg.costUSD - a.agg.costUSD);
}

/**
 * One run's own turns, split by who produced them.
 *
 * The same buckets as the by-agent rows on `/usage`,
 * over the entries belonging to one session rather than to a window — so a
 * turn carrying an agent name lands in that agent's row, a turn carrying none
 * lands in `(main thread)`, and the rows add up to `costUSD` with nothing
 * omitted.
 *
 * Which turns carry a name is the CLI's business and this infers nothing. That
 * used to be the same statement as "a delegated turn"; since a run can be
 * *started as* an agent it is not, and whether such a session names itself on
 * its own turns is unmeasured — so a run whose every row sits under one agent
 * and a run whose every row sits under `(main thread)` are both this function
 * working. Nothing here branches on the answer; the two cards say so in words.
 *
 * This is the **transcript** source scoped to one run, which is the source
 * `reconcileKilledCycle` already reads for `spent_usd_est`, not a new one. It is
 * a display figure and only a display figure: it never reaches `runs.spent_usd`,
 * never reaches `buildSnapshot`, never reaches a budget verdict, and is never
 * added to what the CLI reported or to what telemetry reported — those two
 * measure the same run by two other routes and summing any pair of them
 * double-counts the same work.
 */
export interface AgentSpendRow {
  /** The transcript's own bucket key — never a saved agent's current name. */
  agent: string;
  origin: AgentOrigin;
  costUSD: number;
  /** The same turns priced as `guardCostOf` (`pricing.ts`) prices them. */
  costGuardUSD: number;
  tokens: number;
  entryCount: number;
}

export interface AgentSpend {
  costUSD: number;
  costGuardUSD: number;
  tokens: number;
  entryCount: number;
  /**
   * Everything that is not `(main thread)`, whatever put it in another bucket.
   *
   * The name is historical and the doc is the definition: it was coined when a
   * bucket key could only have come from a turn the main thread handed off, and
   * the arithmetic — every row that is not `MAIN_THREAD_BUCKET` — never encoded
   * that reading and does not now. Kept rather than renamed because it is on the
   * wire (`RunAgentSpendDTO`), and because the one label a reader sees was moved
   * off it instead: the meter says "Outside the main thread", which is what the
   * figure is under either flag.
   */
  delegatedCostUSD: number;
  delegatedCostGuardUSD: number;
  /** Cost-descending, main thread included. */
  rows: AgentSpendRow[];
}

export function agentSpend(
  entries: UsageEntry[],
  index: AgentOriginIndex | null = null,
): AgentSpend {
  const rows = groupBy(entries, (e) => e.agent ?? MAIN_THREAD_BUCKET).map(
    ({ key, agg }): AgentSpendRow => ({
      agent: key,
      // Never null on this shape: a caller with no index gets `unknown` for
      // every named agent, which is the true statement that nothing looked.
      origin: agentOrigin(key, index) ?? "unknown",
      costUSD: agg.costUSD,
      costGuardUSD: agg.costGuardUSD,
      tokens: totalTokens(agg.tokens),
      entryCount: agg.entryCount,
    }),
  );

  const total = aggregate(entries);
  const delegated = rows.filter((r) => r.agent !== MAIN_THREAD_BUCKET);

  return {
    costUSD: total.costUSD,
    costGuardUSD: total.costGuardUSD,
    tokens: totalTokens(total.tokens),
    entryCount: total.entryCount,
    delegatedCostUSD: delegated.reduce((s, r) => s + r.costUSD, 0),
    delegatedCostGuardUSD: delegated.reduce((s, r) => s + r.costGuardUSD, 0),
    rows,
  };
}

/** One running group: a label plus the aggregate it is accumulating. */
type GroupAcc = {
  key: string;
  tokens: TokenCounts;
  costUSD: number;
  costGuardUSD: number;
  entryCount: number;
};

/**
 * The trailing-week rollups in one pass over the week's entries.
 *
 * `buildSnapshot` used to pay for this span four times — `aggregate`, then a
 * `groupBy` each for model, project and agent, and a fifth walk for the
 * since-fetch residue when a provider reading is in play — on top of a
 * filtered copy of the span itself. It runs before every work cycle as well as
 * on every poll, so every pass was paid wherever a snapshot is built. One
 * cursor over the time-sorted entries instead, and no per-group arrays of
 * entries. Every figure is the same addition in the same order the old rollups
 * made — entries arrive time-sorted and a group is a subsequence of that order
 * — so every number is the one those rollups returned.
 */
function weeklyRollups(
  entries: UsageEntry[],
  wkStart: number,
  fetchedAt: number | null,
  agentNames: AgentOriginIndex | null,
): {
  weeklyAgg: Aggregate;
  weeklySinceFetch: number;
  byModel: Array<{ model: string; agg: Aggregate }>;
  byProject: Array<{ project: string; agg: Aggregate }>;
  byAgent: Array<{ agent: string; origin: AgentOrigin | null; agg: Aggregate }>;
} {
  let tokens = { ...ZERO_TOKENS };
  let costUSD = 0;
  let costGuardUSD = 0;
  let entryCount = 0;
  let weeklySinceFetch = 0;

  const modelGroups = new Map<string, GroupAcc>();
  const projectGroups = new Map<string, GroupAcc>();
  const agentGroups = new Map<string, GroupAcc>();

  const addInto = (g: GroupAcc, e: UsageEntry) => {
    addTokensInto(g.tokens, e.tokens);
    g.costUSD += e.costUSD;
    g.costGuardUSD += e.costGuardUSD;
    g.entryCount += 1;
  };

  const groupInto = (groups: Map<string, GroupAcc>, key: string, e: UsageEntry) => {
    let g = groups.get(key);
    if (g === undefined) {
      g = { key, tokens: { ...ZERO_TOKENS }, costUSD: 0, costGuardUSD: 0, entryCount: 0 };
      groups.set(key, g);
    }
    addInto(g, e);
  };

  // The week's span is a suffix of the time-sorted entries, so a cursor reaches
  // it without the filtered copy this used to take as its argument.
  let i = 0;
  while (i < entries.length && entries[i].ts < wkStart) i++;
  for (; i < entries.length; i++) {
    const e = entries[i];
    addTokensInto(tokens, e.tokens);
    costUSD += e.costUSD;
    costGuardUSD += e.costGuardUSD;
    entryCount += 1;
    if (fetchedAt !== null && e.ts >= fetchedAt) weeklySinceFetch += e.costGuardUSD;
    groupInto(modelGroups, e.model, e);
    groupInto(projectGroups, e.project || "(unknown)", e);
    groupInto(agentGroups, e.agent ?? MAIN_THREAD_BUCKET, e);
  }

  const toAgg = (g: GroupAcc): Aggregate => ({
    tokens: g.tokens,
    costUSD: g.costUSD,
    costGuardUSD: g.costGuardUSD,
    entryCount: g.entryCount,
  });
  const byCost = <T extends { agg: Aggregate }>(rows: T[]): T[] =>
    rows.sort((a, b) => b.agg.costUSD - a.agg.costUSD);

  // Attribution Claude Code already records on every turn. Turns with no
  // sub-agent get an explicit bucket rather than being dropped, so the rows
  // still add up to the window total and a large "(main thread)" share reads
  // as the fact it is instead of a gap in the data.
  // The bucket key stays the name the CLI recorded, always. `origin` says where
  // this install found a definition for that name, which is a fact about the
  // registry rather than about the turn — renaming a saved agent moves no spend
  // between rows, it only stops the annotation matching.
  const byAgent = byCost(
    [...agentGroups.values()].map((g) => ({
      agent: g.key,
      agg: toAgg(g),
      origin: agentOrigin(g.key, agentNames),
    })),
  );

  return {
    weeklyAgg: { tokens, costUSD, costGuardUSD, entryCount },
    weeklySinceFetch,
    byModel: byCost(
      [...modelGroups.values()].map((g) => ({ model: g.key, agg: toAgg(g) })),
    ),
    byProject: byCost(
      [...projectGroups.values()].map((g) => ({ project: g.key, agg: toAgg(g) })),
    ),
    byAgent,
  };
}

export interface UsageSnapshot {
  now: number;
  session: WindowState;
  weekly: WindowState;
  /**
   * The newest 48 blocks, newest first. Read by the orchestrator's
   * `lastSpendingWindowEnd`, which needs the end of the last block that held
   * spend; `/api/usage` does not ship it, because no page draws it.
   */
  blocks: SessionBlock[];
  /** Tokens per hour over the trailing hour of activity. */
  burnTokensPerHour: number;
  burnCostPerHour: number;
  /**
   * Projected epoch ms at which the binding window is exhausted at the
   * current burn rate, or null when nothing is projected to run out.
   *
   * The earlier of the two windows' own `projectedExhaustionAt`, and it does
   * not say which: anything that sets it against a reset reads the window's.
   */
  projectedExhaustionAt: number | null;
  byModel: Array<{ model: string; agg: Aggregate }>;
  byProject: Array<{ project: string; agg: Aggregate }>;
  /**
   * Cost by sub-agent, with main-thread work in its own bucket, and where each
   * bucket's definition lives.
   *
   * `origin` is null when the caller supplied no lookup — see `buildSnapshot`'s
   * last argument. Null is "nobody checked", which is a different sentence from
   * `unknown` ("checked, and this install has no such agent"), and the two must
   * not collapse: the guard path never checks, and a row there claiming the
   * operator has no such agent would be an invention.
   */
  byAgent: Array<{
    agent: string;
    agg: Aggregate;
    origin: AgentOrigin | null;
  }>;
  /**
   * What filled the contexts this window paid for.
   *
   * **A composition reading, not a fourth breakdown and not a cost source.** The
   * three above put every turn in exactly one bucket and reconcile to the window
   * total; this one counts characters of tool output and reconciles only to
   * itself, because a `tool_result` is not a billable turn and carries no usage
   * at all. Its shape is deliberately unlike theirs — an object with `rows`
   * rather than an array of `{ …, agg }` — so nothing written for one of them
   * can be pointed at this and quietly report characters as dollars. The
   * argument in full is on `toolComposition.ts`.
   *
   * Empty when the caller passed no tool calls, which the orchestrator's guard
   * path does: nothing here reaches a budget verdict and re-rolling it before
   * every work cycle would be paid for by the run being guarded.
   */
  byTool: ToolComposition;
  totalCostUSD: number;
  /**
   * The provider's own reading, when it answered, so the UI can say how old it
   * is and name the model-scoped weekly walls that never reach a meter.
   *
   * It is not a fourth cost source and is never added to anything: it carries
   * percentages and reset instants, no money and no tokens.
   */
  plan: PlanUsage | null;
  /**
   * The readings from `plan` that the meters and guards were built from:
   * `currentPlanReading`'s, with every window whose reset has passed dropped.
   *
   * Anything that states a fact about the windows on screen reads this rather
   * than `plan`. The raw copy is still re-served for up to an hour after a
   * rollover, so a card reading it named a closed week's Opus wall and called a
   * derived reset "reported by Anthropic" after the snapshot had dropped both.
   * `plan` stays for its age, which the two share.
   */
  currentPlan: PlanUsage | null;
}

/**
 * The provider's reading, carried forward by the work that landed after it.
 *
 * The provider's percentage is *cached* — `planUsage.ts` refreshes it at most
 * every five minutes and keeps serving the last good one for up to an hour
 * while requests are being refused — so with several runs sharing one account,
 * every cycle that starts inside a refresh interval is authorised by the same
 * frozen number, and the window can be walked from under the guard to over it
 * without the guard seeing a figure that moved. Locally observed spend is the
 * only current evidence there is, so it has to be able to raise the guard.
 *
 * What it must not do is arrive in someone else's units. This used to take
 * `max(planFraction, costGuardUSD / typedCeiling)`, and that comparison is
 * wrong twice over. The two terms are fractions of *different denominators* —
 * one of the account's real allowance, which Anthropic publishes no number
 * for, the other of a ceiling the operator guessed — which is the exact error
 * `planUsage.ts` exists to end ("the arithmetic was never the problem; the
 * denominator was"). And the derived term counts the window's spend from its
 * start, all of which the provider's own percentage has *already counted*, so
 * the same work was charged to the guard twice. Measured against a live Max
 * account mid-window: $2,388 of derived weekly spend that the provider called
 * 70%, so any ceiling in the range an operator would plausibly type read
 * between 2.4x and 24x the true figure and painted the whole gap as a hatched
 * band on the weekly meter.
 *
 * So only the spend that landed *after* the reading was taken carries it
 * forward, and it is converted at the rate that reading itself implies: if
 * this window's own turns cost $X at fetch time and the provider called that
 * P%, then one percent of the allowance is $X/P, whatever the plan actually
 * is. Both terms are then fractions of the same thing, no configured ceiling
 * is consulted, and a window with no spend since the fetch — the ordinary case
 * between refreshes — returns the provider's figure unchanged.
 *
 * It can only ever raise the reading, never lower it.
 */
function planFractionCarriedForward(
  planFraction: number,
  windowCostGuardUSD: number,
  sinceFetchCostGuardUSD: number,
): number {
  if (sinceFetchCostGuardUSD <= 0) return planFraction;

  // What this window had spent when the provider last looked. At or below
  // zero there is no baseline to scale from — the reading described a window
  // this disk has no turns for — and inventing a rate is what got us here.
  const atFetch = windowCostGuardUSD - sinceFetchCostGuardUSD;
  if (planFraction <= 0 || atFetch <= 0) return planFraction;

  return planFraction * (windowCostGuardUSD / atFetch);
}

/**
 * The whole allowance a provider reading implies, in the guard's dollars, or
 * null when the reading gives nothing to scale from.
 *
 * The same rate `planFractionCarriedForward` converts at — this window's spend
 * at fetch over the percentage the provider called it — so a projection built
 * on it runs out exactly where that carried-forward reading reaches 100%. It is
 * a denominator for the exhaustion projection and nothing else: the percentage
 * behind it must never reach `costUSD`, and no guard reads this.
 */
function allowanceImpliedBy(
  planFraction: number | null,
  windowCostGuardUSD: number,
  sinceFetchCostGuardUSD: number,
): number | null {
  if (planFraction === null || planFraction <= 0) return null;
  const atFetch = windowCostGuardUSD - sinceFetchCostGuardUSD;
  if (atFetch <= 0) return null;
  return atFetch / planFraction;
}

/**
 * One meter, from this app's arithmetic and whatever the provider said about
 * the same window.
 *
 * At module scope rather than inside `buildSnapshot` because it reads nothing
 * from that function's state — every input is a parameter, which is what makes
 * the precedence below the whole of the rule: which figure a meter reports and
 * which one a guard acts on depend on this window's own three readings and on
 * nothing else about the snapshot around it.
 *
 * Its run-out is the one field it cannot fill: that needs the trailing hour's
 * burn, which is the snapshot's, so `buildSnapshot` adds it.
 */
function makeWindow(
  label: string,
  startsAt: number,
  endsAt: number,
  agg: Aggregate,
  costLimit: number | null,
  tokenLimit: number | null,
  planWindow: PlanWindow | null,
  /**
   * Worst of every wall on this window, or null when the provider named
   * none. Null rather than 0, because this figure has to be able to stand on
   * its own below when there is no top-level reading beside it, and a 0
   * there would report an unread window as an empty one.
   */
  planGuard: number | null = null,
  /**
   * What this window has spent since the provider's reading was taken — the
   * only part of the derived figure that reading has not already counted.
   */
  sinceFetchCostGuardUSD = 0,
): Omit<WindowState, "projectedExhaustionAt"> {
  const derived = buildWindow(startsAt, endsAt, agg, costLimit, tokenLimit);
  const planFraction = planWindow ? planWindow.utilization : null;

  // The derived readings survive either way: `costFraction`/`tokenFraction`
  // are what the "your configured ceiling says otherwise" footnote is drawn
  // from, so the provider's figure displaces them at `fraction` without
  // overwriting them.
  if (planFraction === null) {
    // A model-scoped wall stands on its own when the provider named no
    // top-level figure for this window — `parsePlanUsage` accepts exactly
    // that payload (`five_hour` and `limits[]`, no `seven_day`). Falling
    // through to the derived reading here dropped an Opus week at 95% back
    // to `no-ceiling`, so the weekly guard stopped existing on an account
    // that has the wall the guard was written for.
    //
    // It is already a fraction of a provider allowance — `planUsage.ts`
    // divides the body's percent — so it goes in as it is, and it is *not*
    // carried forward: `planFractionCarriedForward` scales a reading by this
    // window's own spend, and an Opus-only percentage against all-model
    // spend is the mixed-denominator error one branch down. `planFraction`
    // stays null, because the provider still named no figure for the window
    // this meter is labelled with.
    if (planGuard === null) return { label, ...derived, planFraction: null };

    return {
      label,
      ...derived,
      planFraction: null,
      fraction: planGuard,
      fractionMetric: "plan",
      guardFraction: planGuard,
      // Nothing to describe: the provider names a percentage, not a ceiling.
      limit: null,
      limitMetric: "plan",
    };
  }

  return {
    label,
    ...derived,
    planFraction,
    fraction: planFraction,
    fractionMetric: "plan",
    // The worst of every wall on this window, in one set of units.
    //
    // The provider's own reading carried forward by the spend it has not yet
    // seen (see `planFractionCarriedForward`, which is where the reason this
    // is not `derived.guardFraction` is written down), against every
    // model-scoped weekly wall — because being cut off by the Opus week is
    // being cut off. Both are fractions of a provider allowance. The typed
    // ceiling is deliberately absent: it is a guess at a denominator the
    // provider has just supplied the numerator for, and mixing the two is
    // what made this meter read double.
    //
    // `fraction` stays the provider's figure alone, so the carried-forward
    // part shows up as `Meter`'s hatched band rather than moving the bar.
    guardFraction: Math.max(
      planFractionCarriedForward(
        planFraction,
        agg.costGuardUSD,
        sinceFetchCostGuardUSD,
      ),
      planGuard ?? 0,
    ),
    // Nothing to describe: the provider names a percentage, not a ceiling.
    limit: null,
    limitMetric: "plan",
  };
}

/**
 * The dashboard's two meters, their breakdowns and the projections that bound
 * them, over the process's whole usage history.
 *
 * **`entries` must be sorted by `ts` ascending.** `scanUsage` sorts, and every
 * caller passes its output or a filter of it — the guard path that runs this
 * before every work cycle included — so the sort is the function's contract,
 * not a detail of one source. The one-pass spans it requires are order-
 * dependent in a way their predecessors were not: the trailing week and the
 * trailing hour are reached by cursors over that order rather than the
 * filtered copies they used to be, and a cursor on unsorted input counts turns
 * from before the span's start into the week's total and its breakdowns and
 * into the trailing-hour burn. The week is the figure the guard reads, and
 * nothing on the page would show why it moved. Block building has always held
 * the same precondition, `buildSessionBlocks`'s doc states it, and the rest of
 * this function now does too.
 */
export function buildSnapshot(
  entries: UsageEntry[],
  limits: LimitConfig,
  now = Date.now(),
  sessionResetAt: number | null = null,
  plan: PlanUsage | null = null,
  /**
   * Which agent names this install has a definition for, or null to leave the
   * question unasked.
   *
   * An argument rather than a read, `normalizeWorkflowInput`'s shape and its
   * reason: this module knows nothing about the registry or the filesystem, and
   * the one caller that renders the answer (`/api/usage`) is not the one that
   * calls this before every work cycle. The orchestrator passes nothing, so its
   * guard path costs neither a SQLite read nor a directory walk per cycle — and
   * nothing it reads has an `origin` on it to be wrong about.
   */
  agentNames: AgentOriginIndex | null = null,
  /**
   * The composition reading's records, or nothing to leave the question
   * unasked.
   *
   * `agentNames`' shape and its reason, one step further: these come off the
   * same `scanUsage` the entries do, so they cost the caller nothing to obtain
   * — but rolling them up is a pass over ~60,000 records that decides nothing,
   * and this function is what the orchestrator calls before every work cycle
   * and again on every live tick. Passing nothing yields an empty composition,
   * which is a true statement about a caller that supplied no calls.
   */
  toolCalls: readonly ToolCall[] = [],
): UsageSnapshot {
  // The provider's own reset instant outranks the operator's, because
  // `sessionResetOverrideAt` exists only as a way to hand-correct a boundary
  // this app could not observe. Now that it can be observed, a stale typed
  // value must not keep splitting blocks against a window that has moved.
  const effectiveReset = plan?.session?.resetsAt ?? sessionResetAt;

  const blocks = buildSessionBlocks(entries, now, effectiveReset);
  const activeBlock = blocks.find((b) => b.isActive) ?? null;
  const anchor = anchorOf(effectiveReset);
  // Live only until the reset it names; a stale value keeps splitting history
  // but must never re-open a window that has already rolled over.
  const anchorIsCurrent =
    anchor !== null && anchor <= now && now < anchor + FIVE_HOURS_MS;

  // With no block open and no live override, no window is running: what is
  // reported is the one the next turn would open, which starts when that turn
  // happens. `now` is the only honest stand-in — anything earlier would claim a
  // window is already part-spent.
  const sessionStart = activeBlock
    ? activeBlock.startsAt
    : anchorIsCurrent
      ? anchor
      : now;
  const sessionAgg = activeBlock ? activeBlock.agg : ZERO_AGGREGATE;

  // Same precedence as the session reset, and it retires the same guess: with
  // no `weeklyAnchor` configured this window has no reset instant at all and
  // reports a trailing total, which is a different window from the one the
  // provider is enforcing. Its reset instant makes them the same window — and
  // `buildPeriods` is handed the same reading so the buckets under this meter
  // cover the same seven days it does.
  const weeklyReset = effectiveWeeklyReset(
    plan?.weekly ?? null,
    limits.weeklyAnchor,
    now,
  );
  const wkStart = weeklyReset !== null ? weeklyReset - WEEK_MS : now - WEEK_MS;
  const wkEnd = weeklyReset ?? now;
  // When this week's consumed figure goes back to zero, or null when it never
  // does — the horizon the exhaustion projection below is bounded by.
  //
  // Not `wkEnd`: in the anchorless "Trailing 7 days" mode that is `now`, and
  // bounding a projection by `now` would drop every candidate. That mode is
  // also the one case where a bound would be wrong to apply at all — a
  // trailing total has no reset instant, it decays turn by turn as the oldest
  // ones fall out of the window, so there is no moment at which a projection
  // past it stops describing the window it was computed from.
  const weeklyResetsAt = weeklyReset;

  // The reset instant rolls forward across a rollover; the percentage beside it
  // does not (see `currentPlanReading`). The model-scoped walls have to be
  // filtered as well as the top-level figure: `makeWindow` stands the worst of
  // them up as `fraction` when the provider named no top-level figure, so a
  // stale one left in would put a closed week's percentage back on the meter by
  // the other door.
  const currentPlan = plan ? currentPlanReading(plan, now) : null;
  const planWeekly = currentPlan?.weekly ?? null;
  const scopedWeekly = currentPlan?.scopedWeekly ?? [];
  const planSession = currentPlan?.session ?? null;

  // The week's total, its three breakdowns and the since-fetch residue in one
  // pass — see `weeklyRollups` for why the span is not walked four times.
  // `fetchedAt` is null when no provider reading is in play, which is also how
  // the residue stays zero without a walk.
  const { weeklyAgg, weeklySinceFetch, byModel, byProject, byAgent } = weeklyRollups(
    entries,
    wkStart,
    plan ? plan.fetchedAt : null,
    agentNames,
  );

  // What the session window has spent since the provider's reading was taken.
  // The sum has to run over the same entries as the total that
  // `planFractionCarriedForward` subtracts it from: `sessionAgg` is the block
  // `buildSessionBlocks` found over *all* entries, and that block is not drawn
  // from the week slice the total above uses.
  //
  // Summing the week slice used to be defended on `fetchedAt` and `wkStart`
  // both being at or before `now`, which does not order them against each
  // other. A reading taken before a weekly rollover is the ordinary case for
  // the minutes after one — and for up to an hour while the provider is
  // refusing requests and the last good reading is re-served — and `wkStart` is
  // not aligned to a 5-hour block, so the open block routinely straddles it.
  // Every turn in `[fetchedAt, wkStart)` was then counted in the session's
  // total and not in its residue, leaving `atFetch` too large by whatever fell
  // in that gap: measured on the reported reproduction, a session window at its
  // ceiling read 0.667 and passed a guard set at 0.8, and one at half read 20
  // and refused every review, resolution and chat turn while the meter beside
  // it still said 50%.
  let sessionSinceFetch = 0;
  if (plan && activeBlock) {
    // The block's own bounds rather than the meter's five hours, so this is a
    // sum over exactly the entries `sessionAgg` was built from — a block the
    // provider's reset cut short ends where it was cut. With no block open that
    // aggregate is zero and there is no total for a residue to be taken from.
    //
    // A block that opened inside the week is entirely within the week's range,
    // so the walk that matters on the pre-cycle guard path starts where the
    // week starts; only a block straddling a rollover pays for a pass over the
    // whole history, and only while it is open.
    let i = 0;
    if (activeBlock.startsAt >= wkStart) {
      while (i < entries.length && entries[i].ts < wkStart) i++;
    }
    for (; i < entries.length; i++) {
      const e = entries[i];
      if (e.ts < plan.fetchedAt) continue;
      if (e.ts < activeBlock.startsAt || e.ts >= activeBlock.endsAt) continue;
      sessionSinceFetch += e.costGuardUSD;
    }
  }

  const sessionReading = makeWindow(
    "5-hour session",
    sessionStart,
    sessionStart + FIVE_HOURS_MS,
    sessionAgg,
    limits.sessionCostLimit,
    limits.sessionTokenLimit,
    planSession,
    null,
    sessionSinceFetch,
  );

  const weeklyReading = makeWindow(
    weeklyReset !== null ? "Weekly quota" : "Trailing 7 days",
    wkStart,
    wkEnd,
    weeklyAgg,
    limits.weeklyCostLimit,
    limits.weeklyTokenLimit,
    planWeekly,
    scopedWeekly.length > 0
      ? Math.max(...scopedWeekly.map((s) => s.window.utilization))
      : null,
    weeklySinceFetch,
  );

  // Burn rate over the trailing hour, which tracks a bursty agent workload far
  // better than averaging across the whole window.
  //
  // A cursor over the time-sorted entries rather than a filtered copy: the
  // range is always a suffix of the array, and copying it — plus the object
  // allocation `aggregate` made for every entry in it — is a pass this
  // function can afford not to pay on every call.
  const hourAgo = now - 3_600_000;
  let recentI = 0;
  while (recentI < entries.length && entries[recentI].ts < hourAgo) recentI++;
  const recentAgg = {
    tokens: { ...ZERO_TOKENS },
    costUSD: 0,
    costGuardUSD: 0,
    entryCount: 0,
  };
  for (; recentI < entries.length; recentI++) {
    const e = entries[recentI];
    addTokensInto(recentAgg.tokens, e.tokens);
    recentAgg.costUSD += e.costUSD;
    recentAgg.costGuardUSD += e.costGuardUSD;
    recentAgg.entryCount += 1;
  }
  const burnTokensPerHour = totalTokens(recentAgg.tokens);
  const burnCostPerHour = recentAgg.costUSD;
  // The rate a provider-backed window is projected at, in the units of the
  // allowance `allowanceImpliedBy` measures it against.
  const burnGuardPerHour = recentAgg.costGuardUSD;

  // Project each window against every ceiling it is measured by and keep its
  // earliest. Each metric is projected with its own burn rate — projecting a
  // cost ceiling from a token rate (or vice versa) would be meaningless for a
  // workload whose token/cost ratio moves with cache-read volume.
  //
  // Each candidate is bounded by its own window's reset, because past that
  // instant the window it was computed from no longer exists: the consumed
  // figure goes to zero and the remaining headroom the arithmetic extrapolated
  // is replaced by a full allowance. Measured on this install, a 5-hour window
  // 1.2h from resetting projected 8.8h out and won the `Math.min` against a
  // weekly candidate 32.6h out — the dashboard named an instant 7.6h after the
  // window it measures had already reset, and because the earliest candidate
  // always wins, that understates headroom rather than overstating it. A
  // candidate past its horizon is dropped rather than clamped to it: the
  // window is not projected to run out, which is a different statement from
  // "it runs out exactly at the reset". Every one dropped is `null`, which the
  // dashboard already renders as no projection.
  const withinReset = (at: number, resetsAt: number | null): number | null =>
    resetsAt !== null && at > resetsAt ? null : at;

  const etaFor = (
    consumed: number,
    limit: number | null,
    ratePerHour: number,
    /** When this window zeroes, or null for one that never does. */
    resetsAt: number | null,
  ): number | null => {
    if (limit === null || limit <= 0) return null;
    const remaining = limit - consumed;
    // A window already at its ceiling has run out whatever is burning. This
    // sits ahead of the rate guard because an idle window — a block whose spend
    // all landed more than an hour ago — has a rate of zero, and a null there
    // reads as "lasts to reset" under a meter that says 100% or more.
    if (remaining > 0 && ratePerHour <= 0) return null;
    return withinReset(
      remaining <= 0 ? now : now + (remaining / ratePerHour) * 3_600_000,
      resetsAt,
    );
  };

  // A window whose meter is the provider's percentage is projected against the
  // allowance that reading implies, and its typed ceilings are not consulted:
  // they are a guess at the denominator the provider has just answered for, so
  // a projection from them described a different figure from the bar above it
  // — a 92% meter over "Not projected to run out", because $100 typed put the
  // end 8h out where $20 at 92% puts it ten minutes out. A model-scoped wall
  // offers nothing here (`planFraction` is null when one stands alone), since
  // its percentage is of Opus-only spend and the burn rate is all-model.
  //
  // The one exception is the provider saying the window is empty. That is a
  // statement about the whole window and needs no allowance to scale or rate to
  // divide by, so it is projected at `now` before `allowanceImpliedBy` is asked:
  // that returns null for a window this disk has no spend from before the
  // reading for — and the provider's percentage counts usage this disk never
  // saw (claude.ai, another machine, another login), so a full window with an
  // empty local history is an ordinary state, not a corner. It reads the
  // provider's own `planFraction` and not `guardFraction`, which carries
  // forward and also takes the model-scoped walls: a 100% Opus week under a
  // 50% all-model meter is not this meter's run-out.
  const candidatesFor = (
    w: Omit<WindowState, "projectedExhaustionAt">,
    costLimit: number | null,
    tokenLimit: number | null,
    sinceFetchCostGuardUSD: number,
    resetsAt: number | null,
  ): Array<number | null> => {
    if (w.fractionMetric !== "plan") {
      return [
        etaFor(w.costUSD, costLimit, burnCostPerHour, resetsAt),
        etaFor(w.tokens, tokenLimit, burnTokensPerHour, resetsAt),
      ];
    }
    if (w.planFraction !== null && w.planFraction >= 1) {
      return [withinReset(now, resetsAt)];
    }
    return [
      etaFor(
        w.agg.costGuardUSD,
        allowanceImpliedBy(w.planFraction, w.agg.costGuardUSD, sinceFetchCostGuardUSD),
        burnGuardPerHour,
        resetsAt,
      ),
    ];
  };

  const earliest = (candidates: Array<number | null>): number | null => {
    const kept = candidates.filter((v): v is number => v !== null);
    return kept.length ? Math.min(...kept) : null;
  };

  const session: WindowState = {
    ...sessionReading,
    projectedExhaustionAt: earliest(
      candidatesFor(
        sessionReading,
        limits.sessionCostLimit,
        limits.sessionTokenLimit,
        sessionSinceFetch,
        sessionReading.endsAt,
      ),
    ),
  };
  const weekly: WindowState = {
    ...weeklyReading,
    projectedExhaustionAt: earliest(
      candidatesFor(
        weeklyReading,
        limits.weeklyCostLimit,
        limits.weeklyTokenLimit,
        weeklySinceFetch,
        weeklyResetsAt,
      ),
    ),
  };
  const projectedExhaustionAt = earliest([
    session.projectedExhaustionAt,
    weekly.projectedExhaustionAt,
  ]);

  return {
    now,
    session,
    weekly,
    blocks: blocks.slice(-48).reverse(),
    burnTokensPerHour,
    burnCostPerHour,
    projectedExhaustionAt,
    byModel,
    byProject,
    byAgent,
    // The same window the three breakdowns cover, so the two cards on the page
    // describe one span. The aggregate goes in because the placement rates are
    // the window's own bill over the window's own placed tokens — see
    // `ToolComposition`, which is where the reason they are rates and not
    // totals is written down.
    byTool: buildToolComposition(
      toolCalls,
      wkStart,
      weeklyAgg.tokens,
      weeklyAgg.costUSD,
    ),
    totalCostUSD: entries.reduce((s, e) => s + e.costUSD, 0),
    plan,
    currentPlan,
  };
}

/* ------------------------------------------------------------------ */
/* Calendar periods                                                    */
/* ------------------------------------------------------------------ */

/**
 * A history of spend cut into calendar buckets, which is a different question
 * from the two windows above and deliberately kept apart from them.
 *
 * The windows answer "may I start a run right now"; these answer "what has this
 * been costing me". Nothing here reaches `evaluateBudget` — see the note on
 * `spanLimit` for why a day and a month can carry a percentage at all when
 * Anthropic enforces no allowance over either.
 */
export type PeriodGranularity = "day" | "week" | "month";

/**
 * How far back each granularity looks. A fortnight of days, a quarter of weeks,
 * a year of months — enough to see a trend in each without the card becoming
 * the page. Buckets older than the first recorded turn are dropped before this
 * count is met, so a fresh install shows what it has rather than eleven empty
 * months above one real one.
 */
export const PERIOD_COUNT: Record<PeriodGranularity, number> = {
  day: 14,
  week: 12,
  month: 12,
};

export interface PeriodBucket {
  /** Stable React key: a boundary instant is not unique across granularities. */
  key: string;
  startsAt: number;
  /** Exclusive, and always the next bucket's `startsAt`. */
  endsAt: number;
  costUSD: number;
  tokens: number;
  entryCount: number;
  /** Share of the ceiling for a period this long. Null when none is configured. */
  fraction: number | null;
  fractionMetric: "cost" | "tokens" | null;
  /** The same reading on the cost `guardCostOf` (`pricing.ts`) gives. */
  guardFraction: number | null;
  limit: number | null;
  /** True for the bucket `now` falls in — it is still filling. */
  isCurrent: boolean;
}

export interface PeriodSeries {
  granularity: PeriodGranularity;
  /** IANA zone the calendar boundaries were cut in. */
  timeZone: string;
  /**
   * How the ceiling behind `fraction` was arrived at, so the card can say it.
   * Null when no weekly ceiling is configured and every bucket reads unknown.
   */
  limitBasis: "weekly" | "prorated" | null;
  /**
   * The instant before which this history may be incomplete, or null.
   *
   * Transcripts are pruned on their own horizon (`retention.ts`), and this card
   * offers twelve months against a default of thirty days — so a bucket that
   * starts before the cutoff covers files that are no longer there. Making the
   * horizon a year would defeat the retention, so the card says so instead.
   *
   * An argument rather than a read, `buildSnapshot`'s agent-origin rule and for
   * its reason: this module knows nothing about SQLite or the settings table,
   * and the orchestrator's own callers pass nothing and get null — which is
   * "nobody asked", never "complete".
   */
  completeFrom: number | null;
  /** Newest first. */
  buckets: PeriodBucket[];
}

/** Cached per zone: `formatToParts` is called once per boundary, not per entry. */
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zoneFormatters.set(timeZone, f);
  }
  return f;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function zonedParts(ts: number, timeZone: string): ZonedParts {
  const parts = zoneFormatter(timeZone).formatToParts(new Date(ts));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    // `hourCycle: "h23"` is requested above; the modulo is the belt to its
    // braces, because some ICU builds still render midnight as hour 24 and
    // that would push every boundary a day forward.
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Milliseconds `timeZone` is ahead of UTC at `ts`. */
export function zoneOffset(ts: number, timeZone: string): number {
  const p = zonedParts(ts, timeZone);
  return (
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts
  );
}

/**
 * Epoch ms of local midnight on a calendar date in `timeZone`.
 *
 * Two passes, because the offset depends on the instant being solved for: the
 * first guess reads the offset at the same wall time in UTC, which is an hour
 * out across a DST change, and the second reads it at the instant that guess
 * produced. On a spring-forward day whose local midnight does not exist this
 * lands an hour to one side of it — harmless here, because a bucket's end is
 * taken from the next bucket's start rather than computed, so the series stays
 * contiguous whatever this returns.
 */
function zonedMidnight(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day);
  const first = wall - zoneOffset(wall, timeZone);
  return wall - zoneOffset(first, timeZone);
}

/**
 * The `count` most recent period starts, oldest first, followed by the end of
 * the newest — so `bounds[i]`/`bounds[i + 1]` is bucket `i` and no gap can open
 * between two buckets.
 */
function periodBoundaries(
  granularity: PeriodGranularity,
  count: number,
  now: number,
  timeZone: string,
  /**
   * When this install's week rolls over, from `effectiveWeeklyReset`, or null
   * when nothing names an instant and the week is a trailing total.
   */
  weeklyReset: number | null,
): number[] {
  // Something names when this week rolls over — the provider's own reading, or
  // failing that the anchor the operator configured — and the newest bucket has
  // to be the same seven hours-to-the-minute as the weekly meter on `/`. A
  // calendar Monday would put a different total under the same word on
  // `/usage`.
  if (granularity === "week" && weeklyReset !== null) {
    const current = weeklyReset - WEEK_MS;
    const out: number[] = [];
    for (let i = count - 1; i >= 0; i--) out.push(current - i * WEEK_MS);
    out.push(current + WEEK_MS);
    return out;
  }

  const p = zonedParts(now, timeZone);

  if (granularity === "month") {
    const out: number[] = [];
    // Down to -1, so the last boundary is the *next* month's first and the
    // newest bucket is the month in progress rather than the one before it.
    for (let i = count - 1; i >= -1; i--) {
      // Normalised through a UTC date so December rolls the year rather than
      // producing month 13.
      const d = new Date(Date.UTC(p.year, p.month - 1 - i, 1));
      out.push(
        zonedMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, timeZone),
      );
    }
    return out;
  }

  // A day and an anchorless week both step whole local days back from a local
  // midnight. The weekday is read off the *zoned* date, or a Sunday evening in
  // a positive offset would be treated as the Monday that follows it.
  const step = granularity === "week" ? 7 : 1;
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  const intoWeek = granularity === "week" ? (weekday + 6) % 7 : 0; // ISO: Monday opens
  const first = intoWeek + step * (count - 1);

  const out: number[] = [];
  for (let i = 0; i <= count; i++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day - first + i * step));
    out.push(
      zonedMidnight(
        d.getUTCFullYear(),
        d.getUTCMonth() + 1,
        d.getUTCDate(),
        timeZone,
      ),
    );
  }
  return out;
}

/**
 * The ceiling a bucket of length `spanMs` is measured against.
 *
 * Anthropic enforces a 5-hour window and a weekly one and nothing in between,
 * so the weekly ceiling is the only configured number a calendar bucket can be
 * compared with at all. A week uses it as it stands; a day and a month get it
 * spread evenly over their own length. That is a *rate*, not a published
 * allowance — which is why `PeriodSeries.limitBasis` travels with it and the
 * card says so in words. It is still derived from a number the operator typed,
 * which is what separates it from the invented ceilings `DEFAULTS` refuses to
 * carry, and no guard reads it: `evaluateBudget` never sees a period.
 */
function spanLimit(weeklyLimit: number | null, spanMs: number): number | null {
  if (weeklyLimit === null || spanMs <= 0) return null;
  return weeklyLimit * (spanMs / WEEK_MS);
}

/**
 * Whether this build's ICU knows `name` as a zone.
 *
 * Split out of `resolveTimeZone` because the two callers want opposite things
 * from an unknown name. A calendar bucket falls back to the server's zone — a
 * day cut an hour out is a display error the operator can see and correct. A
 * *schedule* refuses, because nobody is watching when it fires and an hour out
 * is an hour out for the life of the schedule.
 */
export function isTimeZone(name: string): boolean {
  if (!name || name.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * A timezone name from the wire, or the server's own when it is absent or not
 * a zone this build's ICU knows.
 *
 * Calendar buckets cut in the wrong zone are wrong at every edge — an evening
 * turn in CEST lands on the following UTC day, and the container runs in UTC —
 * so the browser sends the zone it is displaying in and this rejects anything
 * that is not one.
 */
export function resolveTimeZone(requested: string | null | undefined): string {
  if (requested && isTimeZone(requested)) return requested;
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * Roll entries into calendar buckets of one granularity.
 *
 * Separate from `buildSnapshot` rather than folded into it because the
 * orchestrator calls that on a ticker — once before every work cycle and again
 * every `liveGuardIntervalSeconds` while one is in flight — and none of this
 * feeds a guard decision. Only `/api/usage` pays for it.
 */
export function buildPeriods(
  entries: UsageEntry[],
  granularity: PeriodGranularity,
  limits: LimitConfig,
  now = Date.now(),
  timeZone = "UTC",
  completeFrom: number | null = null,
  /**
   * The provider's weekly reading, or null to fall back to `weeklyAnchor`.
   *
   * An argument because this module reads nothing: the one caller that renders
   * the answer is the same route that already fetched it for `buildSnapshot`,
   * and handing both the same reading is the whole of what keeps the newest
   * week bucket and the weekly meter over it describing one span.
   */
  planWeekly: PlanWindow | null = null,
): PeriodSeries {
  const count = PERIOD_COUNT[granularity];
  const bounds = periodBoundaries(
    granularity,
    count,
    now,
    timeZone,
    effectiveWeeklyReset(planWeekly, limits.weeklyAnchor, now),
  );

  // Entries arrive time-sorted (`scanUsage` sorts them), so one cursor walks
  // the whole history into the buckets in a single pass.
  let cursor = 0;
  while (cursor < entries.length && entries[cursor].ts < bounds[0]) cursor++;

  const buckets: PeriodBucket[] = [];
  for (let i = 0; i < count; i++) {
    const startsAt = bounds[i];
    const endsAt = bounds[i + 1];
    const slice: UsageEntry[] = [];
    while (cursor < entries.length && entries[cursor].ts < endsAt) {
      slice.push(entries[cursor]);
      cursor++;
    }

    const agg = aggregate(slice);
    const span = endsAt - startsAt;
    const w = buildWindow(
      startsAt,
      endsAt,
      agg,
      spanLimit(limits.weeklyCostLimit, span),
      spanLimit(limits.weeklyTokenLimit, span),
    );

    buckets.push({
      key: `${granularity}:${startsAt}`,
      startsAt,
      endsAt,
      costUSD: w.costUSD,
      tokens: w.tokens,
      entryCount: agg.entryCount,
      fraction: w.fraction,
      fractionMetric: w.fractionMetric,
      guardFraction: w.guardFraction,
      limit: w.limit,
      isCurrent: now >= startsAt && now < endsAt,
    });
  }

  // A bucket that closed before the first transcript was written is not "$0.00
  // spent", it is a period with nothing recorded — and eleven of those push the
  // months that do have data off the bottom of the card.
  const firstTs = entries.length ? entries[0].ts : now;
  const recorded = buckets.filter((b) => b.endsAt > firstTs);

  return {
    granularity,
    timeZone,
    limitBasis: recorded.some((b) => b.limit !== null)
      ? granularity === "week"
        ? "weekly"
        : "prorated"
      : null,
    // Reported only where it falls inside what is on screen. A cutoff older
    // than every bucket shown says nothing about them, and a sentence that is
    // permanently there is one the eye learns to skip.
    completeFrom:
      completeFrom !== null && recorded.some((b) => b.startsAt < completeFrom)
        ? completeFrom
        : null,
    buckets: recorded.reverse(),
  };
}
