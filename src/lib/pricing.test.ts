import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CACHE_READ_MULTIPLIER,
  UNKNOWN_MODEL_PRICE,
  ZERO_TOKENS,
  addTokens,
  addTokensInto,
  cacheReadMultiplierOf,
  costOf,
  costSplitOf,
  guardCostOf,
  promptTokensOf,
  resolvePrice,
  type TokenCounts,
} from "./pricing";

/**
 * The cache read rate, which stopped being a constant when the 5.1 pair
 * shipped at 0.025× against everything else's 0.10×.
 *
 * Every failure below is silent in the way this suite exists for: the model
 * resolves, the price resolves, the two visible columns — $10 input, $50 output
 * — are identical between Claude Fable 5 and Claude Fable 5.1, and the only
 * symptom of getting it wrong is a dollar figure that is 4× too large on the
 * one line item a Claude Code workload is almost entirely made of. Nothing
 * throws, nothing fails to typecheck, and a budget guard refuses a run against
 * a ceiling it never reached.
 *
 * Rates are read from the published pricing table rather than derived: Fable 5.1
 * and Mythos 5.1 charge $0.25/MTok for a cache hit (0.025× a $10 input), Claude
 * Opus 5.5 charges $0.20/MTok (0.05× a $4 one), and every other model 0.10× its
 * own input.
 */

describe("the token sum is defined once", () => {
  it("adds every field in place, and no field falls out of the total", () => {
    // Hand values on all six, because a field left off is a silent
    // undercount: nothing throws, and the window it feeds just reads lower.
    const target: TokenCounts = {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite5m: 4,
      cacheWrite1h: 5,
      cacheWriteUnattributed: 6,
    };
    const source: TokenCounts = {
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite5m: 40,
      cacheWrite1h: 50,
      cacheWriteUnattributed: 60,
    };
    addTokensInto(target, source);
    assert.deepEqual(target, {
      input: 11,
      output: 22,
      cacheRead: 33,
      cacheWrite5m: 44,
      cacheWrite1h: 55,
      cacheWriteUnattributed: 66,
    });
  });

  it("agrees with addTokens on a copy, so the two can never drift apart", () => {
    const a: TokenCounts = { ...ZERO_TOKENS, input: 7, cacheRead: 1_000, cacheWriteUnattributed: 123 };
    const b: TokenCounts = { ...ZERO_TOKENS, output: 3, cacheWrite5m: 44, cacheWrite1h: 55, cacheRead: 66 };
    const fresh = { ...a };
    addTokensInto(fresh, b);
    assert.deepEqual(fresh, addTokens(a, b));
  });
});

