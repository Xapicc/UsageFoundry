/**
 * `--require`d into a child of `scripts/backup-db.mjs` by
 * `backupRestoreHarness.ts`' `runScript`, so a case can read the mode of the
 * snapshot's temporary file at an instant the script itself guarantees.
 *
 * That mode is the whole of a backup's access control: a snapshot is the database,
 * the local provider's plaintext token with it, and it is written outside the
 * 0700 `/data`. `backup-db.mjs` decides it once, in `createPrivate`, before SQLite
 * writes a byte into the file, and the rename carries it to the final name — but
 * nothing outside the child can see the decision in between. The `.partial` lives
 * only as long as the write takes, so a listing of the directory from the parent
 * is a race: on a loaded machine the child can finish before any iteration sees
 * it, which is how the mode case in `backupRestore.test.ts` came to fail now and
 * then with no change to the code under test.
 *
 * So the mode is read here instead, at the last instant it can be read: a
 * `renameSync` of a `*partial*` path is the script moving the finished, verified
 * snapshot into place, and the file has had this same mode since before its first
 * byte. Each reading is appended to `$UF_PARTIAL_MODE_MARKER` as one line, the
 * path and the mode in octal. A child in which the hook never fired leaves no
 * file at all, and the case fails on its absence rather than passing on nothing.
 *
 * It records and calls through; nothing about the backup changes.
 */
import type { PathLike } from "node:fs";

export {};

const MARKER_ENV = "UF_PARTIAL_MODE_MARKER";

// Required, not imported: `--require` loads this into the child before its
// `import fs from "node:fs"` resolves, and the object `require` returns is the
// one that default import hands back, which is what makes the patch reach it.
const fs = require("node:fs") as typeof import("node:fs");

const marker = process.env[MARKER_ENV];
if (marker) {
  const renameSync = fs.renameSync as (from: PathLike, to: PathLike) => void;
  fs.renameSync = ((from: PathLike, to: PathLike): void => {
    if (String(from).endsWith(".partial")) {
      fs.appendFileSync(
        marker,
        `${String(from)} ${(fs.statSync(from).mode & 0o777).toString(8)}\n`,
      );
    }
    renameSync(from, to);
  }) as typeof fs.renameSync;
}