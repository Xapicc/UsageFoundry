import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { fixtureBackup, lockMod, repoRoot, root, runScript } from "./backupRestoreHarness";

/**
 * `scripts/restore-db.mjs` against a data directory: the refusals that keep a
 * restore from turning into a second incident, and the swap itself. On
 * `backupRestoreHarness.ts`, split from `backupRestore.test.ts` so that these
 * cases run in a process of their own; that file's docblock says why both
 * scripts are driven for real.
 */
/**
 * A database standing in for the one a restore would replace, holding a row
 * nothing else writes so that its survival is a fact rather than an inference.
 */
function seedLiveDatabase(target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const live = new Database(target);
  live.exec("CREATE TABLE runs (id TEXT PRIMARY KEY); CREATE TABLE settings (key TEXT PRIMARY KEY)");
  live.prepare("INSERT INTO runs VALUES ('the-live-one')").run();
  live.close();
}

/** Whether `target` is still the database `seedLiveDatabase` wrote. */
function stillTheLiveDatabase(target: string): boolean {
  const db = new Database(target, { readonly: true });
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM runs WHERE id = 'the-live-one'")
      .get() as { n: number };
    return row.n === 1;
  } finally {
    db.close();
  }
}

function kernelBootId(): string | null {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return null;
  }
}

/** `server.lock` as `serverLock.ts` writes it, stamped once and left alone. */
function writeLock(dir: string, heartbeatAt: number): void {
  fs.writeFileSync(
    path.join(dir, "server.lock"),
    JSON.stringify({
      pid: process.pid,
      ownerId: "test-owner",
      startedAt: heartbeatAt - 60_000,
      heartbeatAt,
      hostname: os.hostname(),
      bootId: kernelBootId(),
    }),
  );
}