describe("the cache read rate is a property of the model", () => {
  const MTOK = { ...ZERO_TOKENS, cacheRead: 1_000_000 };

  it("resolves claude-fable-5-1 to its own entry, not the claude-fable-5 prefix", () => {
    // The trap this exists for. `claude-fable-5` is a string prefix of
    // `claude-fable-5-1`, and only `resolvePrice` refusing a key followed by a
    // minor version — plus `PREFIXES` trying the longer key first — keeps the 5.1
    // entry from falling through to the 5 entry, whose input and output are the
    // same $10/$50. Both figures a person can see on the page would still be
    // right.
    const fable51 = resolvePrice("claude-fable-5-1");
    assert.ok(fable51);
    assert.equal(cacheReadMultiplierOf(fable51), 0.025);

    const fable5 = resolvePrice("claude-fable-5");
    assert.ok(fable5);
    assert.equal(cacheReadMultiplierOf(fable5), CACHE_READ_MULTIPLIER);

    // Same $10/$50 on both, which is exactly why the multiplier needs pinning.
    assert.deepEqual(
      { input: fable51.input, output: fable51.output },
      { input: fable5.input, output: fable5.output },
    );
  });

  it("charges a million cache-read tokens $0.25 on 5.1 and $1.00 on 5", () => {
    assert.equal(costOf(MTOK, resolvePrice("claude-fable-5-1")), 0.25);
    assert.equal(costOf(MTOK, resolvePrice("claude-mythos-5-1")), 0.25);
    assert.equal(costOf(MTOK, resolvePrice("claude-fable-5")), 1);
    assert.equal(costOf(MTOK, resolvePrice("claude-mythos-5")), 1);
  });

  it("keeps the discount through a dated snapshot and a provider prefix", () => {
    // `canonicalModelId` strips decoration and the prefix match then has to land
    // on the longer key again. A Bedrock-served 5.1 priced at the 5 rate is the
    // same 4× error arriving through a different door.
    for (const id of [
      "claude-fable-5-1-20260901",
      "us.anthropic.claude-fable-5-1",
      "claude-fable-5-1@20260901",
    ]) {
      const price = resolvePrice(id);
      assert.ok(price, `${id} did not resolve`);
      assert.equal(cacheReadMultiplierOf(price), 0.025, id);
    }
  });

  it("prices a [1m] id at its base model's rate, discount included", () => {
    // `[1m]` is a Claude Code construct — the CLI's name for the 1M-context
    // deployment of a model — and Anthropic charges no long-context premium for
    // that window, so the base rate *is* the right answer here. The suffix falls
    // after the table's key, `canonicalModelId` leaves it alone, and
    // `resolvePrice` reads a bracketed suffix as decoration, so the match lands
    // on the base.
    //
    // Pinned because both ways of getting it wrong are silent. Strip the suffix
    // in `canonicalModelId` and every figure below stays right while a
    // normalisation of a CLI-shaped id sits one refactor from the path to
    // `--model`, where the brackets have to survive. Add a `[1m]` key to
    // `PRICES` *after* its base and longest-prefix-first would never reach it.
    for (const [variant, base] of [
      ["claude-opus-5[1m]", "claude-opus-5"],
      ["claude-fable-5[1m]", "claude-fable-5"],
      ["claude-sonnet-4-5-20250929[1m]", "claude-sonnet-4-5"],
    ]) {
      const price = resolvePrice(variant);
      assert.ok(price, `${variant} did not resolve`);
      assert.deepEqual(price, resolvePrice(base), variant);
    }

    // The 5.1 pair through the same door: `claude-fable-5[1m]` must not reach
    // the longer `claude-fable-5-1` key, which shares its $10/$50 and would be
    // 4× wrong on the cache read nobody sees.
    const fable5 = resolvePrice("claude-fable-5[1m]");
    assert.ok(fable5);
    assert.equal(cacheReadMultiplierOf(fable5), CACHE_READ_MULTIPLIER);
  });

  it("resolves claude-opus-5-5 to its own entry, not the claude-opus-5 prefix", () => {
    // The 5.1 pair's trap one tier down, and sharper: Claude Opus 5.5 is $4/$20
    // against Claude Opus 5's $5/$25 *and* halves the cache read to 0.05×. A
    // fall-through to the shorter key is 25% wrong on the two columns a person
    // can check — which is at least visible — and 2× wrong on the one they
    // cannot, in the direction that refuses a run against a ceiling it never
    // reached.
    const opus55 = resolvePrice("claude-opus-5-5");
    assert.ok(opus55);
    assert.deepEqual(opus55, { input: 4, output: 20, cacheReadMultiplier: 0.05 });

    // And the collision does not run the other way: `claude-opus-5` is not a
    // prefix of `claude-opus-5-5`, so the older model keeps the default.
    const opus5 = resolvePrice("claude-opus-5");
    assert.ok(opus5);
    assert.deepEqual(opus5, { input: 5, output: 25 });
    assert.equal(cacheReadMultiplierOf(opus5), CACHE_READ_MULTIPLIER);
  });

  it("charges a cache-heavy Opus 5.5 cycle half what the default would", () => {
    // Against a shape this workload actually produces rather than one token:
    // 5M cache reads carrying the context, a quarter-million 1h writes laying it
    // down, and the input and output that a cycle's real work amounts to. That
    // proportion is this file's own measurement — ~92% of the tokens are reads —
    // which is why the term nobody can check is the term that decides the bill.
    const CYCLE = {
      ...ZERO_TOKENS,
      input: 40_000,
      output: 30_000,
      cacheRead: 5_000_000,
      cacheWrite1h: 250_000,
    };
    const opus55 = resolvePrice("claude-opus-5-5");
    assert.ok(opus55);

    // $0.20/MTok × 5M. An entry that inherited `CACHE_READ_MULTIPLIER` prices
    // the same reads at exactly $2.00, which is the 2× this case exists for and
    // is asserted here rather than reasoned about.
    assert.equal(costSplitOf(CYCLE, opus55).cacheRead, 1);
    assert.equal(
      costSplitOf(CYCLE, { ...opus55, cacheReadMultiplier: CACHE_READ_MULTIPLIER })
        .cacheRead,
      2,
    );
  });

  it("keeps Opus 5.5's rate through [1m], a snapshot and a provider prefix", () => {
    // Every door onto the same entry. `[1m]` falls after the key and so prefix-
    // matches the base; the other two are `canonicalModelId`'s to strip, and a
    // Bedrock- or Vertex-served Opus 5.5 priced at the Opus 5 rate is the same
    // error arriving by post.
    for (const id of [
      "claude-opus-5-5[1m]",
      "claude-opus-5-5-20260922",
      "us.anthropic.claude-opus-5-5",
      "claude-opus-5-5@20260922",
    ]) {
      const price = resolvePrice(id);
      assert.ok(price, `${id} did not resolve`);
      assert.deepEqual(price, resolvePrice("claude-opus-5-5"), id);
      assert.equal(cacheReadMultiplierOf(price), 0.05, id);
    }
  });

  it("charges fast mode on Opus 5.5 at $8/$40, cache reads included", () => {
    // `FAST_MODE_PRICES` replaces the base entry rather than overlaying it, so
    // the 0.05x has to be repeated there and its absence would be silent — every
    // published figure right and the invisible one 4x its base where the two
    // visible ones are 2x. Anthropic's page settles which it should be: caching
    // multipliers stack on top of fast mode, and the multiplier is the model's
    // own. So $0.40/MTok, and a million reads cost exactly that.
    const fast = resolvePrice("claude-opus-5-5", { speed: "fast" });
    assert.ok(fast);
    assert.deepEqual({ input: fast.input, output: fast.output }, { input: 8, output: 40 });
    assert.equal(cacheReadMultiplierOf(fast), 0.05);
    assert.equal(costOf({ ...ZERO_TOKENS, cacheRead: 1_000_000 }, fast), 0.4);

    // Every fast column is exactly twice its base column, the cache read now
    // among them — which is the invariant the missing multiplier would break.
    const base = resolvePrice("claude-opus-5-5");
    assert.ok(base);
    assert.equal(fast.input, base.input * 2);
    assert.equal(fast.output, base.output * 2);

    // The older entries are untouched by the addition, and inherit the default
    // because their *base* rows do too — which already gives them the doubling.
    const opus5Fast = resolvePrice("claude-opus-5", { speed: "fast" });
    assert.ok(opus5Fast);
    assert.deepEqual(opus5Fast, { input: 10, output: 50 });
    assert.equal(cacheReadMultiplierOf(opus5Fast), CACHE_READ_MULTIPLIER);
    assert.equal(resolvePrice("claude-opus-4-8", { speed: "fast" })?.output, 50);
  });

  it("resolves claude-sonnet-5-5 to its own row, at the default cache read rate before the cut", () => {
    // The page's figures as launched, read rather than carried over from either
    // neighbour: Sonnet 5's $2/$10, and a cache hit at $0.20/MTok — the same
    // dollar figure as Opus 5.5's, which is the trap. Copy the sibling point
    // release's 0.05× and a million reads cost $0.10; it is 0.10× of a $2 input,
    // so they cost $0.20, asserted in dollars so that either mistake shows. That
    // was the whole story until the 2026-10-07 cut, and a turn dated before it
    // still prices this way (the block below pins where it turns over).
    const before = Date.UTC(2026, 9, 7, 12);
    const sonnet55 = resolvePrice("claude-sonnet-5-5", { at: before });
    assert.ok(sonnet55);
    assert.deepEqual(sonnet55, { input: 2, output: 10 });
    assert.equal(cacheReadMultiplierOf(sonnet55), CACHE_READ_MULTIPLIER);
    assert.equal(costOf(MTOK, sonnet55), 0.2);

    // Fast mode is offered on Opus 5.5, Opus 5 and Opus 4.8 only, so there is
    // no fast row to replace the base one, and a fast request prices at it.
    assert.deepEqual(
      resolvePrice("claude-sonnet-5-5", { at: before, speed: "fast" }),
      sonnet55,
    );
  });

  it("keeps Sonnet 5.5's row through [1m], a snapshot and a provider prefix", () => {
    // The pinned 2.1.310 names `claude-sonnet-5-5[1m]`, and a transcript may
    // carry it, and it is the 1M window the model already has at the standard
    // rate, so it prices at the base row like every other `[1m]`.
    for (const id of [
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5-5-20260928",
      "us.anthropic.claude-sonnet-5-5",
      "claude-sonnet-5-5@20260928",
    ]) {
      assert.deepEqual(
        resolvePrice(id),
        { input: 2, output: 10, cacheReadMultiplier: 0.05 },
        id,
      );
    }
  });

  it("does not let the unknown-model rate inherit the discount", () => {
    // `UNKNOWN_MODEL_PRICE` shares the 5.1 pair's $10/$50 and must not share
    // its cache read rate: the whole point of that entry is to be the dearest
    // plausible shape, so a model nothing can price cannot slip under a cost
    // ceiling. 0.10× on a $10 input is dearer than 0.025× on one.
    assert.equal(cacheReadMultiplierOf(UNKNOWN_MODEL_PRICE), CACHE_READ_MULTIPLIER);
    assert.equal(costOf(MTOK, UNKNOWN_MODEL_PRICE), 1);
  });
});

