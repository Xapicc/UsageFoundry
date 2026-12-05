import type { FixChainDTO } from "../../lib/apiTypes";

/** What `groupFixRounds` reads off a run. */
interface Groupable {
  id: string;
  fixChain: FixChainDTO | null;
}

/** One row of a runs list in drawing order, and whether it is a round under the row above it. */
export interface ListedRun<T> {
  run: T;
  nested: boolean;
}

/**
 * The runs of one list in the order they are drawn: each fix round under the
 * run its send-back chain began with, in round order, every group where its
 * first member stood in the order the list was asked in.
 *
 * First member rather than the original's own place, because a newest-first
 * list then puts the chain where its latest round is: the original of a
 * branch on its third round is a day old, and drawn there the rounds would be
 * a day down the list from the work that is happening now.
 *
 * Over one list's rows and nothing else. A round whose original is in another
 * band, on another page or gone is still drawn: the earliest round present
 * leads its group and the rest sit under it. Every run arrives exactly once,
 * which is the property that matters — a run this dropped would be a run
 * missing from the page with nothing saying so, Stop button and all.
 */
export function groupFixRounds<T extends Groupable>(runs: readonly T[]): ListedRun<T>[] {
  const groups = new Map<string, T[]>();
  for (const run of runs) {
    const key = run.fixChain?.rootId ?? run.id;
    const members = groups.get(key);
    if (members) members.push(run);
    else groups.set(key, [run]);
  }
  const listed: ListedRun<T>[] = [];
  for (const members of groups.values()) {
    // The original carries no chain and sorts first as round 0. `sort` is
    // stable, so two rows claiming one round keep the order they came in.
    const ordered = [...members].sort(
      (a, b) => (a.fixChain?.round ?? 0) - (b.fixChain?.round ?? 0),
    );
    ordered.forEach((run, index) => listed.push({ run, nested: index > 0 }));
  }
  return listed;
}
