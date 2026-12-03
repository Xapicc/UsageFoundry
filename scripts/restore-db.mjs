#!/usr/bin/env node
// Put a backup taken by scripts/backup-db.mjs back in place.
//
// Four things this does that a `cp` back over the file does not, each of them
// the difference between a restore and a second incident:
//
//   1. It refuses while a server is live, and holds the data directory while
//      it swaps the database. The app holds the database open with its own
//      WAL; replacing the file underneath it leaves that process writing into
//      a stale write-ahead log, which is the one way to corrupt this database
//      rather than merely lose it. Liveness is decided the way
//      `src/lib/serverLock.ts` decides it — on the *age* of `server.lock`'s
//      heartbeat — because a restore runs in a *different container* from the
//      server, where a pid means nothing. And a check alone is one read with
//      seconds of copying after it, so the restore then writes `server.lock`
//      itself and beats it like a server until it is done, which is the claim
//      a server starting meanwhile asks about before it takes the directory.
//   2. It moves the existing database aside instead of deleting it, along with
//      its `-wal` and `-shm`. The sidecars are not tidiness: a leftover `-wal`
//      belongs to the database that was there before, and SQLite would apply it
//      to the restored file on the next open.
//   3. It checks the file is this app's database before anything is moved. A
//      restore is run under pressure, from a directory of similar-looking
//      files, and finding out afterwards is the expensive order to find out in.
//   4. It copies under a temporary name and renames into place, so a restore
//      that dies part-way leaves the database that was there rather than no
//      database at all. An empty data directory is not an outage: the next boot
//      creates a database, migrates it, and the app comes up green and empty.
//
// Usage:
//   node scripts/restore-db.mjs <backup file> [--db <path>]
//
//   --db <path>  Where to restore to. Defaults to $DATA_DIR/usagefoundry.db.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/** Mirrors `DATA_DIR` in src/lib/config.ts, which this script cannot import. */
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), ".data");

/**
 * How recent `server.lock`'s heartbeat has to be for its owner to count as
 * live: `STALE_MS` in src/lib/serverLock.ts, which derives it as
 * `GIT_SYNC_TIMEOUT_MS * 6`. Copied rather than imported because the runtime
 * image ships these scripts without `src/`, and held to the original by
 * `backupRestore.test.ts` so the copy cannot drift.
 *
 * This was a 2.5s observation — read the lock, sleep, read it again, and call
 * the owner dead unless the heartbeat had moved — and that premise is the
 * inverse of what a beat proves. A beat that *moves* proves life; one that does
 * not proves nothing, because the beat is a `setInterval` on the server's own
 * event loop and that loop is held for longer than any observation worth
 * waiting through: one `gitSync` is a `spawnSync` bounded by git's 20s ceiling,
 * an admission makes several back to back, and `Dockerfile`'s healthcheck is
 * timed under that same window for the same reason. So a live server inside one
 * was read as a corpse and its database renamed out from under its open
 * descriptors, after which it went on committing into an inode nothing would
 * open again — and this script printed success and exited 0. Age is the
 * question `lockVerdict` actually asks, and it is the one a blocked loop cannot
 * answer wrongly.
 */
const STALE_MS = 20_000 * 6;

/**
 * `HEARTBEAT_MS` and `OBSERVE_MS` from src/lib/serverLock.ts, copied for
 * `STALE_MS`'s reason and held to them by the same test. A server that finds a
 * fresh lock whose pid it cannot see alive watches it for `OBSERVE_MS` and
 * takes the directory unless it moved, so this script beats at the server's
 * own rate — well inside that window — for as long as it holds the claim.
 */
const HEARTBEAT_MS = 1_000;
const OBSERVE_MS = 4_000;

/**
 * How long the claim is held before anything is moved.
 *
 * `server.lock` is written by rename, not created exclusively, so a server
 * that read the directory as free in the same instant this script did can
 * still write its own claim over this one, or have this one written over
 * its. The first shows up as a lock that is not ours; the second makes that
 * server's next beat find a stranger's lock and stand down (`heartbeatVerdict`).
 * Two beats is long enough for either to have happened.
 */
const CLAIM_SETTLE_MS = HEARTBEAT_MS * 2;

/**
 * How long the claim is kept after the swap: one observation and a beat.
 *
 * A server whose pid namespace has no process at this script's pid reads the
 * claim as undecided and watches it rather than refusing at once. Released
 * the moment the swap was done, it would see the lock vanish, take the
 * directory, and run as its owner on whatever database it had already opened
 * — and the boot opens the database before it asks about the lock. Kept this
 * long, a server that started watching before the swap finds it still beating
 * and stays read-only instead.
 */