/**
 * Claude Sonnet 5.5's cache read, which Anthropic cut after launch.
 *
 * Release notes, October 7, 2026: "We've lowered the price of prompt cache reads
 * on Claude Sonnet 5.5 from $0.20 USD to $0.10 USD per million tokens: 0.05x the
 * base input price instead of 0.1x. Cache writes and all other prices are
 * unchanged." Turns before the cut were billed at 0.10×, so the rate is dated
 * rather than corrected: a flat 0.05× would halve the read term of every Sonnet
 * 5.5 turn from launch (2026-09-28) up to it, on the line nobody can check, and
 * a flat 0.10× overstates every turn after. The cutover is the UTC midnight
 * after the note's date because the note names no time of day, and an unknown
 * rate takes the dearer shape.
 *
 * The instants are fixed rather than relative for the reason the Sonnet 5 block
 * below gives: a `Date.now()` here would be a test that changes its own answer.
 */
describe("claude-sonnet-5-5's cache read turns over at 2026-10-08T00:00:00Z", () => {
  const READS = { ...ZERO_TOKENS, cacheRead: 1_000_000 };
  const CUT = Date.UTC(2026, 9, 8);
  const PRE_CUT = [
    ["launch", Date.UTC(2026, 8, 28)],
    ["the day of the release note, near its end", Date.UTC(2026, 9, 7, 23, 59, 59, 999)],
    ["one millisecond before the cut", CUT - 1],
  ] as [string, number][];
  const POST_CUT = [
    ["the cutover itself", CUT],
    ["one millisecond after it", CUT + 1],
    ["well past it", Date.UTC(2027, 0, 15, 12)],
  ] as [string, number][];

  it("charges a million cache reads $0.20 before the cut and $0.10 at or after it", () => {
    for (const [what, at] of PRE_CUT) {
      const price = resolvePrice("claude-sonnet-5-5", { at });
      assert.ok(price, what);
      assert.equal(costOf(READS, price), 0.2, what);
      assert.equal(guardCostOf(READS, price), 0.2, what);
    }
    for (const [what, at] of POST_CUT) {
      const price = resolvePrice("claude-sonnet-5-5", { at });
      assert.ok(price, what);
      assert.equal(costOf(READS, price), 0.1, what);
      assert.equal(guardCostOf(READS, price), 0.1, what);
    }
  });

  it("gives the turn exactly at the cutover the new rate, and the millisecond before the old", () => {
    // The boundary is `<`, not `<=`: a turn stamped 00:00:00.000Z on the 8th is
    // after the cut. An off-by-one here is a single millisecond wide and would
    // never show in any fixture that picks a comfortable instant.
    const atCut = resolvePrice("claude-sonnet-5-5", { at: CUT });
    const beforeCut = resolvePrice("claude-sonnet-5-5", { at: CUT - 1 });
    assert.ok(atCut && beforeCut);
    assert.equal(cacheReadMultiplierOf(atCut), 0.05);
    assert.equal(cacheReadMultiplierOf(beforeCut), CACHE_READ_MULTIPLIER);
  });

  it("gives a caller that names no instant the new rate", () => {
    // `chatStream.ts` prices a turn happening now with no `at`. Reading a missing
    // instant as "the beginning of time" would hand it the launch-day rate, and
    // the guard would over-charge every live chat turn by 2× on its reads.
    const now = resolvePrice("claude-sonnet-5-5");
    assert.ok(now);
    assert.equal(cacheReadMultiplierOf(now), 0.05);
    assert.equal(costOf(READS, now), 0.1);
    assert.deepEqual(resolvePrice("claude-sonnet-5-5", {}), now);
    assert.deepEqual(resolvePrice("claude-sonnet-5-5", { at: undefined }), now);
    // Fast mode has no Sonnet 5.5 row, so a fast request falls to the same price.
    assert.deepEqual(resolvePrice("claude-sonnet-5-5", { speed: "fast" }), now);
    assert.deepEqual(resolvePrice("claude-sonnet-5-5", { at: CUT + 1, speed: "fast" }), now);
  });

  it("follows the same dates through [1m], a snapshot and both provider spellings", () => {
    // Every door onto the one entry. The dated branch is keyed on the table key
    // `resolvePrice` matched, not on the spelling the caller used, so a Bedrock-
    // or Vertex-served Sonnet 5.5 on the 5th of October must not get today's rate.
    for (const id of [
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5-5-20260928",
      "us.anthropic.claude-sonnet-5-5",
      "claude-sonnet-5-5@20260928",
    ]) {
      for (const [what, at] of PRE_CUT) {
        const price = resolvePrice(id, { at });
        assert.ok(price, `${id} ${what}`);
        assert.equal(costOf(READS, price), 0.2, `${id} ${what}`);
      }
      for (const [what, at] of POST_CUT) {
        const price = resolvePrice(id, { at });
        assert.ok(price, `${id} ${what}`);
        assert.equal(costOf(READS, price), 0.1, `${id} ${what}`);
      }
      assert.equal(costOf(READS, resolvePrice(id)), 0.1, `${id} with no instant`);
    }
  });

  it("changes nothing but the cache read: input, output and both cache writes cost the same either side", () => {
    // "Cache writes and all other prices are unchanged." The dated branch returns
    // a whole second price, so a typo in it would show as a wrong input or write
    // rate on exactly the turns before the cut, which no other case prices.
    const before = resolvePrice("claude-sonnet-5-5", { at: CUT - 1 });
    const after = resolvePrice("claude-sonnet-5-5", { at: CUT });
    assert.ok(before && after);
    assert.notDeepEqual(before, after);

    const MTOK = 1_000_000;
    for (const [what, tokens, usd] of [
      ["input", { ...ZERO_TOKENS, input: MTOK }, 2],
      ["output", { ...ZERO_TOKENS, output: MTOK }, 10],
      ["5m cache write", { ...ZERO_TOKENS, cacheWrite5m: MTOK }, 2.5],
      ["1h cache write", { ...ZERO_TOKENS, cacheWrite1h: MTOK }, 4],
      ["unattributed cache write", { ...ZERO_TOKENS, cacheWriteUnattributed: MTOK }, 2.5],
    ] as [string, typeof ZERO_TOKENS, number][]) {
      assert.equal(costOf(tokens, before), usd, `${what} before`);
      assert.equal(costOf(tokens, after), usd, `${what} after`);
    }
    // The guard prices the unattributed write at the 1h class, and that is the
    // same on both sides too.
    const unattributed = { ...ZERO_TOKENS, cacheWriteUnattributed: MTOK };
    assert.equal(guardCostOf(unattributed, before), 4);
    assert.equal(guardCostOf(unattributed, after), 4);
  });
});

