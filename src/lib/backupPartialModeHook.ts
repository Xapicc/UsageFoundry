/**
 * `--require`d into a child of `scripts/backup-db.mjs` by
 * `backupRestoreHarness.ts`' `runScript`, so a case can read the mode of the
 * snapshot's temporary file at instants the script itself guarantees.
 *
 * That mode is the whole of a backup's access control: a snapshot is the database,
 * the local provider's plaintext token with it, and it is written outside the
 * 0700 `/data`. `backup-db.mjs` decides it once, in `createPrivate`, before SQLite
 * writes a byte into the file — but nothing outside the child can see the
 * decision, and no instant between `createPrivate` and the rename is visible from
 * here either, because everything in between is SQLite's C code. Two instants are:
 *
 * - **the rename**, which moves the finished, verified snapshot into place. Read
 *   there, the mode is the one the file will keep.
 * - **the discard of a write that failed part-way**, where the partial still
 *   holds every byte SQLite wrote before the failure. Read there, the mode is the
 *   one the write itself ran under — which the rename cannot tell, since a script
 *   that let SQLite create the file at 0644 and narrowed it with a `chmod` only
 *   after a successful write reads 0600 at the rename and was wide for the whole
 *   write. That is the fix this case exists to refuse, so a case about the mode
 *   drives both: a backup that succeeds, and the `ulimit -f` one that fails.
 *
 * Each reading is one line appended to `$UF_PARTIAL_MODE_MARKER`: the instant, the
 * mode in octal, the path. A child in which the hook recorded nothing leaves no
 * file at all, and a case fails on the absence rather than passing on nothing.
 *
 * It records and calls through; nothing about the backup changes.
 */
import type { PathLike } from "node:fs";

export {};

const MARKER_ENV = "UF_PARTIAL_MODE_MARKER";

// Required, not imported: `--require` loads this into the child before its
// `import fs from "node:fs"` resolves, and the object `require` returns is the
// one that default import hands back, which is what makes the patch reach it.
//
// It only reaches the script while that script looks `renameSync`/`rmSync` up on
// the object at call time. A named import (`import { renameSync } from
// "node:fs"`) binds the function when the module is instantiated, ahead of this
// file, and the hook would stop firing — loudly, since a case fails on a hook
// that recorded nothing rather than passing on nothing, but nothing else in the
// script's favour would say so.
const fs = require("node:fs") as typeof import("node:fs");

/** The snapshot's temporary name and the `-journal` SQLite writes beside it. */
const isPartial = (value: PathLike): boolean => String(value).includes(".partial");

const marker = process.env[MARKER_ENV];
if (marker) {
  const record = (instant: string, file: PathLike): void => {
    const mode = (fs.statSync(file).mode & 0o777).toString(8);
    fs.appendFileSync(marker, `${instant} ${mode} ${String(file)}\n`);
  };

  const renameSync = fs.renameSync as (from: PathLike, to: PathLike) => void;
  fs.renameSync = ((from: PathLike, to: PathLike): void => {
    if (isPartial(from)) record("renamed", from);
    renameSync(from, to);
  }) as typeof fs.renameSync;

  type RmOptions = Parameters<typeof fs.rmSync>[1];
  const rmSync = fs.rmSync as (target: PathLike, options?: RmOptions | null) => void;
  fs.rmSync = ((target: PathLike, options?: RmOptions | null): void => {
    // `force` makes removing what is not there a no-op, so the ones that are
    // absent are skipped rather than stat'ed into an ENOENT: a partial that was
    // never created is a case's failure to report, not one to swallow.
    if (isPartial(target) && fs.existsSync(target)) record("discarded", target);
    rmSync(target, options);
  }) as typeof fs.rmSync;
}
