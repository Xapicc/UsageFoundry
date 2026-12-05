import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FixChainDTO } from "../../lib/apiTypes";
import { groupFixRounds } from "./fixRoundGroups";

/**
 * The runs list's grouping of fix rounds under the run they fix. What it must
 * never do is lose a row: a run this drops is a run missing from the page,
 * Stop button and all, with nothing saying so.
 */

const run = (id: string, fixChain: FixChainDTO | null = null) => ({ id, fixChain });
const round = (id: string, rootId: string, n: number) => run(id, { rootId, round: n });

/** Each row as `id`, or `  id` when it is drawn under the row above it. */
const drawn = (runs: ReturnType<typeof run>[]) =>
  groupFixRounds(runs).map(({ run: r, nested }) => (nested ? `  ${r.id}` : r.id));

function assertEveryRunOnce(runs: ReturnType<typeof run>[]): void {
  const ids = groupFixRounds(runs).map(({ run: r }) => r.id);
  assert.deepEqual([...ids].sort(), runs.map((r) => r.id).sort());
}

describe("groupFixRounds", () => {
  it("draws each round under its original, in round order, where the chain's newest member stood", () => {
    const newestFirst = [round("fix-2", "first", 2), run("other"), round("fix-1", "first", 1), run("first"), run("older")];
    assert.deepEqual(drawn(newestFirst), ["first", "  fix-1", "  fix-2", "other", "older"]);
    assertEveryRunOnce(newestFirst);
  });

  it("keeps two chains apart however their rows interleave", () => {
    const runs = [round("b-1", "b", 1), round("a-2", "a", 2), run("b"), run("a"), round("a-1", "a", 1)];
    assert.deepEqual(drawn(runs), ["b", "  b-1", "a", "  a-1", "  a-2"]);
    assertEveryRunOnce(runs);
  });

  it("leads with the earliest round present when the original is not in the list", () => {
    const runs = [round("fix-3", "gone", 3), run("other"), round("fix-2", "gone", 2)];
    assert.deepEqual(drawn(runs), ["fix-2", "  fix-3", "other"]);
    assertEveryRunOnce(runs);
  });

  it("leaves a list with no rounds in it as it was", () => {
    const runs = [run("c"), run("a"), run("b")];
    assert.deepEqual(drawn(runs), ["c", "a", "b"]);
  });
});