/**
 * Claude Sonnet 5's $2/$10, which is the list price and not a promotion.
 *
 * It shipped as introductory pricing with a rise to $3/$15 scheduled for
 * 2026-09-01, this table carried that ramp, and Anthropic then cancelled the
 * rise — "is now the standard price … will not occur", their pricing page's own
 * words. So the ramp is deleted rather than expired, and what this pins is that
 * it stays deleted: an install running the old table prices every Sonnet 5 run
 * 50% high on a figure `evaluateBudget` acts on, refusing work against a ceiling
 * that was never reached, and nothing on any page says a rate expired.
 *
 * The dates are fixed rather than relative for the reason the ramp made
 * necessary in the first place: a `Date.now()` here would have been a test that
 * started passing or failing on its own.
 */
describe("claude-sonnet-5 costs the same whatever day it is priced on", () => {
  const MTOK_IO = { ...ZERO_TOKENS, input: 1_000_000, output: 1_000_000 };

  it("charges $2/$10 either side of the cancelled increase", () => {
    for (const [what, at] of [
      ["inside the old introductory window", Date.UTC(2026, 7, 30, 12)],
      ["the day the increase was scheduled for", Date.UTC(2026, 8, 1, 0)],
      ["well past it", Date.UTC(2027, 0, 15, 12)],
    ] as [string, number][]) {
      const price = resolvePrice("claude-sonnet-5", { at });
      assert.ok(price, what);
      assert.deepEqual({ input: price.input, output: price.output }, { input: 2, output: 10 }, what);
      assert.equal(costOf(MTOK_IO, price), 12, what);
    }
  });

  it("gives the same answer to a caller that names no instant at all", () => {
    // Every guard call site is one of these. Under the ramp the two paths could
    // disagree — `opts.at ?? Date.now()` — and the shown figure and the guarded
    // one came from different days.
    assert.deepEqual(
      resolvePrice("claude-sonnet-5"),
      resolvePrice("claude-sonnet-5", { at: Date.UTC(2026, 7, 1) }),
    );
    // Its [1m] variant and a dated snapshot arrive at the same entry.
    assert.deepEqual(resolvePrice("claude-sonnet-5[1m]"), resolvePrice("claude-sonnet-5"));
  });
});

