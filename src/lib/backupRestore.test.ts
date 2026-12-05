import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import {
  backupDir,
  dataDir,
  insertRun,
  newestBackup,
  root,
  runScript,
} from "./backupRestoreHarness";

/**
 * Covers the two shipped scripts that copy this database and put it back.
 *
 * It is neither a pure function nor a rendering, and it earns its place the way
 * `deployment.test.ts` does — on a failure that is silent, expensive and
 * invisible to everything else here. The database is opened in WAL mode, so the
 * committed state is spread across three files and the backup an operator
 * reaches for first — `docker cp` of `usagefoundry.db`, or a `tar` of `/data` —
 * omits every transaction since the last checkpoint. The restored file opens
 * cleanly, passes `integrity_check`, and is simply missing the newest runs.
 * There is no assertion available anywhere else in this repository that tells
 * that apart from a good backup, and nobody looks at a backup until the day the
 * volume is gone.
 *
 * So the subject is the real database and the real scripts, driven as an
 * operator drives them: a snapshot taken while another connection holds a write
 * transaction open, restored into a directory standing in for a fresh volume,
 * and compared table by table against the source once it is quiesced. The four
 * refusals beside it are the ones that turn a restore into a second incident —
 * restoring under a live server, whether or not its heartbeat is still moving
 * (which corrupts rather than replaces), losing the database that was there,
 * restoring some other SQLite file, and a prune that deletes the wrong thing.
 *
 * `DATA_DIR` is set before the first import for `chatTurn.test.ts`'s reason:
 * `config.ts` reads it at module load, and this file needs the real `migrate()`
 * so the schema it round-trips is the shipped one rather than a hand-written
 * imitation of it. `node --test` gives each file its own process; the assertion
 * in `before` is what makes a change to that fail loudly instead of backing up
 * the developer's own database.
 */
/** Every table and index, plus how many rows each table holds. */
interface Shape {
  schema: string[];
  counts: Record<string, number>;
}

