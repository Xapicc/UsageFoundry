/**
 * `--require`d into a child of `scripts/restore-db.mjs` by
 * `backupRestoreHarness.ts`' `runScript`, so that a server writes its claim over
 * the restore's at an instant the script itself fixes: the turn of the event
 * loop after the restore's claim lands, which is inside the claim's settle wait
 * and before anything is moved.
 *
 * `server.lock` is written by rename, so a server that read the directory as
 * free in the same instant as the restore can write its own claim over the
 * restore's. `CLAIM_SETTLE_MS` is the wait that gives that overwrite time to
 * land before the swap. Done from the parent instead, on a poll of the
 * directory, the overwrite raced the script: with the settle wait deleted the
 * restore swaps synchronously right after its claim, and a poll that happened
 * to land in the microseconds between the claim and the swap's own read of the
 * lock made the case pass with the wait gone. Scheduled here with
 * `setImmediate`, it runs only if the script awaits between its claim and its
 * swap, which is exactly what the wait is.
 *
 * The claim written carries the pid in `$UF_TAKE_CLAIM_AS_PID` and the owner id
 * `a-server`, as `serverLock.ts` would write one. It takes the first claim the
 * script renames into place and only that one.
 */
import path from "node:path";
import type { PathLike } from "node:fs";

const PID_ENV = "UF_TAKE_CLAIM_AS_PID";

// Required, not imported, on `backupPartialModeHook.ts`'s grounds: the object
// `require` returns is the one the script's default `import fs` hands back, and
// the patch reaches the script only while it looks `renameSync` up at call time.
// A hook that stopped firing fails the case loudly, because the restore then
// swaps and the live database is gone.
const fs = require("node:fs") as typeof import("node:fs");

const pid = Number(process.env[PID_ENV]);
if (Number.isInteger(pid) && pid > 0) {
  const renameSync = fs.renameSync as (from: PathLike, to: PathLike) => void;
  let taken = false;
  fs.renameSync = ((from: PathLike, to: PathLike): void => {
    renameSync(from, to);
    if (taken || path.basename(String(to)) !== "server.lock") return;
    taken = true;
    const lockFile = String(to);
    setImmediate(() => {
      const tmp = `${lockFile}.a-server.tmp`;
      const now = Date.now();
      fs.writeFileSync(tmp, JSON.stringify({ pid, ownerId: "a-server", startedAt: now, heartbeatAt: now }));
      renameSync(tmp, lockFile);
    });
  }) as typeof fs.renameSync;
}
