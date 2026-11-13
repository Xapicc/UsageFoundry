import assert from "node:assert/strict";

/**
 * Until every run loop this process started has written its ending. For a test
 * file's `after`, ahead of removing the temporary root the loops work under.
 *
 * `createRun` ends in `promoteQueued`, which starts a run in the background — a
 * transcript scan and a spawn of a `claude` that does not exist — and a fixed
 * tick does not outwait it: under load a loop was still live after 50 ms in 9 of
 * 24 teardowns of `src/app/api/runs/route.test.ts` and 16 of 24 of
 * `chatTurn.test.ts` (2026-11-10), and in `runOrigin.test.ts` one making its
 * checkout under `workspace/` turned the removal into ENOTEMPTY.
 *
 * The orchestrator's own registry rather than the `runs` rows, because a file's
 * `beforeEach` may delete every row between cases, so a loop an earlier case
 * started can still be working with no row left to say so. `startRun` enters it
 * with no `await` between its first line and the `set`, so a loop `promoteQueued`
 * started is in the registry before `promoteQueued` returns, and it leaves only
 * after its last status write: an empty registry means nothing of this file's is
 * still writing.
 *
 * Callers leave the database handle **open** afterwards, which is why this
 * waits for the work instead of closing it: closing the handle under a run that
 * was always going to fail turns it into an unhandled rejection about a closed
 * database, a failure about the file rather than the code.
 *
 * Nothing here may import `config.ts` or anything that reaches it — a test file
 * imports this at the top, before it has named its own `DATA_DIR`, and a module
 * graph that read `config.ts` now would bind the file to the repository's own
 * `.data`.
 */
export async function runLoopsEnded(): Promise<void> {
  // `orchestrator.ts` keeps the registry on `globalThis` and exports nothing
  // that reads it; the key and its `Map` shape are the ones it declares.
  const loops = (globalThis as unknown as { __ufRunLoops?: Map<string, unknown> })
    .__ufRunLoops;
  if (loops === undefined) return;
  // `performance.now()` rather than `Date.now()`: `runWriteOrder.test.ts` holds
  // `Date.now` at one instant while it works, and a deadline read off a frozen
  // clock never arrives.
  const deadline = performance.now() + 10_000;
  while (loops.size > 0) {
    if (performance.now() >= deadline) {
      // Loaded here, on the failure path only: a registry with an entry in it
      // means `orchestrator.ts` has already been imported by this file's own
      // `before`, so this is a cache hit on a module bound to its `DATA_DIR`.
      const { getRun } = await import("./orchestrator");
      const live: string[] = [...loops.keys()].map(
        (id) => `${id} (${getRun(id)?.status ?? "no row"})`,
      );
      assert.fail(`run loops still live 10 s into teardown: ${live.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
