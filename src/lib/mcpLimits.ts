/**
 * The page sizes the `/api/mcp` tools clamp a numeric argument to.
 *
 * Beside the route that reads them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and `route.test.ts` compares the numbers
 * the schemas publish against the constants the clamps read, so the two must
 * share one home both can import.
 */

/**
 * The most `list_recurring_failures` returns per list.
 *
 * The Dreaming proposal (`git show a74a1bb:"proposals/implemented - Dreaming/"`)
 * measured 78 signatures spanning two or more days over 23 days of this
 * install's corpus, each carrying a sample, and a turn that read
 * all of them has spent part of `chatTurnBudgetUSD` on error text before
 * thinking about any of it.
 */
export const MAX_FAILURES_LISTED = 40;

/**
 * The default `list_recurring_failures` answers with, beside the cap above.
 *
 * One constant for the clamp and the schema: the model reads the schema before
 * it calls, so a number in the one the other does not honour is a bound that
 * refuses what it promised.
 */
export const FAILURES_LISTED_DEFAULT = 15;

/**
 * The fewest it answers with, beside the two above.
 *
 * Zero and negative are not pages: the clamp replaces them with the default,
 * so the schema's floor is the smallest page the clamp would ever serve.
 */
export const FAILURES_LISTED_MIN = 1;

/**
 * How many recent rows `list_runs` (runs) and `get_run` (its log) answer with
 * by default, and the range the clamp holds either to.
 *
 * One set for the two, because they are the same clamp with the same numbers,
 * and the schema's `default`, `minimum` and `maximum` are written off it beside
 * the clamp, so the bound a model is told and the one it is clipped to are one.
 */
export const RECENT_ROWS_DEFAULT = 20;
export const RECENT_ROWS_MIN = 1;
export const RECENT_ROWS_MAX = 100;
