import { db } from "./db";
import {
  INSTALL_WINDOW_MS,
  evaluateInstallBudget,
  evaluateInstallWindowGuard,
  installBudgetIsOff,
  installWindowPolicyIsOff,
  normalizeInstallBudget,
  normalizeInstallWindowPolicy,
  spendHeadroom,
  type BudgetVerdict,
  type InstallBudgetPolicy,
  type InstallProgress,
  type InstallWindowPolicy,
  type SpendHeadroom,
} from "./budget";
import { inFlightCostForOthers } from "./otlp";
import { readCodexCycle } from "./codexRollout";
import { getSettings } from "./settings";

/**
 * What this installation has spent, and whether it may start anything else.
 *
 * Its own module rather than a corner of `orchestrator.ts` because every door
 * reads it and they live in four different files — `orchestrator.ts`
 * (`createRun` and the pre-cycle guard), `workflows.ts` (`startWorkflow`,
 * `startBlockTurn`), `review.ts` (`assistRefusal`, which a review, a
 * resolution, a validation and a chat turn all pass) and `chat.ts` (its
 * re-check during a turn) — and the last three already import the first, so a
 * home in any one of them would be an import cycle waiting to happen. It reads the database and nothing else: the *decision* is
 * `evaluateInstallBudget`, which is pure and unit-tested beside the run and
 * instance guards.
 *
 * **No new cost source.** Every figure here is one this app already records:
 * `runs.spent_usd` and `runs.spent_usd_est`, `workflow_instance_blocks.cost_usd`,
 * `chat_turn_spend.cost_usd` (the same money `chat_sessions.cost_usd` totals,
 * dated per turn so a day's window can be taken out of it), and — for cycles in
 * flight — `telemetrySpendSince`,
 * through the same one door and with the same per-run, per-cycle bound the live
 * run guard and the instance guard already use, capped at what each cycle could
 * have spent (`inFlightCostForOthers`) because every other run is judged by it.
 * None of it reaches
 * `buildSnapshot()`, `runs.spent_usd` or any existing meter; this is its own
 * reading, with the same display-versus-guard split everything else here makes.
 */

/** Where the rolling window starts. */
function windowStart(now: number): number {
  return now - INSTALL_WINDOW_MS;
}

/**
 * The install's spend across the rolling window, measured and guarded.
 *
 * **A run contributes its whole spend if it was still going inside the window.**
 * `runs.spent_usd` is one figure for a whole run and this app records no
 * per-hour breakdown of it, so a run that started 30 hours ago and finished an
 * hour ago is counted in full. That over-counts, which is the safe direction for
 * a limit and the wrong one for a report — which is why this feeds a guard and
 * a card of its own and never a dashboard meter or a period rollup. The settings
 * copy says so.
 *
 * **But over-counting has to stay bounded, and every row here says which instant
 * bounds it.** A row that has nothing but a start is inside the window by
 * definition; one that stopped spending has to name when.
 *
 * - A run: `finished_at`, or `paused_at` while the row is still parked —
 *   `paused`, or `waiting-for-stack`, which writes the same open park. A
 *   parked run deliberately has no `finished_at` — it is not finished, it is
 *   waiting for the 5-hour window and keeps its folder and session — so
 *   bounding on that column alone counted its whole spend for ever. Three runs
 *   parked at $40 each read $120 against a $100 limit on every call, and
 *   nothing could start, resume or continue while they stayed parked: the
 *   refusal says spend will age out of the window, and this was the one shape
 *   where it never would. The status test is load-bearing and not decoration.
 *   `startRun` closes a park off into `paused_ms` and clears `paused_at`, so a
 *   *running* row no longer carries a stale one — but the flip out of `paused`
 *   is into `queued`, and a run held there by `maxConcurrentRuns` keeps the
 *   open park for as long as it waits. A bare `COALESCE(finished_at, paused_at)`
 *   would bound that row on an instant a day old and drop a run that is about to
 *   spend out of the reading. Both instants null is a run that has never
 *   stopped, counted whole.
 * - A block, orchestrator rows only: `finished_at`, or `started_at` while it
 *   has none. The one writer that adds to such a row's `cost_usd` is
 *   `settleBlock`, and it does not write `finished_at` in the same statement:
 *   its cost UPDATE is unlatched on purpose, so a turn billed before a halt is
 *   still counted, and a second UPDATE latched on `status='thinking'` writes
 *   `finished_at`. Both sit in one transaction, so a settle that wins the latch
 *   leaves cost and `finished_at` together; one that loses it lands cost on a
 *   row `haltBlocks` closed seconds earlier. Either way the row carries a recent
 *   `finished_at`, which is all this bound needs, so nothing live is dropped by
 *   it and the case it bounds is the one where a settled block is put back to
 *   `waiting` with its `finished_at` cleared and its accumulated cost kept.
 *   Review and merge rows are not summed here, so their writers are not held
 *   to any of this: `bankReviewSpend` adds a review's cost while the block is
 *   still `thinking` and never writes `finished_at`, and `finishMergeBlock`
 *   has `settleBlock`'s two-UPDATE shape. The `blocks` read below says why those
 *   kinds are left out.
 * - An assist: `finished_at`, or `created_at` while it has none. A review and a
 *   resolution are one press each and sat outside this reading for as long as
 *   that was true of every row in the table — defensible while a person is there
 *   for each one, and wrong the moment something fires by itself. A
 *   **validation** does: one per run asking to close a task, with nobody
 *   present, which on a fleet is one per finished piece of work. Left out, a
 *   limit that says "this install may spend $N a day" would not have counted
 *   the one spender the operator never triggered. All three kinds are counted
 *   rather than validations alone, because what this reading is is *money this
 *   app recorded spending inside the window* and a reviewed run's money is no
 *   less spent for having been asked for.
 * - A chat: the `ts` of each `chat_turn_spend` row. `chat_sessions.cost_usd` is
 *   a running total over the life of a thread and summing it bounded on
 *   `updated_at` charged that whole history to whichever window the latest
 *   message landed in — see the table's own note in `db.ts`.
 */