/**
 * A point release the table has no row for is unknown, not its predecessor.
 *
 * `claude-sonnet-5` is a prefix of `claude-sonnet-5-5` in the string sense, and
 * for as long as `resolvePrice` took any key the id began with, every later
 * point release in a tier priced at the rate of the undated key before it: the
 * catch-all key `metering/pricing.md` forbids, arriving one release late. That
 * is silent three times over — the dashboard shows a confident figure and no
 * unpriced banner, the Settings row wears no *Unpriced* badge, and the guard
 * charges the predecessor's rate instead of `UNKNOWN_MODEL_PRICE` — and both
 * point releases this table does know differ from their prefix on the cache
 * read, the one column nobody checks by eye. Measured on this install before the
 * fix: ~1,540 `claude-sonnet-5-5` turns priced at Sonnet 5's $2/$10. Sonnet 5.5
 * then published at exactly that, so the fall-through was right by luck — which
 * the table could not have known — and it has its own row now; the unreleased
 * `claude-sonnet-5-6` stands in for it below.
 *
 * The other half is what must still resolve, because every one of these is the
 * key followed by decoration rather than by a minor version: a CLI `[1m]`, a
 * dated snapshot, a Bedrock prefix and `-v1:0`, a Vertex `-v2`, and a point
 * release that does have its own row.
 */