// Concurrent because most cases wait out the restore's seven-second claim in a
// child process, which costs no CPU. Each case owns a directory under `root`
// of its own and reads only `fixtureBackup`, which nothing assigns after `before`.
describe("restoring", { concurrency: true }, () => {
  it("refuses while a server still holds the data directory", async () => {
    const target = path.join(root, "live", "usagefoundry.db");
    fs.mkdirSync(path.dirname(target), { recursive: true });

    // `serverLock.ts`'s heartbeat, from outside the process that writes it —
    // which is what a restore in its own container can see of a live server.
    const lock = path.join(path.dirname(target), "server.lock");
    const write = () =>
      fs.writeFileSync(
        lock,
        JSON.stringify({
          pid: process.pid,
          ownerId: "test-owner",
          startedAt: Date.now(),
          heartbeatAt: Date.now(),
        }),
      );
    write();
    const beat = setInterval(write, 500);

    try {
      const restore = await runScript("restore-db.mjs", [fixtureBackup, "--db", target]);
      assert.equal(restore.code, 1);
      assert.match(restore.stderr, /a server is running/);
      assert.equal(fs.existsSync(target), false, "it restored anyway");
    } finally {
      clearInterval(beat);
    }
  });

  it("refuses while the owner's event loop is blocked and the beat has stopped", async () => {
    const dir = path.join(root, "blocked");
    const target = path.join(dir, "usagefoundry.db");
    seedLiveDatabase(target);

    // The case above with its one moving part taken away. A server inside
    // `gitSync` — a `spawnSync` bounded by git's own 20s ceiling, several of
    // them back to back on the admission path — cannot fire the `setInterval`
    // that beats this lock, so the file stops moving while the process is
    // perfectly healthy, holds the database open and goes on writing its WAL.
    // Watching for a beat read that as a corpse: the live database was renamed
    // aside, the backup put in its place, and everything the server committed
    // from that moment went into an inode nothing would ever open again — with
    // a success message and an exit status of 0.
    writeLock(dir, Date.now());

    const restore = await runScript("restore-db.mjs", [fixtureBackup, "--db", target]);
    assert.equal(restore.code, 1);
    assert.match(restore.stderr, /a server is running/);
    // The pid is the only thing in that sentence naming *which* process, and it
    // is what an operator checks before concluding the refusal is wrong.
    assert.match(restore.stderr, new RegExp(`pid ${process.pid}\\b`));
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes(".superseded-")),
      [],
      "the live database was moved aside",
    );
    assert.ok(stillTheLiveDatabase(target), "the live database was replaced");
  });

  it("proceeds against a lock nothing has beaten for longer than STALE_MS", async () => {
    const dir = path.join(root, "abandoned");
    const target = path.join(dir, "usagefoundry.db");
    seedLiveDatabase(target);

    // The control, and half of the case above: a refusal keyed on a lock being
    // *present* rather than on its age passes every assertion up there and
    // refuses every restore after a killed container, which is the state an
    // operator reaches for this script in. The app itself stops honouring this
    // lock at the same boundary — `lockVerdict` answers `claim` past it.
    writeLock(dir, Date.now() - lockMod.STALE_MS - 60_000);

    const restore = await runScript("restore-db.mjs", [fixtureBackup, "--db", target]);
    assert.equal(restore.code, 0, restore.stderr);
    assert.equal(stillTheLiveDatabase(target), false, "it refused the restore");
  });

  it("holds its copy of STALE_MS to the number serverLock.ts derives", () => {
    // The script cannot import it — the runtime image ships `scripts/` without
    // `src/` — so the number is a copy, and a copy drifts silently in both
    // directions: a restore refused against a directory nothing holds, or one
    // that replaces a database under a server this app still calls its owner.
    // `deployment.test.ts`'s grounds, one pair of files over.
    const source = fs.readFileSync(path.join(repoRoot(), "scripts", "restore-db.mjs"), "utf8");
    const declared = /^const STALE_MS = ([\d_]+) \* (\d+);$/m.exec(source);
    assert.ok(declared, "restore-db.mjs no longer declares STALE_MS where this test can read it");
    assert.equal(
      Number(declared[1].replace(/_/g, "")) * Number(declared[2]),
      lockMod.STALE_MS,
      "the restore script and serverLock.ts disagree about when a lock is stale",
    );
  });

  it("holds its copies of HEARTBEAT_MS and OBSERVE_MS to serverLock.ts's", () => {
    // The restore beats `server.lock` at the server's rate and keeps it for an
    // observation after the swap, so both numbers are copies for `STALE_MS`'s
    // reason, and a beat slower than a starting server's observation reads to
    // that server as nobody holding the directory.
    const source = fs.readFileSync(path.join(repoRoot(), "scripts", "restore-db.mjs"), "utf8");
    for (const [name, expected] of [
      ["HEARTBEAT_MS", lockMod.HEARTBEAT_MS],
      ["OBSERVE_MS", lockMod.OBSERVE_MS],
    ] as const) {
      const declared = new RegExp(`^const ${name} = ([\\d_]+);$`, "m").exec(source);
      assert.ok(declared, `restore-db.mjs no longer declares ${name} where this test can read it`);
      assert.equal(Number(declared[1].replace(/_/g, "")), expected, `${name} has drifted from serverLock.ts`);
    }
  });

  it("holds server.lock as a server would while it swaps the database", async () => {
    const dir = path.join(root, "claimed");
    const target = path.join(dir, "usagefoundry.db");
    seedLiveDatabase(target);
    const lockFile = path.join(dir, "server.lock");
    const liveInode = fs.statSync(target).ino;

    // The race this closes: the restore decided "nobody holds it" from one read
    // and then spent seconds copying and swapping, so a server started in that
    // time found no lock, claimed the directory, opened the database — and had
    // it renamed out from under it. Watched from outside, as a starting server
    // sees it: the lock file and the database's inode, sampled until the
    // restore exits.
    let finished = false;
    const run = runScript("restore-db.mjs", [fixtureBackup, "--db", target]).then((r) => {
      finished = true;
      return r;
    });
    const samples: { at: number; lock: ReturnType<typeof lockMod.parseLock> }[] = [];
    let swappedAt: number | null = null;
    while (!finished) {
      const at = Date.now();
      let raw: string | null = null;
      try {
        raw = fs.readFileSync(lockFile, "utf8");
      } catch {
        // Not there.
      }
      samples.push({ at, lock: raw === null ? null : lockMod.parseLock(raw) });
      try {
        if (swappedAt === null && fs.statSync(target).ino !== liveInode) swappedAt = at;
      } catch {
        // Between the two renames.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = await run;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stillTheLiveDatabase(target), false, "it did not restore");
    assert.ok(swappedAt !== null, "the swap was never seen");

    const held = samples.filter((s) => s.lock !== null);
    assert.ok(held.length > 0, "the restore never wrote server.lock");
    assert.ok(
      held.some((s) => s.at < swappedAt!),
      "the claim was not taken before the database was moved",
    );
    // A server starting on this machine, named as `writeLock` names it. Its
    // identity is the one an equal pid is compared against, so asking with it
    // is what makes the equal-pid case below a real question.
    const thisMachine = { hostname: os.hostname(), bootId: kernelBootId() };
    for (const { at, lock } of held) {
      // A starting server's first question, whether or not it can see the
      // restore's pid, and whether or not its own pid is the restore's: never
      // `claim` while the restore holds the lock. The equal pid is the restore
      // run through the image's entrypoint, or in a nested PID namespace on
      // this host; it holds only because the record carries no hostname or
      // bootId, so a record that gained them, to match `writeLock`, fails here.
      for (const pid of [process.pid, lock!.pid]) {
        for (const ownerAlive of [true, false]) {
          assert.notEqual(
            lockMod.lockVerdict(lock, { pid, now: at, ...thisMachine }, ownerAlive),
            "claim",
            `a server at pid ${pid} starting ${at - samples[0].at}ms in would have taken the directory`,
          );
        }
      }
    }
    // Its second, for a server that could not see the pid and watched for
    // OBSERVE_MS from the moment of the swap: the lock must still be there and
    // have moved, or that server takes the directory with whatever database it
    // opened before asking.
    const atSwap = held.filter((s) => s.at <= swappedAt!).at(-1);
    const afterWatch = held.find((s) => s.at >= swappedAt! + lockMod.OBSERVE_MS);
    assert.ok(atSwap && afterWatch, "the claim was released within OBSERVE_MS of the swap");
    assert.ok(lockMod.stillBeating(atSwap.lock!, afterWatch.lock), "the claim stopped beating");
    assert.equal(fs.existsSync(lockFile), false, "the claim was left behind");
  });

  it("moves nothing when a server takes the directory during its claim", async () => {
    const dir = path.join(root, "contested");
    const target = path.join(dir, "usagefoundry.db");
    seedLiveDatabase(target);
    const lockFile = path.join(dir, "server.lock");

    // `server.lock` is written by rename, not created exclusively, so a server
    // that read the directory as free in the same instant can write its claim
    // over the restore's. Stood in for by overwriting the restore's lock the
    // moment it appears and beating it from then on, as that server would.
    const serverLock = () => {
      const tmp = `${lockFile}.test.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ pid: process.pid, ownerId: "a-server", startedAt: Date.now(), heartbeatAt: Date.now() }),
      );
      fs.renameSync(tmp, lockFile);
    };
    let finished = false;
    const run = runScript("restore-db.mjs", [fixtureBackup, "--db", target]).then((r) => {
      finished = true;
      return r;
    });
    let beat: NodeJS.Timeout | undefined;
    while (!finished && beat === undefined) {
      if (fs.existsSync(lockFile)) {
        serverLock();
        beat = setInterval(serverLock, 500);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const result = await run;
    clearInterval(beat);

    assert.ok(beat !== undefined, "the restore never wrote server.lock");
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /lost before anything was moved/);
    assert.match(result.stderr, new RegExp(`a server \\(pid ${process.pid}\\) took it`));
    assert.ok(stillTheLiveDatabase(target), "the live database was replaced");
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => /\.partial|\.superseded-|\.tmp$/.test(name)),
      [],
      "a copy, a moved-aside database or a lock temp file was left behind",
    );
    assert.equal(
      lockMod.parseLock(fs.readFileSync(lockFile, "utf8"))?.ownerId,
      "a-server",
      "the restore deleted or overwrote the server's lock",
    );
  });

  it("keeps the database it replaces, and its sidecar files with it", async () => {
    const dir = path.join(root, "existing");
    const target = path.join(dir, "usagefoundry.db");
    fs.mkdirSync(dir, { recursive: true });
    const old = new Database(target);
    old.pragma("journal_mode = WAL");
    old.exec("CREATE TABLE runs (id TEXT PRIMARY KEY); CREATE TABLE settings (key TEXT PRIMARY KEY)");
    old.prepare("INSERT INTO runs VALUES ('the-old-one')").run();
    old.close();
    // A `-wal` from the database being replaced. Left in place, SQLite would
    // replay it into the restored file on the next open.
    fs.writeFileSync(`${target}-wal`, "stale wal");

    const restore = await runScript("restore-db.mjs", [fixtureBackup, "--db", target]);
    assert.equal(restore.code, 0, restore.stderr);

    const kept = fs.readdirSync(dir).filter((name) => name.includes(".superseded-"));
    assert.equal(kept.length, 2, `expected the database and its -wal to be kept, got ${kept}`);
    assert.equal(fs.existsSync(`${target}-wal`), false, "the superseded -wal is still in place");

    const restored = new Database(target, { readonly: true });
    try {
      assert.equal(
        (restored.prepare("SELECT count(*) AS n FROM runs WHERE id = 'the-old-one'").get() as {
          n: number;
        }).n,
        0,
        "the old database is still there",
      );
    } finally {
      restored.close();
    }
  });

  it("leaves the database that was there when the copy dies part-way", async () => {
    const dir = path.join(root, "interrupted");
    const target = path.join(dir, "usagefoundry.db");
    fs.mkdirSync(dir, { recursive: true });
    const live = new Database(target);
    live.exec("CREATE TABLE runs (id TEXT PRIMARY KEY); CREATE TABLE settings (key TEXT PRIMARY KEY)");
    live.prepare("INSERT INTO runs VALUES ('the-operators-data')").run();
    live.close();

    // A limit that lands part of the way through the copy under *either*
    // spelling of a block, because the two shells that run `ulimit -f` here
    // disagree about it: `dash`, which is `/bin/sh` on the image, counts 512
    // bytes, and `bash`, which is `/bin/sh` on macOS, counts 1024 unless
    // `POSIXLY_CORRECT` is set. Measured 2026-09-12 against a 90,112-byte
    // fixture: `/2/512` is 88 blocks, which is 44 KB to `dash` and the whole
    // file to `bash` — so this case passed on Linux and, on macOS, watched a
    // restore succeed and asserted nothing. Dividing by the larger unit caps
    // the copy at half the file where a block is 1024 bytes and a quarter of
    // it where a block is 512, and both are part-way.
    const size = fs.statSync(fixtureBackup).size;
    const blocks = Math.floor(size / 2 / 1024);
    assert.ok(blocks > 0, `the fixture backup is too small to truncate: ${size} bytes`);

    const restore = await runScript("restore-db.mjs", [fixtureBackup, "--db", target], {
      fileLimitBlocks: blocks,
    });

    assert.equal(restore.code, 1);
    // The one that fails against an unguarded copy: with the database moved
    // aside first, this directory held nothing but a `.superseded-` file whose
    // name was never printed, and the next boot created a fresh empty database
    // here and came up green.
    assert.ok(fs.existsSync(target), `the database is gone: ${restore.stderr}`);
    const kept = new Database(target, { readonly: true });
    try {
      assert.equal(
        (kept.prepare("SELECT count(*) AS n FROM runs WHERE id = 'the-operators-data'").get() as {
          n: number;
        }).n,
        1,
        "the database is at its own path but the rows that were in it are not",
      );
    } finally {
      kept.close();
    }
    // Says the failure was reported as one rather than thrown, and that what it
    // told the operator about their data is true.
    assert.match(restore.stderr, /untouched/);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes(".partial") || name.includes(".superseded-")),
      [],
      "a half-written copy or a moved-aside database was left behind",
    );
  });

  it("refuses a file that is not this app's database", async () => {
    const stranger = path.join(root, "stranger.db");
    const other = new Database(stranger);
    other.exec("CREATE TABLE notes (body TEXT)");
    other.close();

    const restore = await runScript("restore-db.mjs", [
      stranger,
      "--db",
      path.join(root, "stranger-target", "usagefoundry.db"),
    ]);
    assert.equal(restore.code, 1);
    assert.match(restore.stderr, /not a UsageFoundry database/);
  });
});