const CLAIM_HOLD_AFTER_SWAP_MS = OBSERVE_MS + HEARTBEAT_MS;

/** What `holder` says in a lock this script wrote, so a refusal can name it. */
const RESTORE_HOLDER = "restore-db.mjs";

/**
 * Tables every version of this schema has had. A file with neither is not this
 * app's database, whatever it is called.
 */
const REQUIRED_TABLES = ["runs", "settings"];

const SUMMARY_TABLES = [
  "runs",
  "run_events",
  "workflows",
  "workflow_schedules",
  "run_templates",
  "agents",
  "settings",
];

function fail(message) {
  console.error(`restore: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { source: null, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db") {
      args.db = argv[(i += 1)];
      if (!args.db) fail("--db needs a path");
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node scripts/restore-db.mjs <backup file> [--db <path>]");
      process.exit(0);
    } else if (arg.startsWith("-")) {
      fail(`unknown option ${arg}`);
    } else if (args.source === null) {
      args.source = arg;
    } else {
      fail(`unexpected argument ${arg}`);
    }
  }
  if (!args.source) fail("name the backup file to restore, e.g. /backups/usagefoundry-20260814T201530Z.db");
  return args;
}

function stamp(now) {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function readLock(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      typeof value?.heartbeatAt !== "number" ||
      typeof value?.ownerId !== "string" ||
      typeof value?.pid !== "number"
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/**
 * The live owner of `dataDir`, or `null` if nothing holds it.
 *
 * `lockVerdict` from src/lib/serverLock.ts, less the two questions a different
 * container cannot ask. Pids are unique within one namespace and meaningless
 * across them, so neither "is this lock our own pid" nor "is the owner's pid
 * alive" can be asked from here — which leaves the age, and collapses the two
 * verdicts those questions would have separated. Both refuse: `held` is an
 * owner known to be alive, and `observe` is *undecided*, which is not a licence
 * to replace a database. An absent or unreadable lock is nobody holding it,
 * which is `parseLock`'s reading of the same file.
 */
function lockOwner(dataDir, now) {
  const lock = readLock(path.join(dataDir, "server.lock"));
  if (!lock) return null;
  return now - lock.heartbeatAt > STALE_MS ? null : lock;
}

/** Why a live owner stops this restore, said so the operator knows what to stop. */
function refusal(owner, dataDir, now) {
  // A live server's beat stops for the length of a `gitSync` without the
  // server stopping, so the wait is named rather than left as a mystery: an
  // operator whose container is genuinely gone would otherwise read this as a
  // permanent refusal and reach for the `rm` that makes it one.
  const beat = Math.max(0, Math.round((now - owner.heartbeatAt) / 1000));
  const abandonedIn = Math.ceil((owner.heartbeatAt + STALE_MS - now) / 1000);
  if (owner.holder === RESTORE_HOLDER) {
    return (
      `another restore is running against ${dataDir} (pid ${owner.pid} in its ` +
      `own container, last beat ${beat}s ago). Let it finish and run this again ` +
      `if you still need to. If it was killed, its lock counts as abandoned ` +
      `${abandonedIn}s from now.`
    );
  }
  return (
    `a server is running against ${dataDir} (pid ${owner.pid} in its own ` +
    `container, last beat ${beat}s ago). Stop it first — \`docker compose ` +
    `stop\`, which releases the lock — and run this again. Restoring under ` +
    `a live server corrupts the database rather than replacing it. If that ` +
    `container is already gone, its lock counts as abandoned ` +
    `${abandonedIn}s from now.`
  );
}

/**
 * Take `server.lock` for this process and beat it until `release`.
 *
 * The server's own mechanism rather than a second one, because a server
 * starting while this runs asks that file and nothing else. The record is the
 * one `writeLock` writes less `hostname` and `bootId`, and leaving those two
 * out is deliberate. They are what lets a server claim a lock carrying its own
 * pid outright, as its predecessor's; a restore is never that, and with them a
 * server at this pid in another PID namespace on the same host — a nested one,
 * or a container sharing the host's name — would claim the directory mid-swap.
 * Without them `parseLock` reads the record as written elsewhere, an equal pid
 * is `observe`, and the beat makes that `held`. Otherwise it is the same
 * record, with this process's real pid: in the documented
 * invocation the restore is pid 1 of its own container, and a pid 1 exists in
 * every namespace, so a server reads the claim as a live owner and boots
 * read-only (`lockVerdict` answers `held`, and `heldByAnotherProcess` keeps its
 * migration off this database too). Where the pid is not alive in the
 * server's namespace the verdict is `observe`, and the beat is what keeps it
 * from becoming `claim`. `holder` is an extra field `parseLock` ignores.
 *
 * `onInterrupt` runs if a signal arrives while the claim is held, before the
 * claim is released and the process exits: Ctrl-C reaches pid 1 of a
 * container only through a handler, and a claim left behind by a restore
 * keeps every server that boots in the next `STALE_MS` read-only.
 */
