# Backups and restore

[← testing index](../testing.md)

Read before adding or editing tests of what `scripts/backup-db.mjs` and `scripts/restore-db.mjs` do when they run. That the image ships them is `deployment.test.ts`'s, in [container-and-deployment.md](container-and-deployment.md).

`backupRestore.test.ts` is the twenty-second of the thirty-eight that are neither a function nor a rendering, and it is the behaviour that pinning cannot reach: it drives those two scripts as an operator does, against a real migrated database with a second connection holding a write transaction open, and compares the restored file against the quiesced source object for object and row for row.

Its grounds are that every other check passes on a bad backup — a `cp` of a WAL database opens cleanly, reports `integrity_check ok`, and is silently missing every transaction since the last checkpoint (measured: 25 runs against the snapshot's 386, both files `ok`), and nobody looks at a backup until the volume is already gone.

The refusals beside it are the ones that turn a restore into a second incident: restoring under a live server (which corrupts rather than replaces, and is decided on the *age* of `server.lock`'s heartbeat, because a restore runs in another container where a pid means nothing), deleting the database being replaced or leaving its `-wal` behind for SQLite to replay into the new file, restoring some other SQLite file, and a prune that reaches a file this script did not write.

That first refusal is two cases rather than one, and the second is the one the script was failing: it watched the lock for a *beat* and read a lock that did not move as a corpse, though the beat is a `setInterval` on the server's own event loop and one `gitSync` holds that loop for up to git's 20s ceiling — so a live server inside one had its database renamed out from under its open descriptors, went on committing into an inode nothing would ever open again, and was told the restore succeeded.

The two are therefore the same lock with one thing changed, a heartbeat that keeps moving and a heartbeat stamped once and left alone, and both refuse.

Their control is half of it and a different half from the usual, since a refusal keyed on the lock being *present* passes both: a lock older than `STALE_MS` must still be restored over, which is the boundary `lockVerdict` itself answers `claim` at, and refusing there would refuse every restore after the killed container that is the state an operator reaches for this script in.

The number behind that boundary is the fourth case and is a *copy* — the image ships `scripts/` without `src/`, so the script cannot import `STALE_MS` — read back out of its source text and pinned to the original on `deployment.test.ts`'s grounds, one pair of files over: the drift is silent in both directions, a restore refused against a directory nothing holds or one performed under a server this app still calls the owner.

The fifth refusal is the same word one step earlier — *when* the database being replaced is moved aside — and it is the one refusal here whose failure is not an error at all: with the copy unguarded, a restore that died part-way (`ENOSPC` on the volume, or the container killed) left a data directory holding nothing but a `.superseded-` file whose name the disclosure below the copy never reached, and the next boot created a database at that path, migrated it, and came up green with no runs and no settings.

So the copy is staged under a temporary name and inspected before anything is moved, and what the case pins is that the database is still at its own path with its own rows in it — driven under a `ulimit -f`, which is the only way to make `copyFileSync` fail half-way from a test and is why `runScript` can put a shell between the fork and the exec.