function shapeOf(file: string): Shape {
  const db = new Database(file, { readonly: true });
  try {
    const objects = db
      .prepare(
        "SELECT type, name, COALESCE(sql, '') AS sql FROM sqlite_master" +
          " WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as { type: string; name: string; sql: string }[];
    const counts: Record<string, number> = {};
    for (const object of objects) {
      if (object.type !== "table") continue;
      const row = db.prepare(`SELECT count(*) AS n FROM "${object.name}"`).get() as { n: number };
      counts[object.name] = row.n;
    }
    return {
      schema: objects.map((o) => `${o.type} ${o.name} ${o.sql.replace(/\s+/g, " ").trim()}`),
      counts,
    };
  } finally {
    db.close();
  }
}

describe("a backup taken while the database is being written", () => {
  it("round-trips the whole schema and every committed row", async () => {
    // Committed a moment before the snapshot and never checkpointed, so it is
    // in the WAL and nowhere else: this is the row a `docker cp` of the main
    // file loses while reporting success.
    insertRun("run-committed-just-before");

    // A second connection holding an open write transaction: the writer this
    // app's own runs are, at the instant a scheduled backup fires. Its rows are
    // never committed, so a snapshot that contains them is not a snapshot of
    // any state that ever existed. It is opened after the row above because
    // SQLite has one writer at a time — with this transaction open, the app's
    // own connection could not commit anything either.
    const writer = new Database(path.join(dataDir, "usagefoundry.db"));
    writer.exec("BEGIN IMMEDIATE");
    const uncommitted = writer.prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at)
       VALUES (?, '/w', 'never committed', 'running', '{}', 1, 0, ?)`,
    );
    for (let i = 0; i < 10; i += 1) uncommitted.run(`uncommitted-${i}`, Date.now());

    const backup = await runScript("backup-db.mjs", [backupDir]);
    assert.equal(backup.code, 0, `backup failed: ${backup.stderr}`);

    writer.exec("ROLLBACK");
    writer.close();

    // The reference: the source database with nothing writing to it.
    const reference = shapeOf(path.join(dataDir, "usagefoundry.db"));

    // A directory that has never held a database, standing in for the fresh
    // volume `docker compose down -v` leaves behind.
    const freshDir = path.join(root, "fresh");
    const restore = await runScript("restore-db.mjs", [
      newestBackup(backupDir),
      "--db",
      path.join(freshDir, "usagefoundry.db"),
    ]);
    assert.equal(restore.code, 0, `restore failed: ${restore.stderr}`);

    const restored = shapeOf(path.join(freshDir, "usagefoundry.db"));
    assert.deepEqual(restored.schema, reference.schema);
    assert.deepEqual(restored.counts, reference.counts);
    assert.ok(reference.counts.runs > 40, "the seeded rows are missing from the reference");

    const check = new Database(path.join(freshDir, "usagefoundry.db"), { readonly: true });
    try {
      assert.equal(
        (check.prepare("SELECT count(*) AS n FROM runs WHERE id = ?").get(
          "run-committed-just-before",
        ) as { n: number }).n,
        1,
        "the run committed a moment before the snapshot is not in it",
      );
      assert.equal(
        (check.prepare("SELECT count(*) AS n FROM runs WHERE id LIKE 'uncommitted-%'").get() as {
          n: number;
        }).n,
        0,
        "the snapshot contains rows from a transaction that never committed",
      );
    } finally {
      check.close();
    }
  });
});

/**
 * A database big enough that a 512 KB `ulimit -f` lands part-way through a
 * snapshot of it, which is what the failure case below needs. It used to be the
 * reason the mode case could poll for the `.partial` — 18 MB writes in about
 * 50 ms, measured 2026-12-03, against a directory listing that comes round every
 * few microseconds — and that case reads the mode inside the child instead.
 */
function ballastDatabase(file: string): void {
  const db = new Database(file);
  db.exec(
    "CREATE TABLE runs (id TEXT PRIMARY KEY); CREATE TABLE settings (key TEXT PRIMARY KEY);" +
      " CREATE TABLE ballast (b BLOB);" +
      " WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)" +
      " INSERT INTO ballast SELECT randomblob(4096) FROM n",
  );
  db.close();
}

/**
 * The modes `backupPartialModeHook.ts` recorded for one instant, in the order it
 * read them. Empty when the hook recorded nothing at all, which is a failure of
 * the case rather than a mode nobody saw.
 */
function recordedModes(marker: string, instant: string): string[] {
  if (!fs.existsSync(marker)) return [];
  return fs
    .readFileSync(marker, "utf8")
    .split("\n")
    .filter((line) => line.startsWith(`${instant} `))
    .map((line) => line.split(" ")[1]);
}

describe("what a backup leaves on disk", () => {
  it("makes the snapshot 0600 from the first byte of its .partial on", async () => {
    // A snapshot is the whole database — the local provider's plaintext token
    // with it — written outside the 0700 `/data`. SQLite creating it gave it
    // 0644 under the usual umask, and a chmod once it was done would leave the
    // `.partial` that wide for the whole write.
    //
    // So the mode is read from inside the child rather than by listing the
    // directory from here while the child writes. The listing was a race: the
    // `.partial` lives only as long as the write takes, and a test process that
    // gets no time on the CPU between the write and the rename sees no
    // `.partial` at all and fails on an assertion about a file that was always
    // there. The rename the hook reads is the last instant the finished
    // snapshot's mode can be read; the case below covers the write itself, which
    // no instant here can see.
    const dir = path.join(root, "private");
    fs.mkdirSync(dir, { recursive: true });
    const recorded = path.join(root, "partial-modes.txt");

    // No ballast: the mode is read at the rename, so how long the write takes is
    // not what this case depends on. The failure case below still needs one.
    const result = await runScript("backup-db.mjs", [dir], {
      // Not optional. SQLite creates a file 0644 less the umask, so under a
      // stricter inherited one a script that dropped `createPrivate` and narrowed
      // the mode with a `chmod` after a successful write would read 0600 here as
      // well as in the failure case, and both cases would pass on it.
      umask: "022",
      partialModes: recorded,
    });
    assert.equal(result.code, 0, result.stderr);

    const modes = recordedModes(recorded, "renamed");
    assert.ok(modes.length > 0, `the hook read no mode for the snapshot it renamed: ${result.stdout}`);
    assert.deepEqual(modes, ["600"], "the .partial existed with a wider mode");
    assert.equal((fs.statSync(newestBackup(dir)).mode & 0o777).toString(8), "600");
  });

  it("deletes its .partial when the write fails part-way", async () => {
    // A full disk is the usual night this happens on, and the leftover's name
    // is not one `--keep` matches, so nothing ever removed it: each failure
    // added another copy of the whole database to the directory.
    //
    // The modes it records on the way out are the case above's other half: the
    // partial here still holds every byte SQLite wrote before the failure, so
    // what the hook reads at the discard is the mode the write itself ran under.
    // A script that let SQLite create the file and narrowed it only after a
    // successful write — the fix this pair exists to refuse — reads 0600 at the
    // rename and never reaches its chmod on this path.
    const source = path.join(root, "ballast-for-failure.db");
    ballastDatabase(source);
    const dir = path.join(root, "failed");
    fs.mkdirSync(dir, { recursive: true });
    const recorded = path.join(root, "discarded-modes.txt");

    // 1024 blocks is 512 KB under `dash` and 1 MB under `bash` — part-way
    // through an 18 MB snapshot under either spelling of a block (see the
    // interrupted-restore case for why both matter).
    //
    // The same `umask 022` as the case above, for the same reason: this is the
    // reading that sees a mode narrowed only after a successful write, and the
    // umask is what decides the mode SQLite's own `open` gives the partial.
    const backup = await runScript("backup-db.mjs", [dir, "--db", source], {
      fileLimitBlocks: 1024,
      umask: "022",
      partialModes: recorded,
    });

    assert.equal(backup.code, 1);
    assert.match(backup.stderr, /could not be written/);
    assert.match(backup.stderr, /has been deleted/);
    assert.deepEqual(fs.readdirSync(dir), [], "the failed backup left a file behind");

    const modes = recordedModes(recorded, "discarded");
    assert.ok(modes.length > 0, `the hook read no mode for the files the failed write left: ${backup.stderr}`);
    assert.deepEqual(
      [...new Set(modes)],
      ["600"],
      "the part-written snapshot, and the journal beside it, were readable by others",
    );
  });
});

describe("pruning", () => {
  it("keeps the newest N of its own files and touches nothing else", async () => {
    const dir = path.join(root, "pruned");
    fs.mkdirSync(dir, { recursive: true });
    // Two older backups and one file that is not ours. The names carry the
    // ordering, which is why the timestamp is written the way it is.
    for (const name of ["usagefoundry-20200101T000000Z.db", "usagefoundry-20200102T000000Z.db"]) {
      fs.writeFileSync(path.join(dir, name), "older");
    }
    fs.writeFileSync(path.join(dir, "keep-me.db"), "not ours");

    const backup = await runScript("backup-db.mjs", [dir, "--keep", "2"]);
    assert.equal(backup.code, 0, backup.stderr);

    const left = fs.readdirSync(dir).sort();
    assert.deepEqual(left, [
      "keep-me.db",
      "usagefoundry-20200102T000000Z.db",
      path.basename(newestBackup(dir)),
    ].sort());
  });

  it("refuses to overwrite a backup that already exists", async () => {
    const named = path.join(root, "explicit.db");
    const first = await runScript("backup-db.mjs", [named]);
    assert.equal(first.code, 0, first.stderr);
    const again = await runScript("backup-db.mjs", [named]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  });
});