function holdDataDir(dataDir, onInterrupt) {
  const lockFile = path.join(dataDir, "server.lock");
  const record = {
    pid: process.pid,
    ownerId: randomUUID(),
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    holder: RESTORE_HOLDER,
  };
  const tmp = `${lockFile}.${record.ownerId}.tmp`;
  const stamp = () => {
    record.heartbeatAt = Date.now();
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, lockFile);
  };

  // Why the claim stopped being ours, once it has.
  let lost = null;
  const timer = setInterval(() => {
    // `heartbeatVerdict`: a different ownerId is the only evidence the lock
    // changed hands, and an absent one is restamped.
    const held = readLock(lockFile);
    if (held && held.ownerId !== record.ownerId) {
      lost = `${held.holder === RESTORE_HOLDER ? "another restore" : "a server"} (pid ${held.pid}) took it`;
      clearInterval(timer);
      return;
    }
    try {
      stamp();
    } catch (err) {
      lost = `it could not be kept current: ${err.message}`;
      clearInterval(timer);
    }
  }, HEARTBEAT_MS);

  const release = () => {
    clearInterval(timer);
    process.off("exit", release);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, interrupted);
    try {
      if (readLock(lockFile)?.ownerId === record.ownerId) fs.unlinkSync(lockFile);
      fs.rmSync(tmp, { force: true });
    } catch {
      // Left behind, it is a stale lock in `STALE_MS`, which the refusal names.
    }
  };
  const interrupted = (signal) => {
    onInterrupt(signal);
    release();
    process.exit(130);
  };

  try {
    stamp();
  } catch (err) {
    clearInterval(timer);
    fs.rmSync(tmp, { force: true });
    throw new Error(`could not write ${lockFile}: ${err.message}`);
  }
  // On `exit` as well as on a signal, so a `fail()` anywhere below — which is
  // `process.exit(1)` — cannot leave the claim behind.
  process.on("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, interrupted);

  return {
    /** Null while the claim is ours, otherwise why it is not. */
    lostBecause() {
      if (lost) return lost;
      const held = readLock(lockFile);
      if (held?.ownerId === record.ownerId) return null;
      return held
        ? `${held.holder === RESTORE_HOLDER ? "another restore" : "a server"} (pid ${held.pid}) took it`
        : "the lock file disappeared";
    },
    release,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Remove a half-written copy, along with any sidecar inspecting it created.
 *
 * Best effort on purpose: the operator is already being told the restore
 * failed, and what matters is that none of this is at the path the app opens.
 */
function discardPartial(partial) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${partial}${ext}`, { force: true });
    } catch {
      // Nothing to do about it that the message this precedes does not say.
    }
  }
}

/** Throws unless the file is a readable SQLite database holding this schema. */
function inspect(file) {
  const db = new Database(file, { readonly: true });
  try {
    const rows = db.pragma("integrity_check");
    const verdict = rows[0]?.integrity_check;
    if (verdict !== "ok") {
      throw new Error(`integrity_check said: ${rows.map((r) => r.integrity_check).join("; ")}`);
    }
    const present = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name),
    );
    const missing = REQUIRED_TABLES.filter((t) => !present.has(t));
    if (missing.length) {
      throw new Error(
        `it has no ${missing.join(" or ")} table, so it is not a UsageFoundry database`,
      );
    }
    const parts = [];
    for (const table of SUMMARY_TABLES) {
      if (!present.has(table)) continue;
      const { n } = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get();
      parts.push(`${n.toLocaleString("en-GB")} ${table}`);
    }
    return { tables: present.size, parts };
  } finally {
    db.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const source = path.resolve(args.source);
  if (!fs.existsSync(source)) fail(`no such file: ${source}`);

  const target = path.resolve(args.db ?? path.join(DATA_DIR, "usagefoundry.db"));
  const dataDir = path.dirname(target);
  if (source === target) fail("the backup and the database are the same file");

  let summary;
  try {
    summary = inspect(source);
  } catch (err) {
    fail(`${source} cannot be restored: ${err.message}`);
  }

  // Asked here as well as when the claim is taken, so that a refusal costs
  // nothing rather than a copy of the whole backup first.
  const now = Date.now();
  const owner = lockOwner(dataDir, now);
  if (owner) fail(refusal(owner, dataDir, now));

  fs.mkdirSync(dataDir, { recursive: true });

  // Copied under a temporary name and renamed into place, `backup-db.mjs`'s
  // discipline in the other direction: the database that is there is not moved
  // until there is a whole, inspected copy to put in its place. A copy that
  // dies part-way — `ENOSPC` on the volume, or the container killed mid-restore
  // — then leaves the operator's database exactly where the app opens it,
  // rather than a data directory with no database in it at all, which the next
  // boot fills with a fresh empty one and comes up green.
  const partial = `${target}.partial`;
  try {
    fs.copyFileSync(source, partial);
  } catch (err) {
    discardPartial(partial);
    fail(`could not copy ${source} to ${partial}: ${err.message}. ${target} is untouched.`);
  }

  // Read it back through a fresh handle rather than trusting the copy, and
  // before anything is moved, so a copy that arrives unreadable costs nothing.
  let restored;
  try {
    restored = inspect(partial);
  } catch (err) {
    discardPartial(partial);
    fail(`the copy at ${partial} is not usable: ${err.message}. ${target} is untouched.`);
  }

  // Asked again now, because the copy took time: a server started during it
  // has claimed the directory since the first look and has the database open.
  const late = lockOwner(dataDir, Date.now());
  if (late) {
    discardPartial(partial);
    fail(`${refusal(late, dataDir, Date.now())} ${target} is untouched.`);
  }

  let swapped = false;
  let claim;
  try {
    claim = holdDataDir(dataDir, (signal) => {
      if (swapped) {
        console.error(`restore: ${signal} after ${target} was restored; the lock is released.`);
      } else {
        discardPartial(partial);
        console.error(`restore: ${signal} before anything was moved. ${target} is untouched.`);
      }
    });
  } catch (err) {
    discardPartial(partial);
    fail(`${err.message}. ${target} is untouched.`);
  }

  await sleep(CLAIM_SETTLE_MS);
  const lostBefore = claim.lostBecause();
  if (lostBefore) {
    discardPartial(partial);
    fail(
      `the claim on ${dataDir} was lost before anything was moved — ${lostBefore}. ` +
        `${target} is untouched. Stop whatever started against it and run this again.`,
    );
  }

  // The sidecars go with it. A `-wal` left behind belongs to the database being
  // superseded, and SQLite would replay it into the restored file.
  const moved = [];
  if (fs.existsSync(target)) {
    const suffix = `superseded-${stamp(new Date())}`;
    for (const ext of ["", "-wal", "-shm"]) {
      const from = `${target}${ext}`;
      if (!fs.existsSync(from)) continue;
      const to = `${target}${ext}.${suffix}`;
      fs.renameSync(from, to);
      moved.push({ from, to });
    }
  }

  try {
    fs.renameSync(partial, target);
  } catch (err) {
    discardPartial(partial);
    const stranded = [];
    for (const { from, to } of moved) {
      try {
        fs.renameSync(to, from);
      } catch {
        stranded.push(to);
      }
    }
    if (stranded.length) {
      // Said here because this is the only disclosure of those names there is,
      // and the success path below is no longer going to be reached.
      console.error(`restore: the database that was there could not be put back. It is here:`);
      for (const file of stranded) console.error(`  ${file}`);
    }
    fail(`could not move ${partial} into place: ${err.message}`);
  }

  swapped = true;

  // A backup that is itself in WAL mode leaves the inspection's `-shm` and
  // `-wal` behind under the temporary name. They hold nothing committed — the
  // source's own WAL was never copied — and the restored file makes its own on
  // the next open, so they are debris rather than sidecars.
  discardPartial(partial);

  await sleep(CLAIM_HOLD_AFTER_SWAP_MS);
  const lostAfter = claim.lostBecause();
  claim.release();

  console.log(`restored ${source}`);
  console.log(`      to ${target}`);
  console.log(`         ${restored.tables} tables · ${restored.parts.join(" · ")}`);
  if (moved.length) {
    console.log(`\nThe database that was there is kept, not deleted:`);
    for (const { to } of moved) console.log(`  ${to}`);
    console.log("Delete those once you are satisfied with the restore.");
  }
  if (lostAfter) {
    // After the swap there is nothing left to undo, so this is a warning: a
    // server that took the directory in that window may have opened the
    // database that is now superseded.
    console.error(
      `\nrestore: the claim on ${dataDir} was lost after the swap — ${lostAfter}. ` +
        "If a server started meanwhile, restart it so that it opens the restored database.",
    );
  }
  console.log("\nStart the app:\n  docker compose up -d");
}

await main();
