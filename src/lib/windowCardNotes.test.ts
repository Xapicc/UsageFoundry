import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ZERO_TOKENS } from "./pricing";
import type { UsageEntry } from "./transcripts";
import { buildSnapshot, type PlanUsage } from "./windows";
import { BAND_HINT, windowCardNotes } from "./windowCardNotes";

/**
 * The sentences under the dashboard's meters, read off the snapshot the meters
 * were built from rather than off the provider's raw reading.
 *
 * Every wrong answer here is a true-looking sentence: a closed week's Opus wall,
 * a derived reset credited to Anthropic, an Opus-only bar called the all-model
 * window. Each case builds a real snapshot, because what is pinned is that the
 * card and `buildSnapshot` agree on which readings are still in force.
 */

const HOUR = 3_600_000;
const now = Date.UTC(2026, 8, 20, 12, 0);

const entry = (ts: number, costUSD = 1): UsageEntry => ({
  key: `k${ts}`,
  requestId: `req${ts}`,
  ts,
  model: "claude-opus-5",
  tokens: { ...ZERO_TOKENS, input: 100 },
  costUSD,
  costGuardUSD: costUSD,
  project: "p",
  sessionId: "s",
  isSidechain: false,
  unpriced: false,
});

const NO_LIMITS = {
  sessionCostLimit: null,
  weeklyCostLimit: null,
  sessionTokenLimit: null,
  weeklyTokenLimit: null,
  weeklyAnchor: null,
};

const spend = [entry(now - 20 * 60_000, 2)];