export function installSpend(now = Date.now()): InstallProgress {
  const since = windowStart(now);

  const runs = db()
    .prepare(
      `SELECT id, status, spent, est, cycleStartedAt, cycleBudgetUSD
         FROM (SELECT id, status, spent_usd AS spent, spent_usd_est AS est,
                      active_started_at AS cycleStartedAt,
                      active_budget_usd AS cycleBudgetUSD,
                      COALESCE(finished_at,
                               CASE WHEN status IN ('paused', 'waiting-for-stack')
                                    THEN paused_at END)
                        AS stoppedAt
                 FROM runs)
        WHERE stoppedAt IS NULL OR stoppedAt >= ?`,
    )
    .all(since) as Array<{
    id: string;
    status: string;
    spent: number;
    est: number;
    cycleStartedAt: number | null;
    cycleBudgetUSD: number | null;
  }>;

  let spentUSD = 0;
  let spentGuardUSD = 0;
  for (const run of runs) {
    spentUSD += run.spent;
    spentGuardUSD += run.spent + run.est;
    // `running` alone, for the reason `instanceSpend` bounds it that way and
    // `fmtCycleInFlight` refuses the column on any other status: nothing clears
    // `active_started_at` when the container dies mid-cycle, so a terminal row
    // can still name a cycle that ended hours ago.
    if (run.status === "running" && run.cycleStartedAt !== null) {
      spentGuardUSD += inFlightCostForOthers(run.id, run.cycleStartedAt, run.cycleBudgetUSD);
    }
  }

  // An orchestrator block's deciding turn: measured money this app spent that no
  // run row records. Only that kind, because a review block and a merge block
  // copy the cost of their `run_reviews` rows onto their own `cost_usd` (for
  // `instanceSpend`, which reads no `run_reviews`), and the `assists` sum below
  // already counts those rows — summing the copy too charged every review and
  // every auto-resolved conflict twice and tripped the limit at half the money.
  const blocks = db()
    .prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM workflow_instance_blocks" +
        " WHERE kind = 'orchestrator'" +
        " AND (COALESCE(finished_at, started_at) IS NULL" +
        " OR COALESCE(finished_at, started_at) >= ?)",
    )
    .get(since) as { spent: number };

  // And the orchestrator chat, which passes through no `evaluateBudget` at all
  // and is bounded only by `chatTurnBudgetUSD` and the clock. Per turn rather
  // than per thread: a thread is open for weeks and the window is a day.
  //
  // Split by `estimated`, because the two are different kinds of number and the
  // reading has to keep them apart exactly as it does for a run. A settled turn
  // carries the CLI's own `total_cost_usd` and is money this app measured; a
  // row a turn left behind when it was cut off — a cancel, a timeout, a restart
  // — carries this app's own price for the tokens the CLI reported, which is a
  // guard figure. Folding the second into `spentUSD` would put a derived number
  // into the shown one, and dropping it would leave the limit believing money
  // it watched being spent was never spent at all.
  const chats = db()
    .prepare(
      "SELECT COALESCE(SUM(CASE WHEN estimated = 0 THEN cost_usd END), 0) AS measured," +
        " COALESCE(SUM(CASE WHEN estimated = 1 THEN cost_usd END), 0) AS est" +
        " FROM chat_turn_spend WHERE ts >= ?",
    )
    .get(since) as { measured: number; est: number };

  // The turn happening *right now*, which no row records until it settles.
  // This is B4's actual subject: the limit used to be read once, at
  // admission, so a turn admitted at 99% could run for ten minutes past it and
  // a turn admitted before three runs finished ran against a figure that had
  // moved. `chat.ts` writes this every half-second while a turn produces
  // output; it is a guard figure and is bounded on `status` rather than on a
  // clock, because a `thinking` row with an estimate on it is by definition a
  // turn that has not settled.
  const live = db()
    .prepare(
      "SELECT COALESCE(SUM(turn_cost_est), 0) AS est FROM chat_sessions" +
        " WHERE status = 'thinking'",
    )
    .get() as { est: number };

  // Every `claude` this app ran about a run outside its work cycles. The cost
  // is the CLI's own `total_cost_usd`, so it is a **measured** figure and goes
  // into both readings — `run_reviews` has no estimated half, unlike a run and
  // unlike a chat turn: a child that was killed before it reported leaves the
  // row `failed` with whatever it had said, and this app prices nothing for it.
  const assists = db()
    .prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM run_reviews" +
        " WHERE COALESCE(finished_at, created_at) >= ?",
    )
    .get(since) as { spent: number };

  const other = blocks.spent + chats.measured + assists.spent;
  return {
    spentUSD: spentUSD + other,
    spentGuardUSD: spentGuardUSD + other + chats.est + live.est,
  };
}