describe("a point release the table has no row for", () => {
  it("resolves to null rather than to the undated key it extends", () => {
    for (const id of [
      "claude-sonnet-5-6",
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-mythos-5-2",
      // Decoration does not make a successor known: these are the same three
      // models arriving through the CLI, a snapshot and Bedrock.
      "claude-sonnet-5-6[1m]",
      "claude-opus-5-6-20261201",
      "us.anthropic.claude-opus-5-6-v1:0",
    ]) {
      assert.equal(resolvePrice(id), null, id);
    }
  });

  it("is charged the unknown rate by the guard, not the predecessor's", () => {
    // A million output tokens: $10 at Sonnet 5's rate, $50 at the fallback. The
    // dearer figure is the point — a guard under-charging a model whose price
    // nobody knows is the direction that lets a run through.
    const output = { ...ZERO_TOKENS, output: 1_000_000 };
    assert.equal(guardCostOf(output, resolvePrice("claude-sonnet-5-6")), 50);
    assert.equal(
      guardCostOf(output, resolvePrice("claude-sonnet-5-6")),
      guardCostOf(output, UNKNOWN_MODEL_PRICE),
    );
  });

  it("still gives the base row to a key followed only by decoration", () => {
    for (const [id, row] of [
      ["claude-opus-5[1m]", { input: 5, output: 25 }],
      ["claude-haiku-4-5-20251001", { input: 1, output: 5 }],
      ["us.anthropic.claude-opus-4-5-20251101-v1:0", { input: 5, output: 25 }],
      ["claude-opus-5-5", { input: 4, output: 20, cacheReadMultiplier: 0.05 }],
      ["claude-fable-5-1", { input: 10, output: 50, cacheReadMultiplier: 0.025 }],
      ["claude-3-5-sonnet-v2@20241022", { input: 3, output: 15 }],
      ["anthropic.claude-3-5-sonnet-20241022-v2:0", { input: 3, output: 15 }],
    ] as [string, object][]) {
      assert.deepEqual(resolvePrice(id), row, id);
    }
  });
});

/**
 * Claude Opus 4 and Sonnet 4, which the table keyed only as the alias spellings
 * `claude-opus-4-0` and `claude-sonnet-4-0`.
 *
 * The ids an API response, a transcript and Bedrock actually carry are the dated
 * ones — `claude-opus-4-20250514`, not `claude-opus-4-0-…` — and since
 * `resolvePrice` stopped treating a key as a prefix of whatever follows, none of
 * them reached either alias row. The failure is silent in both directions the
 * table cares about: the dashboard shows $0 under the unpriced banner, and the
 * guard charges `UNKNOWN_MODEL_PRICE` ($10/$50), which is a third *below* Opus
 * 4's $15/$75 list rate — the direction that lets a run through.
 */
describe("Claude Opus 4 and Sonnet 4 under their dated ids", () => {
  const OPUS_4 = { input: 15, output: 75 };
  const SONNET_4 = { input: 3, output: 15 };

  it("prices the dated first-party ids at their list rate", () => {
    assert.deepEqual(resolvePrice("claude-opus-4-20250514"), OPUS_4);
    assert.deepEqual(resolvePrice("claude-sonnet-4-20250514"), SONNET_4);
  });

  it("prices them through Bedrock's and Vertex's decoration too", () => {
    for (const id of [
      "anthropic.claude-opus-4-20250514-v1:0",
      "us.anthropic.claude-opus-4-20250514-v1:0",
      "claude-opus-4@20250514",
    ]) {
      assert.deepEqual(resolvePrice(id), OPUS_4, id);
    }
    for (const id of [
      "anthropic.claude-sonnet-4-20250514-v1:0",
      "claude-sonnet-4@20250514",
    ]) {
      assert.deepEqual(resolvePrice(id), SONNET_4, id);
    }
  });

  it("still prices the alias spellings", () => {
    assert.deepEqual(resolvePrice("claude-opus-4-0"), OPUS_4);
    assert.deepEqual(resolvePrice("claude-sonnet-4-0"), SONNET_4);
  });

  it("makes the guard charge Opus 4 at least its list rate", () => {
    const output = { ...ZERO_TOKENS, output: 1_000_000 };
    assert.ok(guardCostOf(output, resolvePrice("claude-opus-4-20250514")) >= 75);
    assert.equal(guardCostOf(output, resolvePrice("claude-opus-4-20250514")), 75);
  });

  it("leaves a neighbouring row to resolve to itself", () => {
    // The dated Opus 4 key must not shadow Opus 4.1, which shares its prefix up
    // to the minor version, and a dated key is not a catch-all for a model
    // nobody has priced.
    assert.equal(
      resolvePrice("claude-opus-4-1-20250805"),
      resolvePrice("claude-opus-4-1"),
    );
    assert.deepEqual(resolvePrice("claude-opus-4-5-20251101"), { input: 5, output: 25 });
    assert.equal(resolvePrice("claude-opus-4-20250515"), null);
    assert.equal(resolvePrice("claude-opus-4-9"), null);
    assert.equal(resolvePrice("claude-sonnet-4-9"), null);
  });
});

