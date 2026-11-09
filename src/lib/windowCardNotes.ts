import type { SnapshotDTO, WindowStateDTO } from "./apiTypes";
import { fmtPct } from "./format";

/**
 * Where the 5-hour reset instant on the dashboard's window card came from.
 *
 * Three provenances for one clock, and each gets its own sentence: the
 * provider's instant matches Claude Code's `/usage` exactly, a pinned one was
 * typed by the operator, and a derived one can sit minutes off.
 */
export type SessionResetSource = "provider" | "pinned" | "derived";

/**
 * What a screen reader is told the hatched band past a window meter's solid
 * fill *is*, read after "up to 71.0%". The sighted bar carries no words for it,
 * so this is the only explanation anyone gets.
 *
 * Three causes widen it, one per kind of window (see `makeWindow`). A typed
 * ceiling's guard prices an unpriced model at a fallback rate; a provider's
 * reading is carried forward by spend it has not yet seen; and the weekly
 * window's guard also stops on a per-model wall, which can be the larger term.
 * `Meter` takes the sentence from its caller because a single guess made at
 * the component was false at three call sites, and these two meters then made
 * the same guess one level up.
 */
export const BAND_HINT = {
  unpriced: "once unpriced models are charged",
  spendSinceReading: "counting spend since Anthropic’s last reading",
  modelWall: "set by the highest per-model weekly reading",
} as const;

export interface WindowCardNotes {
  sessionResetSource: SessionResetSource;
  /** The per-model weekly line under the weekly meter, or null for none. */
  modelWallLine: string | null;
  sessionBandHint: string;
  weeklyBandHint: string;
}

/**
 * The claims the window card makes about the provider's reading, decided from
 * what the snapshot kept rather than from what the provider last said.
 *
 * The card used to read `plan`, the raw copy, which `planUsage` re-serves on
 * age alone for up to an hour. After a rollover the snapshot had already
 * dropped a stale wall and a stale 5-hour instant, and the card still printed
 * the closed week's Opus 95% and called a derived reset "reported by
 * Anthropic". Both look right, which is why this is decided here and tested.
 *
 * `sessionResetOverrideAt` is the setting `buildSnapshot` was given.
 */
export function windowCardNotes(
  snapshot: Pick<SnapshotDTO, "now" | "session" | "weekly" | "plan" | "currentPlan">,
  sessionResetOverrideAt: number | null,
): WindowCardNotes {
  return {
    sessionResetSource: sessionResetSource(snapshot, sessionResetOverrideAt),
    modelWallLine: modelWallLine(snapshot),
    // Only the weekly window has per-model walls; `makeWindow` is handed none
    // for the session.
    sessionBandHint: bandHint(snapshot.session, null),
    weeklyBandHint: bandHint(snapshot.weekly, highestModelWall(snapshot)),
  };
}

function highestModelWall(snapshot: Pick<SnapshotDTO, "currentPlan">): number | null {
  const walls = snapshot.currentPlan?.scopedWeekly ?? [];
  if (walls.length === 0) return null;
  return Math.max(...walls.map((wall) => wall.window.utilization));
}

/**
 * Why `guardFraction` sits above `fraction` on this window.
 *
 * A provider-backed window's guard is `Math.max(<reading carried forward>,
 * <highest model wall>)`, and the unpriced-model fallback rate is not a term of
 * it, so the sentence for a typed ceiling is false there. The two plan causes
 * are told apart exactly rather than by a tolerance: `guardFraction` is one of
 * the two terms returned by `Math.max`, so a wall that is not below it is the
 * term that set it. When the carried-forward reading lands on the same number,
 * the wall sentence is still true, only not the whole of it.
 */
function bandHint(
  window: Pick<WindowStateDTO, "fractionMetric" | "guardFraction">,
  highestWall: number | null,
): string {
  if (window.fractionMetric !== "plan") return BAND_HINT.unpriced;
  if (
    highestWall !== null &&
    window.guardFraction !== null &&
    highestWall >= window.guardFraction
  ) {
    return BAND_HINT.modelWall;
  }
  return BAND_HINT.spendSinceReading;
}

function sessionResetSource(
  snapshot: Pick<SnapshotDTO, "now" | "plan" | "currentPlan">,
  sessionResetOverrideAt: number | null,
): SessionResetSource {
  if ((snapshot.currentPlan?.session?.resetsAt ?? null) !== null) return "provider";
  // `buildSnapshot` lets any provider instant outrank the pinned one, a stale
  // one included, so a pin the snapshot ignored must not be claimed either.
  const providerNamedAnInstant = (snapshot.plan?.session?.resetsAt ?? null) !== null;
  if (
    !providerNamedAnInstant &&
    sessionResetOverrideAt !== null &&
    sessionResetOverrideAt > snapshot.now
  ) {
    return "pinned";
  }
  return "derived";
}

function modelWallLine(
  snapshot: Pick<SnapshotDTO, "weekly" | "currentPlan">,
): string | null {
  const walls = snapshot.currentPlan?.scopedWeekly ?? [];
  if (walls.length === 0) return null;
  const list = walls
    .map((x) => `${x.label} ${fmtPct(x.window.utilization)}`)
    .join(" · ");
  // With no top-level weekly figure the wall stands on its own as the bar (see
  // `makeWindow`), and `planFraction` is what says the provider named one.
  return snapshot.weekly.planFraction !== null
    ? `Per-model weekly: ${list}. The bar above is the all-model window; a guard stops on whichever is highest.`
    : `Per-model weekly: ${list}. Anthropic reported no all-model figure, so the bar above is the highest of these.`;
}