/** The limit as configured, `null` meaning off. */
export function installBudget(): InstallBudgetPolicy {
  return normalizeInstallBudget({
    maxInstallCostUSD: getSettings().installDailyCostLimitUSD,
  });
}

/**
 * The verdict every door reads: may this install start something that spends?
 *
 * Returns `null` when the limit is off, so a caller's ordinary path is one
 * settings read and out — and so the doors can say "nothing to check" rather
 * than pretending to have checked.
 */
export function installBudgetVerdict(
  now = Date.now(),
): (BudgetVerdict & { allowed: false }) | null {
  return installBudgetReading(now).verdict;
}

/**
 * The verdict and, when it admits, what the limit has left, off **one**
 * reading of `installSpend`.
 *
 * One reading is what makes the pair consistent: a headroom taken from a second
 * `installSpend` could be zero or negative beside a verdict that had just said
 * yes. `headroom` is therefore `null` both when the limit is off and when the
 * verdict refuses, and in the second case nothing is spawned, so nothing needs
 * a number. A work cycle is handed it as `--max-budget-usd` wherever it is
 * smaller than what the run's own `maxRunCostUSD` has left (`cycleBudgetUSD`).
 */
export function installBudgetReading(now = Date.now()): {
  verdict: (BudgetVerdict & { allowed: false }) | null;
  headroom: SpendHeadroom | null;
} {
  const policy = installBudget();
  if (installBudgetIsOff(policy)) return { verdict: null, headroom: null };
  const progress = installSpend(now);
  const verdict = evaluateInstallBudget(policy, progress);
  if (!verdict.allowed) return { verdict, headroom: null };
  return {
    verdict: null,
    headroom: spendHeadroom("install", policy.maxInstallCostUSD, progress.spentGuardUSD),
  };
}

/** The same, as the sentence a door with an error channel shows. */
export function installBudgetRefusal(now = Date.now()): string | null {
  return installBudgetVerdict(now)?.reason ?? null;
}

