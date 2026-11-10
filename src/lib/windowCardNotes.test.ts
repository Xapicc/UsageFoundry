import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ZERO_TOKENS,
  costOf,
  guardCostOf,
  resolvePrice,
  type TokenCounts,
} from "./pricing";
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

const NO_META = { sessionResetOverrideAt: null, unpricedModels: [] };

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

    const notes = windowCardNotes(snap, NO_META);
    assert.equal(notes.modelWallLine, null);
    assert.equal(notes.sessionResetSource, "derived");

    // A pinned reset in the future is outranked by the stale provider instant
    // in `buildSnapshot`, so the card must not claim the pin either.
    const pinned = buildSnapshot(spend, NO_LIMITS, now, now + HOUR, rolledOver);
    assert.equal(
      windowCardNotes(pinned, { ...NO_META, sessionResetOverrideAt: now + HOUR })
        .sessionResetSource,
      "derived",
    );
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

    const notes = windowCardNotes(snap, NO_META);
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
      windowCardNotes(snap, NO_META).modelWallLine ?? "",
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
      return { snap, notes: windowCardNotes(snap, NO_META) };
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

    describe("on a typed ceiling", () => {
      // `guardCostOf` charges more than `costOf` for more than one reason, and
      // only one of them is an unpriced model, so each case prices its turns
      // the way `scanUsage` does rather than by hand.
      const TYPED = { ...NO_LIMITS, sessionCostLimit: 100, weeklyCostLimit: 1000 };
      const UNPRICED_MODEL = "claude-unreleased";

      const unpricedTurn = (ts: number): UsageEntry => {
        const tokens = { ...ZERO_TOKENS, input: 100_000 };
        return {
          ...entry(ts),
          model: UNPRICED_MODEL,
          tokens,
          costUSD: costOf(tokens, null, "request"),
          costGuardUSD: guardCostOf(tokens, null, "request"),
          unpriced: true,
        };
      };
      // A priced model whose turn wrote a cache with no declared lifetime: the
      // bar takes the 1.25x class, the guard the 2.00x one.
      const unattributedWriteTurn = (ts: number): UsageEntry => {
        const price = resolvePrice("claude-opus-4-1");
        assert.ok(price, "the case needs a model the table prices");
        const tokens: TokenCounts = {
          ...ZERO_TOKENS,
          input: 1000,
          cacheWriteUnattributed: 1_000_000,
        };
        return {
          ...entry(ts),
          model: "claude-opus-4-1",
          tokens,
          costUSD: costOf(tokens, price, "request"),
          costGuardUSD: guardCostOf(tokens, price, "request"),
        };
      };
      const typedSnapshot = (entries: UsageEntry[]) => {
        const snap = buildSnapshot(entries, TYPED, now);
        assert.equal(snap.session.fractionMetric, "cost");
        assert.equal(snap.weekly.fractionMetric, "cost");
        assert.ok((snap.session.guardFraction ?? 0) > (snap.session.fraction ?? 0));
        assert.ok((snap.weekly.guardFraction ?? 0) > (snap.weekly.fraction ?? 0));
        return snap;
      };

      it("names unpriced models when they are the whole of the band", () => {
        const snap = typedSnapshot([unpricedTurn(now - 10 * 60_000)]);
        const notes = windowCardNotes(snap, {
          ...NO_META,
          unpricedModels: [UNPRICED_MODEL],
        });
        assert.equal(notes.sessionBandHint, BAND_HINT.unpriced);
        assert.equal(notes.weeklyBandHint, BAND_HINT.unpriced);

        // And the sentence is a cause only a typed ceiling has.
        for (const plan of [BAND_HINT.spendSinceReading, BAND_HINT.modelWall]) {
          assert.doesNotMatch(plan, /unpriced/);
        }
      });

      it("names cache writes with no declared lifetime when no model is unpriced", () => {
        // The reported case: every model priced, and the band is wholly the
        // unattributed write charged at the dearer class.
        const snap = typedSnapshot([unattributedWriteTurn(now - 10 * 60_000)]);
        assert.equal(snap.session.agg.costUSD, 18.765);
        assert.equal(snap.session.agg.costGuardUSD, 30.015);
        const notes = windowCardNotes(snap, NO_META);
        assert.equal(notes.sessionBandHint, BAND_HINT.cacheWriteUnattributed);
        assert.equal(notes.weeklyBandHint, BAND_HINT.cacheWriteUnattributed);
      });

      it("names no single reason where the window cannot settle which", () => {
        // A write six hours ago, in the week but in a closed 5-hour block, and
        // an unpriced turn ten minutes ago. The session holds only the latter;
        // the week holds both.
        const both = typedSnapshot([
          unattributedWriteTurn(now - 6 * HOUR),
          unpricedTurn(now - 10 * 60_000),
        ]);
        assert.equal(both.session.agg.tokens.cacheWriteUnattributed, 0);
        const notes = windowCardNotes(both, {
          ...NO_META,
          unpricedModels: [UNPRICED_MODEL],
        });
        assert.equal(notes.sessionBandHint, BAND_HINT.unpriced);
        assert.equal(notes.weeklyBandHint, BAND_HINT.guardPricing);

        // The list is the scan's, so a model on it may never have been used in
        // this window: a write beside it is not known to be the whole band.
        const writeOnly = typedSnapshot([unattributedWriteTurn(now - 10 * 60_000)]);
        const elsewhere = windowCardNotes(writeOnly, {
          ...NO_META,
          unpricedModels: [UNPRICED_MODEL],
        });
        assert.equal(elsewhere.sessionBandHint, BAND_HINT.guardPricing);
        assert.equal(elsewhere.weeklyBandHint, BAND_HINT.guardPricing);

        // A band neither explains — the guard's top tier for a prompt of
        // unknown length is one, though transcript turns never reach it.
        const unexplained = typedSnapshot([
          { ...entry(now - 10 * 60_000, 2), costGuardUSD: 4 },
        ]);
        const neither = windowCardNotes(unexplained, NO_META);
        assert.equal(neither.sessionBandHint, BAND_HINT.guardPricing);
        assert.equal(neither.weeklyBandHint, BAND_HINT.guardPricing);
      });
    });
  });
});