/**
 * Claude Haiku 5.5, whose rate depends on how long each request's prompt was.
 *
 * Rates are the pricing page's own two rows (fetched 2026-10-08), written out in
 * dollars per million tokens rather than derived from the multipliers, so that a
 * wrong multiplier shows up here as well as a wrong tier. Up to 100,000 tokens
 * of prompt: $0.10 input, $0.125 5m write, $0.20 1h write, $0.01 cache hit,
 * $0.50 output; over 100,000: $0.50, $0.625, $1, $0.05, $2.50.
 *
 * Every failure is silent. The model resolves, and a tier chosen wrongly is only
 * a dollar figure — five times too low on a long prompt, which lets a run through
 * a guard, or five times too high on a short one, which is the 100x-early refusal
 * this row exists to end when the alternative was `UNKNOWN_MODEL_PRICE`. The
 * subtle one is the sum: two 60,000-token requests are two short-prompt requests
 * even though their tokens add to 120,000, and nothing about the arithmetic
 * notices.
 */
describe("claude-haiku-5-5 is priced by each request's own prompt length", () => {
  const haiku = resolvePrice("claude-haiku-5-5");
  const PER_MTOK = {
    low: { input: 0.1, write5m: 0.125, write1h: 0.2, read: 0.01, output: 0.5 },
    high: { input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 },
  };
  const dollars = (t: TokenCounts, r: (typeof PER_MTOK)["low"]) =>
    (t.input * r.input +
      t.cacheWrite5m * r.write5m +
      t.cacheWrite1h * r.write1h +
      t.cacheRead * r.read +
      t.output * r.output) /
    1_000_000;
  const near = (actual: number, expected: number, what: string) =>
    assert.ok(
      Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
      `${what}: ${actual} is not ${expected}`,
    );

  /** A request of every class, whose prompt is 99,000 plus `extra` tokens of input. */
  const request = (extra: number): TokenCounts => ({
    ...ZERO_TOKENS,
    input: 39_000 + extra,
    cacheRead: 50_000,
    cacheWrite5m: 5_000,
    cacheWrite1h: 5_000,
    output: 1_000_000,
  });

  it("charges the short-prompt row at exactly 100,000 tokens, every column", () => {
    const t = request(1_000);
    assert.equal(promptTokensOf(t), 100_000);
    assert.ok(haiku);
    near(costOf(t, haiku, "request"), dollars(t, PER_MTOK.low), "at the boundary");
    near(guardCostOf(t, haiku, "request"), dollars(t, PER_MTOK.low), "guard at the boundary");
  });

  it("charges the long-prompt row, every column, from 100,001 tokens", () => {
    const t = request(1_001);
    assert.equal(promptTokensOf(t), 100_001);
    assert.ok(haiku);
    // The output column steps up too: it is priced by the prompt, not by itself.
    near(costOf(t, haiku, "request"), dollars(t, PER_MTOK.high), "one token over");
    near(guardCostOf(t, haiku, "request"), dollars(t, PER_MTOK.high), "guard one token over");
  });

  it("prices a plain million-token class at each row's published figure", () => {
    assert.ok(haiku);
    const read = (n: number): TokenCounts => ({ ...ZERO_TOKENS, cacheRead: n });
    near(costOf(read(100_000), haiku, "request"), 0.001, "100k reads at $0.01/MTok");
    near(costOf(read(100_001), haiku, "request"), 100_001 * 0.05e-6, "100,001 reads at $0.05/MTok");
    const input = (n: number): TokenCounts => ({ ...ZERO_TOKENS, input: n });
    near(costOf(input(100_000), haiku, "request"), 0.01, "100k input at $0.10/MTok");
    near(costOf(input(100_001), haiku, "request"), 100_001 * 0.5e-6, "100,001 input at $0.50/MTok");
  });

  it("counts every class of the request's input, and never its output", () => {
    for (const field of ["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "cacheWriteUnattributed"] as const) {
      const t = { ...ZERO_TOKENS, [field]: 100_001 };
      assert.equal(promptTokensOf(t), 100_001, field);
      assert.ok(haiku);
      assert.ok(costOf(t, haiku, "request") > costOf({ ...t, [field]: 100_000 }, haiku, "request") * 4, field);
    }
    // A short prompt with a huge answer is a short-prompt request.
    const longAnswer = { ...ZERO_TOKENS, input: 1_000, output: 5_000_000 };
    assert.equal(promptTokensOf(longAnswer), 1_000);
    assert.ok(haiku);
    near(costOf(longAnswer, haiku, "request"), dollars(longAnswer, PER_MTOK.low), "output is not prompt");
  });

  it("prices two requests under 100k each at the short row though they add to more", () => {
    assert.ok(haiku);
    const one: TokenCounts = { ...ZERO_TOKENS, input: 10_000, cacheRead: 50_000, output: 2_000 };
    assert.equal(promptTokensOf(one), 60_000);
    const sum = addTokens(one, one);
    assert.equal(promptTokensOf(sum), 120_000);

    // Per request, then added: the only shape an aggregate may take.
    const perRequest = costOf(one, haiku, "request") + costOf(one, haiku, "request");
    near(perRequest, 2 * dollars(one, PER_MTOK.low), "two short requests");
    // What pricing the sum as a request would have done, which is the bug this
    // design rules out: the long row on tokens no single request carried.
    const asIfOneRequest = costOf(sum, haiku, "request");
    near(asIfOneRequest, dollars(sum, PER_MTOK.high), "the sum read as one request");
    assert.ok(asIfOneRequest > perRequest * 4);
    // Unlabelled tokens are not read as one request: a caller that forgets to
    // say gets the short row for display, not a tier picked from the sum.
    near(costOf(sum, haiku), perRequest, "the sum with no basis stated");
  });

  it("charges a turn of unknown prompt size the long row in the guard", () => {
    assert.ok(haiku);
    // Only an aggregate is available: 90k of input, 1k of output.
    const unknown: TokenCounts = { ...ZERO_TOKENS, input: 90_000, output: 1_000 };
    near(guardCostOf(unknown, haiku), dollars(unknown, PER_MTOK.high), "guard, no basis");
    near(guardCostOf(unknown, haiku, "unknown"), dollars(unknown, PER_MTOK.high), "guard, unknown");
    // And shows the floor, so the dashboard's hatched band draws the gap.
    near(costOf(unknown, haiku, "unknown"), dollars(unknown, PER_MTOK.low), "shown, unknown");
    assert.ok(guardCostOf(unknown, haiku) > costOf(unknown, haiku));

    // A request known to be short is not charged the ceiling: that is what
    // knowing it buys.
    near(guardCostOf(unknown, haiku, "request"), dollars(unknown, PER_MTOK.low), "guard, known short");

    // The unattributed-write premium is taken at the same tier as the rest.
    const unattributed: TokenCounts = { ...ZERO_TOKENS, cacheWriteUnattributed: 1_000 };
    near(guardCostOf(unattributed, haiku), (1_000 * 0.5 * 2) / 1_000_000, "unattributed, guard");
    near(costOf(unattributed, haiku), (1_000 * 0.1 * 1.25) / 1_000_000, "unattributed, shown");
  });

  it("splits a bill the way it totals it, at either row", () => {
    assert.ok(haiku);
    for (const [name, t, basis] of [
      ["short", request(1_000), "request"],
      ["long", request(1_001), "request"],
      ["unknown", request(1_001), "unknown"],
    ] as const) {
      const split = costSplitOf(t, haiku, basis);
      assert.equal(split.total, costOf(t, haiku, basis), name);
      near(split.input + split.output + split.cacheRead + split.cacheWrite, split.total, name);
    }
    near(costSplitOf(request(1_001), haiku, "request").output, 2.5, "long-row output share");
    near(costSplitOf(request(1_000), haiku, "request").output, 0.5, "short-row output share");
  });

  it("resolves the bare id, a snapshot, [1m] and both providers' spellings to one row", () => {
    assert.ok(haiku);
    for (const id of [
      "claude-haiku-5-5",
      "claude-haiku-5-5-20261001",
      "claude-haiku-5-5[1m]",
      "anthropic.claude-haiku-5-5",
      "us.anthropic.claude-haiku-5-5-v1:0",
      "claude-haiku-5-5@20261001",
      "Claude-Haiku-5-5",
    ]) {
      assert.equal(resolvePrice(id), haiku, id);
    }
    // `[1m]` is the same row, so it picks its tier by the prompt and not by the
    // suffix: the same short request costs the same with or without it.
    const t = request(1_000);
    assert.equal(
      costOf(t, resolvePrice("claude-haiku-5-5[1m]"), "request"),
      costOf(t, haiku, "request"),
    );
  });

  it("does not let a successor, or the bare family, borrow the row", () => {
    for (const id of [
      "claude-haiku-5-6",
      "claude-haiku-5-6[1m]",
      "claude-haiku-5-6-20270101",
      "claude-haiku-5",
    ]) {
      assert.equal(resolvePrice(id), null, id);
    }
    const output = { ...ZERO_TOKENS, output: 1_000_000 };
    assert.equal(guardCostOf(output, resolvePrice("claude-haiku-5-6")), 50);
    assert.deepEqual(resolvePrice("claude-haiku-4-5"), { input: 1, output: 5 });
  });

  it("has no fast-mode row, so a fast request prices at the same schedule", () => {
    assert.equal(resolvePrice("claude-haiku-5-5", { speed: "fast" }), haiku);
  });

  it("leaves a single-rate model untouched by the basis it is asked under", () => {
    const opus = resolvePrice("claude-opus-5");
    const t = request(1_001);
    const expected = costOf(t, opus);
    assert.equal(costOf(t, opus, "request"), expected);
    assert.equal(costOf(t, opus, "unknown"), expected);
    assert.equal(guardCostOf(t, opus, "request"), guardCostOf(t, opus, "unknown"));
  });
});
