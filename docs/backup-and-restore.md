# Backup and restore

[← Documentation index](README.md)

Everything this app knows about itself is one SQLite file in one Docker volume:
every run and its whole event log, what each one cost, your ceilings and guards,
your saved templates, specialists, workflows and schedules. There is no second
copy anywhere. `docker compose down -v` destroys it in one command.

Two commands, and then the reasoning behind them.

## Back up

```bash
docker compose exec usagefoundry node scripts/backup-db.mjs /backups
```

It writes `/backups/usagefoundry-<timestamp>.db`, which is `./backups` in this
checkout — a bind mount rather than the volume the database lives in, so the
snapshot survives the command that destroys the volume. It prints what it wrote
and how many rows are in it:

```
source  /data/usagefoundry.db (18.4 MB + 2.9 MB WAL)
wrote   /backups/usagefoundry-20260814T031500Z.db (16.1 MB)
checked integrity_check ok · 31 tables · 412 runs · 88,113 run_events · 3 workflows · …
```

It is safe to run while agents are working. Nothing is stopped, nothing is
locked out, and the file it writes is a single database with no sidecars —
copy it, sync it, put it wherever your other backups go. It is created mode
0600 and owned by whoever ran the script, which for this command is root; it
holds a plaintext credential, so read [what a backup
contains](#what-a-backup-contains) and [who can read
one](#who-can-read-a-backup) before you decide where it goes.

## Restore

Onto a fresh container and a fresh volume, which is the case worth writing down
because it is the one nobody has practised:

```bash
docker compose down                  # stop the app; do not use -v unless you mean it
docker compose run --rm --entrypoint node usagefoundry \
  scripts/restore-db.mjs /backups/usagefoundry-20260814T031500Z.db
docker compose up -d
```

The middle command runs in a throwaway container with the same volumes attached,
so it works whether the volume is the one you had, a brand new empty one, or a
different machine's. Then open the dashboard: your runs, their history, your
settings, your workflows and your schedules are as they were at the moment of
the snapshot.

It refuses rather than guesses in three cases, each of which is a way a restore
becomes a second incident:

- **A server is still running against that volume.** The app holds the database
  open with its own write-ahead log; replacing the file underneath it does not
  replace the database, it corrupts it. The check is the age of the heartbeat in
  `server.lock` in the data directory — which works across containers, where a
  pid would not. A lock stamped within the last two minutes counts as a live
  owner, because a server's beat stops for the length of one `git` call without
  the server stopping. `docker compose stop` releases the lock, so the ordinary
  sequence needs no wait; a container that was *killed* leaves its lock behind,
  and the refusal names the second at which it counts as abandoned.

  It asks again once the copy is made, and then **holds the data directory
  itself** while it swaps the database: it writes `server.lock` the way a
  server does and keeps it beating from two seconds before the swap until five
  after. A server started in that time finds the directory taken and boots
  read-only, saying another process holds it — restart it once the restore has
  finished. If a server takes the lock before anything is moved, the restore
  stops and leaves your database where it was. A restore killed outright
  (`SIGKILL`) leaves its lock behind for two minutes like a killed server; Ctrl-C,
  or a `docker stop` of its container, releases it.
- **The file is not one of this app's databases.** Restores are done under
  pressure from a directory of similar-looking files.
- **It is not a readable SQLite database at all**, or fails `integrity_check`.

The database that was there is **moved aside, never deleted** — you will see
`usagefoundry.db.superseded-<timestamp>` beside the restored one, along with its
`-wal` and `-shm`. Delete those once you are satisfied. The sidecars have to go
with it: a `-wal` left behind belongs to the database being replaced, and SQLite
would replay it into the restored file.

Restoring an older backup into a newer image is fine. The schema migration is
idempotent `CREATE TABLE IF NOT EXISTS`, so the app brings the file up to date on
the next boot.

## Do it on a schedule

Nothing here runs a backup for you. Put this in the host's crontab — 3:15am
nightly, keeping the last 14:

```cron
15 3 * * * cd /path/to/UsageFoundry && docker compose exec -T usagefoundry node scripts/backup-db.mjs /backups --keep 14 >> backups/backup.log 2>&1
```

`-T` because cron has no TTY. `--keep 14` deletes older snapshots **that this
script generated**, matched by the exact `usagefoundry-<timestamp>.db` name, and
nothing else in that directory is touched.

A backup on the same machine as the container is not an offsite backup. It
protects you from `down -v`, an image rebuild that goes wrong, and a schema
change you want to undo — not from losing the disk. Sync `./backups` somewhere
else if that matters to you.

## Why `cp` is not a backup here

The obvious thing to do is copy the file, and it is the one thing that does not
work:

```bash
# Do not do this.
docker cp usagefoundry:/data/usagefoundry.db ./backup.db
```

The database runs in WAL mode, so the committed state is spread across three
files — `usagefoundry.db`, `usagefoundry.db-wal` and `usagefoundry.db-shm`. A
transaction is committed the moment it is in the `-wal`; it reaches the main file
only at a checkpoint, which may be minutes and hundreds of runs later.

So a copy of the main file alone is a database as it stood at the last
checkpoint. It opens cleanly. It passes `integrity_check`. It is simply missing
the newest work — which is the worst failure available, because there is nothing
about the file that says so. Measured against a live writer here, a `cp` taken at
the same instant as a snapshot held **25 runs where the snapshot held 386**, and
both files reported `ok`.

Copying all three files is worse, not better: they are read at three different
instants while runs write between them, so the `-wal` can reference pages the
main file does not have. That restores as a corrupt database, or as a
quietly inconsistent one.

`scripts/backup-db.mjs` uses SQLite's own answer, `VACUUM INTO`, which reads one
consistent snapshot under a read transaction and writes a fresh single-file
database — without blocking writers and without touching the source. The
connection it reads through is opened **read-only**, which is the guarantee
rather than the intent: this app is single-writer by design, and a second
process holding a writable handle is exactly what that design is about.

The snapshot is written under a temporary name and renamed into place only after
it passes `integrity_check`, so an interrupted backup leaves nothing that looks
complete. A backup that fails — a full disk is the usual way — deletes that file
and the `-journal` SQLite left beside it, because nothing else would: `--keep`
matches only a finished snapshot's name. One killed outright, by `SIGKILL` or a
container stopped mid-write, cannot clean up after itself, and leaves a
`usagefoundry-<timestamp>.db.partial` for you to delete.

## What a backup contains

The whole database: every table and every row of `usagefoundry.db` as it stood
at the instant of the snapshot — fifty-one tables in this version. Among them:

- **One credential, in plaintext: the local provider's bearer token.** If you
  signed this app in to a local model server, the token you gave it is the
  `token` column of the `local_provider` table, and every snapshot taken since
  carries a copy. It is the only credential this app keeps in its database.
- **Everything you and the agents wrote here:** every run's prompt and its whole
  event log — the agents' own output, which holds whatever they printed,
  including anything they read out of a file — the orchestrator chat's threads,
  proposals and questions, the taskboard and its comments, and your settings,
  templates, specialists, workflows and schedules.
- **Records about access:** sign-in session ids (handles, never the cookie or
  `UF_AUTH_TOKEN`), failed sign-in counts by source address, and the request
  log's method, path, status and source address for each API call.

## What is not in the backup

Deliberately, because it has other copies:

- **The agents' actual work.** It is committed to git branches in
  `.uf-worktrees` inside your workspace mount, which is a directory on your host.
- **Transcripts and the Claude and Codex sign-ins.** Transcripts and Claude
  Code's `.credentials.json` are in your `~/.claude`, also a host directory, and
  Codex's sign-in is in its own volume. The dashboard's usage figures are derived
  from the transcripts, so they survive independently of this database.
- **The secrets in your `.env`.** `UF_AUTH_TOKEN`, `ANTHROPIC_ADMIN_KEY`, the
  GitHub tokens and the webhook URL and secret are read from the environment and
  never written to the database.

One credential *is* in it, as listed above: the local provider's sign-in token.
`/backups` is not root-only the way `/data` is, so
[Who can read a backup](#who-can-read-a-backup) below and
[security.md](security.md#what-an-agent-can-still-reach) say who else can read
one.

What is *only* here is this app's own record: what ran, what it cost, and how it
was configured. Saved workflows and schedules in particular exist nowhere else —
not in git, not in a file — so losing the volume means rebuilding every graph and
every recurrence by hand.

## Who can read a backup

A snapshot is created mode 0600 — and so is the `.partial` it is written under,
from its first byte, along with the `-journal` SQLite writes beside it — and is
owned by the uid that ran the script. Both ways this repository runs the script
run it as **root**: `docker compose exec` takes the service's `user: "0:0"`, and
the updater's pre-update backup is `docker exec -u 0`. So a snapshot from either
is root-owned 0600, and an agent, which runs as `UF_UID`, cannot open it.

That is all 0600 buys. What it does not cover:

- **The directory is not root's.** `/backups` is your host's `./backups`, or
  `UF_BACKUP_DIR`, with whatever owner it has there — usually you, and your uid
  is also `UF_UID` by default. An agent that can write that directory can
  delete or rename a snapshot it cannot read, and can leave a file of its own
  there under a snapshot's name. `restore-db.mjs` checks that a file is a
  readable SQLite database holding this app's tables, not who made it, so
  restore only a file you know you took. On a stock install nothing else stands
  between an agent and `/backups`: the sandbox's read deny over it is the opt-in
  `UF_SANDBOX=1` ([Security](security.md)).
- **A snapshot written at the agents' uid is readable by every agent.** Run the
  script as `UF_UID` — `docker compose exec -u 1000 …`, or on the host as that
  user — and the file is that uid's, so 0600 keeps out no process running as
  it, which is every work cycle; the token above is then theirs to read.
- **Snapshots taken by an earlier version of this script are 0644**, readable
  by any uid that reaches the directory. `chmod 600 backups/usagefoundry-*.db` on the host
  narrows the ones you keep.
- **A copy keeps nothing of this.** Syncing `./backups` somewhere else carries
  the token with it, under whatever permissions the destination gives it.

## Looking inside a backup

The image carries `sqlite3`, so a file can be inspected before it is trusted:

```bash
docker compose exec usagefoundry sqlite3 /backups/usagefoundry-20260814T031500Z.db \
  "select count(*) from runs; select value from settings where key='weeklyCostLimit';"
```

Read-only questions against the live database are fine too. Anything that writes
to it while the app is running is not — that is the single-writer assumption the
folder claim rests on, and SQLite will not stop you.