describe("window card notes", () => {
  it("says nothing the snapshot dropped after a rollover", () => {
    // Fetched at 11:52 naming 11:57 for both windows, re-served at 12:00 on age
    // alone. The meters have already dropped all three readings.
    const rolledOver: PlanUsage = {
      session: { utilization: 0.88, resetsAt: now - 3 * 60_000 },
      weekly: { utilization: 0.4, resetsAt: now - 3 * 60_000 },
      scopedWeekly: [
        { label: "Opus", window: { utilization: 0.95, resetsAt: now - 3 * 60_000 } },
      ],
      fetchedAt: now - 8 * 60_000,
    };
    const snap = buildSnapshot(spend, NO_LIMITS, now, null, rolledOver);
    assert.equal(snap.weekly.fraction, null);

    const notes = windowCardNotes(snap, null);
    assert.equal(notes.modelWallLine, null);
    assert.equal(notes.sessionResetSource, "derived");

    // A pinned reset in the future is outranked by the stale provider instant
    // in `buildSnapshot`, so the card must not claim the pin either.
    const pinned = buildSnapshot(spend, NO_LIMITS, now, now + HOUR, rolledOver);
    assert.equal(windowCardNotes(pinned, now + HOUR).sessionResetSource, "derived");
  });

  it("makes no all-model claim when the provider named only a model wall", () => {
    // `five_hour` and `limits[]`, no `seven_day`: the Opus wall is the bar.
    const wallOnly: PlanUsage = {
      session: { utilization: 0.3, resetsAt: now + 2 * HOUR },
      weekly: null,
      scopedWeekly: [
        { label: "Opus", window: { utilization: 0.95, resetsAt: now + 48 * HOUR } },
      ],
      fetchedAt: now,
    };
    const snap = buildSnapshot(spend, NO_LIMITS, now, null, wallOnly);
    assert.equal(snap.weekly.fraction, 0.95);
    assert.equal(snap.weekly.planFraction, null);

    const notes = windowCardNotes(snap, null);
    assert.match(notes.modelWallLine ?? "", /Opus 95\.0%/);
    assert.doesNotMatch(notes.modelWallLine ?? "", /all-model window/);
    assert.equal(notes.sessionResetSource, "provider");
  });

  it("calls the bar the all-model window when the provider named one", () => {
    const both: PlanUsage = {
      session: null,
      weekly: { utilization: 0.25, resetsAt: now + 48 * HOUR },
      scopedWeekly: [
        { label: "Opus", window: { utilization: 0.95, resetsAt: now + 48 * HOUR } },
      ],
      fetchedAt: now,
    };
    const snap = buildSnapshot(spend, NO_LIMITS, now, null, both);
    assert.match(
      windowCardNotes(snap, null).modelWallLine ?? "",
      /The bar above is the all-model window/,
    );
  });

  describe("the sentence for the hatched band", () => {
    // $2 an hour before the provider looked and $1 ten minutes after it: the
    // reading is carried forward by half again, so a provider-backed window
    // draws a band with no wall and no unpriced model anywhere.
    const fetchedAt = now - 20 * 60_000;
    const afterReading = [entry(now - 60 * 60_000, 2), entry(now - 10 * 60_000, 1)];
    const reading = (wall: number | null): PlanUsage => ({
      session: { utilization: 0.3, resetsAt: now + 2 * HOUR },
      weekly: { utilization: 0.25, resetsAt: now + 48 * HOUR },
      scopedWeekly:
        wall === null
          ? []
          : [{ label: "Opus", window: { utilization: wall, resetsAt: now + 48 * HOUR } }],
      fetchedAt,
    });
    const notesFor = (wall: number | null) => {
      const snap = buildSnapshot(afterReading, NO_LIMITS, now, null, reading(wall));
      // A band that is not drawn would let every case below pass by announcing
      // nothing, so each one first checks there is something to explain.
      assert.ok((snap.session.guardFraction ?? 0) > (snap.session.fraction ?? 0));
      assert.ok((snap.weekly.guardFraction ?? 0) > (snap.weekly.fraction ?? 0));
      return { snap, notes: windowCardNotes(snap, null) };
    };

    it("names spend since the reading on a provider-backed window with no wall", () => {
      const { snap, notes } = notesFor(null);
      assert.equal(snap.session.fractionMetric, "plan");
      assert.equal(notes.sessionBandHint, BAND_HINT.spendSinceReading);
      assert.equal(notes.weeklyBandHint, BAND_HINT.spendSinceReading);
    });

    it("names the model wall when it is the larger term, and not otherwise", () => {
      // Carried forward the week reads 0.25 x 3/2 = 0.375: an Opus wall above
      // that is what the guard acts on, and one below it is not.
      const above = notesFor(0.71);
      assert.equal(above.snap.weekly.guardFraction, 0.71);
      assert.equal(above.notes.weeklyBandHint, BAND_HINT.modelWall);
      // The wall belongs to the weekly window; the session's band is still the
      // carried-forward reading.
      assert.equal(above.notes.sessionBandHint, BAND_HINT.spendSinceReading);

      const below = notesFor(0.3);
      assert.equal(below.notes.weeklyBandHint, BAND_HINT.spendSinceReading);
    });

    it("keeps the unpriced-model sentence for a typed ceiling, and only there", () => {
      // No provider reading at all: the band is a model this app could not
      // price, charged the fallback rate by the guard but $0 on the bar.
      const unpriced = { ...entry(now - 10 * 60_000, 0), costGuardUSD: 4, unpriced: true };
      const typed = buildSnapshot(
        [unpriced],
        { ...NO_LIMITS, sessionCostLimit: 10, weeklyCostLimit: 100 },
        now,
      );
      assert.equal(typed.session.fractionMetric, "cost");
      assert.ok((typed.session.guardFraction ?? 0) > (typed.session.fraction ?? 0));
      const notes = windowCardNotes(typed, null);
      assert.equal(notes.sessionBandHint, BAND_HINT.unpriced);
      assert.equal(notes.weeklyBandHint, BAND_HINT.unpriced);

      // And the sentence is a cause only a typed ceiling has.
      for (const plan of [BAND_HINT.spendSinceReading, BAND_HINT.modelWall]) {
        assert.doesNotMatch(plan, /unpriced/);
      }
    });
  });
});