/* ------------------------------------------------------------------ */
/* The install's ceiling on Claude's own windows                       */
/* ------------------------------------------------------------------ */

/**
 * The two window limits as configured, `null` on each meaning that one off.
 *
 * Claude's windows and no others, which is what makes this a different policy
 * from a run's fraction guards rather than a wider one: the snapshot it is read
 * against is the one `currentSnapshot` builds from this machine's transcripts,
 * so a local or Codex run — which spends none of it — would be refused by a
 * limit that says nothing about it. Every door that acts on these settings has
 * to hold that line itself, by provider; nothing in here can.
 */
export function installWindowPolicy(): InstallWindowPolicy {
  const settings = getSettings();
  return normalizeInstallWindowPolicy({
    maxSessionFraction: settings.installSessionFractionLimit,
    maxWeeklyFraction: settings.installWeeklyFractionLimit,
  });
}

/**
 * Whether Claude spending may go on, judged on the subscription's own windows.
 *
 * `null` when the limit is off or both windows are under it, and the sentence
 * otherwise. Asynchronous because the figure it compares is not in a table: it
 * is `guardFraction` off the usage snapshot, which prefers Anthropic's own
 * utilisation over a typed ceiling and so costs a transcript scan and, at most
 * once every five minutes, one HTTP request.
 *
 * **The import of `orchestrator` is dynamic, and that is the whole reason this
 * is not a third line at the bottom of `installSpend`.** `orchestrator.ts`
 * imports this module for `installBudgetReading` and `installBudgetRefusal` —
 * see the header — so a static import running the other way is a cycle, and the
 * one thing either module does at load is register module state. `releaseDependents`
 * is the precedent for the shape.
 */
export async function installWindowRefusal(): Promise<string | null> {
  const policy = installWindowPolicy();
  if (installWindowPolicyIsOff(policy)) return null;
  const { currentSnapshot } = await import("./orchestrator");
  const snapshot = await currentSnapshot();
  const verdict = evaluateInstallWindowGuard(
    policy,
    snapshot.session,
    snapshot.weekly,
  );
  return verdict.allowed ? null : verdict.reason;
}

/** What the dashboard draws: the reading, the limit and what it covers. */
export interface InstallSpendReport extends InstallProgress {
  /** null when no limit is configured — the meter is indeterminate, not 0%. */
  limitUSD: number | null;
  windowHours: number;
  /** Codex runs inside the window, and their tokens. See `installCodexTokens`. */
  codexRuns: number;
  codexTokens: number;
}

/**
 * The Codex runs `installSpend` counts, in tokens — beside the report and never
 * in it.
 *
 * The same runs on the same rule, alive inside the window or stopped in it,
 * because a line beside the dollar figure must cover the span that figure
 * does. Tokens only: Codex reports no cost, so its runs add $0 to `spentUSD`
 * and nothing here turns tokens into money. **Display only** — the install
 * limit is a dollar limit, and nothing reads this into a guard. A cycle in
 * flight adds what its session file has recorded so far.
 */
export function installCodexTokens(now = Date.now()): { runs: number; tokens: number } {
  const since = windowStart(now);
  const rows = db()
    .prepare(
      `SELECT id, status, tokens
         FROM (SELECT id, status, provider,
                      spent_tokens + spent_tokens_est AS tokens,
                      COALESCE(finished_at,
                               CASE WHEN status IN ('paused', 'waiting-for-stack')
                                    THEN paused_at END)
                        AS stoppedAt
                 FROM runs)
        WHERE provider = 'codex' AND (stoppedAt IS NULL OR stoppedAt >= ?)`,
    )
    .all(since) as Array<{ id: string; status: string; tokens: number }>;
  let tokens = 0;
  for (const row of rows) {
    tokens += row.tokens;
    if (row.status === "running") tokens += readCodexCycle(row.id)?.tokens ?? 0;
  }
  return { runs: rows.length, tokens };
}

export function installSpendReport(now = Date.now()): InstallSpendReport {
  const codex = installCodexTokens(now);
  return {
    ...installSpend(now),
    codexRuns: codex.runs,
    codexTokens: codex.tokens,
    limitUSD: installBudget().maxInstallCostUSD,
    windowHours: INSTALL_WINDOW_MS / 3_600_000,
  };
}
