import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * What `register()` touches before it has been told whether it owns the data
 * directory.
 *
 * The lock's decision is pure and covered in `serverLock.test.ts`, and what a
 * refused process may do afterwards is `dataDirClaim.test.ts`. Neither reaches
 * the boot itself, which is where the gap was: `backfillTaskSignatures()` ran
 * above `claimDataDir()`, so `db()` opened `usagefoundry.db` and issued an
 * `UPDATE` over another server's rows *before* this process was told it was
 * read-only. The gate on the six boot reconcilers below it had never had a
 * reason to be the first thing in this function — the first writer had simply
 * not been behind it yet.
 *
 * Two consequences, and the second is the one that survives a restart. A
 * second server writes to the owner's database before it is refused. And a
 * server booted while `scripts/restore-db.mjs` holds the lock opens the
 * database *before* the restore renames it away, then reads the claim as
 * `held` and boots read-only — with its cached `__ufDb` connection pointing at
 * the superseded file for as long as it is up. Nothing throws and nothing is
 * visible in either: the read-only server simply answers from a file that no
 * longer exists on disk under that name.
 *
 * So the assertion is about the filesystem rather than about a call: after a
 * boot that is refused, the data directory holds the lock it was refused by and
 * nothing else. It fails before the fix — the backfill leaves a migrated
 * `usagefoundry.db` behind — and it fails for the restore case too, which is
 * the same missing open.
 *
 * Its own file, and the environment is set before anything is required, for the
 * reason every database-backed test here needs: `config.ts` fixes `DATA_DIR` at
 * module load, and a static import would be hoisted above it and run against
 * the operator's own database.
 *
 * The boot has to be the real `register()`. Every check this test makes is
 * about what a *function in that file* does in what *order*, and a test that
 * rebuilt the call sequence would pin its own copy of it and say nothing about
 * the app — the argument `dataDirClaim.test.ts` makes for not rebuilding the
 * reconcilers' `if`. What that costs is that the process under test is also
 * this one: `register()` installs the two signal handlers, and a second case in
 * this file could not boot again, because `__ufReconciled` and the lock state
 * are per-process by design.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-boot-held-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });
fs.mkdirSync(path.join(tmp, "workspace"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
// `register()` refuses to serve without a token, and exits rather than throwing
// — which would take this test process with it rather than failing a case.
process.env.UF_AUTH_TOKEN = "a".repeat(64);
// Belt and braces for the owned path, which this file never reaches: a path
// that cannot be executed rather than a real, billed CLI.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");
// What Next sets around the boot hook. Without it `register()` returns before
// doing anything at all and every assertion below passes trivially.
process.env.NEXT_RUNTIME = "nodejs";

// `require`, not `import`: imports are hoisted above the environment above.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "boot against the real database",
);

const { dataDirOwnership, parseLock } = require("./serverLock") as typeof import("./serverLock");
const { register } = require("../instrumentation") as typeof import("../instrumentation");

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A live process that is not ours, and not beating yet — `held`, not `observe`. */
const strangerLock = (): string =>
  JSON.stringify({
    pid: process.ppid,
    ownerId: "another-server",
    startedAt: Date.now() - 60_000,
    heartbeatAt: Date.now(),
  });

describe("a server booted against a data directory somebody else holds", () => {
  it("opens and writes nothing: the boot reaches the claim without touching the database", async () => {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(config.DATA_DIR, "server.lock"), strangerLock());

    await register();

    // That the boot got as far as the claim, and was refused there. Without
    // this the case below would pass on a boot that died on the way here.
    assert.equal(dataDirOwnership(), "held", "the claim has to have been asked and refused");
    assert.equal(
      parseLock(fs.readFileSync(path.join(config.DATA_DIR, "server.lock"), "utf8"))?.ownerId,
      "another-server",
      "the refused boot must not stamp its own claim over the owner's",
    );

    // The database was never opened. `db()` pins its connection on
    // `globalThis.__ufDb` the moment it returns, so both readings are asked:
    // the file is the restore case's (a connection to a file renamed away),
    // and the global is the one that says a connection exists without a query
    // having been issued against it.
    assert.equal(
      fs.existsSync(config.DB_PATH),
      false,
      "a boot refused by the lock must not create the database",
    );
    assert.equal(
      (globalThis as { __ufDb?: unknown }).__ufDb,
      undefined,
      "a boot refused by the lock must not open a database connection",
    );

    // And nothing else either: the refused boot wrote the lock it was refused
    // by and nothing at all. A `migrate()` that ran would leave `-wal` and
    // `-shm` beside the file above, and a reconciler that wrote without opening
    // would leave a row.
    assert.deepEqual(
      fs.readdirSync(config.DATA_DIR).sort(),
      ["server.lock"],
      "the only thing a refused boot may leave in the data directory is the lock",
    );
  });
});