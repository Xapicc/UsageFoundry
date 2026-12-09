import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, before } from "node:test";
import Database from "better-sqlite3";

/**
 * What `backupRestore.test.ts` and `restoreDb.test.ts` drive the shipped
 * backup and restore scripts on: the real `migrate()` in a `DATA_DIR` set
 * before the first import, built by the `before` that importing this module
 * registers in the importing file's process.
 *
 * One harness under two files because `node --test` runs a file's top-level
 * tests one after another and up to one file per core at once: as one file
 * these took 32 s (measured 2026-12-04).
 */
export let root: string;
export let dataDir: string;
export let backupDir: string;
/**
 * One backup taken in `before`, for the cases that are about restoring rather
 * than about taking one. `node --test` runs the suites in this file
 * concurrently, so a test that read another suite's output directory would be
 * depending on an order nothing guarantees.
 */
export let fixtureBackup: string;
let dbMod: typeof import("./db");
/** For the one number `restore-db.mjs` has to keep a copy of. */
export let lockMod: typeof import("./serverLock");

export function repoRoot(): string {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const parent = path.dirname(dir);
    assert.notEqual(parent, dir, `no package.json above ${__dirname}`);
    dir = parent;
  }
  return dir;
}

interface ScriptRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawned rather than run in-process, and asynchronously rather than with
 * `spawnSync`: these ship as executables an operator runs, and the live-server
 * case below needs the event loop free to keep a heartbeat going while the
 * child watches for one.
 *
 * `fileLimitBlocks` is how the interrupted-restore case makes a copy fail part
 * of the way through. Node exposes no `setrlimit`, so the limit is set by a
 * shell between the fork and the exec; the script and its arguments are passed
 * as positional parameters rather than interpolated into the command, since
 * they are `mkdtemp` paths. `ulimit -f` raises `EFBIG` where a full volume
 * raises `ENOSPC`, which is the same unhandled throw out of the same call.
 * `umask` goes through the same shell, so a case about file modes starts from
 * the usual 022 rather than whatever this process inherited.
 *
 * `partialModes` names a file the child appends the mode of every `*partial*` file
 * it touches at an instant the script guarantees — the rename that moves a
 * finished snapshot into place, and the discard of a write that failed part-way —
 * read by `backupPartialModeHook.ts` and `--require`d in ahead of the script. It
 * is here rather than a poll of the directory from this side because the
 * `.partial` exists only while the snapshot is being written: the child can finish
 * before a parent that is busy lists it, and a mode that was wrong for the whole
 * write then reads as a mode nobody ever saw.
 *
 * `takeClaimAs` has a server with that pid write its claim over the restore's on
 * the turn after the restore's lands, from inside the child, by
 * `restoreClaimTakeoverHook.ts`; that file says why not from here.
 */
export function runScript(
  script: string,
  args: string[],
  opts: { fileLimitBlocks?: number; umask?: string; partialModes?: string; takeClaimAs?: number } = {},
): Promise<ScriptRun> {
  let file = process.execPath;
  let argv = [path.join(repoRoot(), "scripts", script), ...args];
  if (opts.partialModes !== undefined) {
    argv = ["--require", path.join(__dirname, "backupPartialModeHook.js"), ...argv];
  }
  if (opts.takeClaimAs !== undefined) {
    argv = ["--require", path.join(__dirname, "restoreClaimTakeoverHook.js"), ...argv];
  }
  const steps: string[] = [];
  const params: string[] = [];
  if (opts.umask !== undefined) {
    steps.push('umask "$1"; shift');
    params.push(opts.umask);
  }
  if (opts.fileLimitBlocks !== undefined) {
    steps.push('ulimit -f "$1"; shift');
    params.push(String(opts.fileLimitBlocks));
  }
  if (steps.length > 0) {
    argv = ["-c", `${steps.join("; ")}; exec "$@"`, "sh", ...params, file, ...argv];
    file = "/bin/sh";
  }
  return new Promise((resolve) => {
    const child = spawn(file, argv, {
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        ...(opts.partialModes === undefined ? {} : { UF_PARTIAL_MODE_MARKER: opts.partialModes }),
        ...(opts.takeClaimAs === undefined ? {} : { UF_TAKE_CLAIM_AS_PID: String(opts.takeClaimAs) }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    // `close`, not `exit`: `exit` can fire before the pipes are drained, and a
    // starved parent then reads back an empty stderr (measured 3 of 1,200
    // children on a loaded machine, none with `close`).
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** One run row, with only the columns the schema insists on. */
export function insertRun(id: string): void {
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at)
       VALUES (?, ?, ?, 'completed', '{"maxIterations":1,"permissionMode":"acceptEdits"}', 1, 1, ?)`,
    )
    .run(id, path.join(root, "workspace"), `task for ${id}`, Date.now());
}

/** The newest file the backup script wrote into `dir`. */
export function newestBackup(dir: string): string {
  const names = fs
    .readdirSync(dir)
    .filter((name) => /^usagefoundry-\d{8}T\d{6}Z\.db$/.test(name))
    .sort();
  assert.ok(names.length > 0, `no backup was written into ${dir}`);
  return path.join(dir, names[names.length - 1]);
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-backup-"));
  dataDir = path.join(root, "data");
  backupDir = path.join(root, "backups");
  process.env.DATA_DIR = dataDir;
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, "workspace");
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    dataDir,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );

  dbMod = await import("./db");
  lockMod = await import("./serverLock");

  // Enough rows that a snapshot missing the tail of them is unmistakable.
  for (let i = 0; i < 40; i += 1) insertRun(`run-${String(i).padStart(3, "0")}`);
  const event = dbMod
    .db()
    .prepare("INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, 'log', '{}')");
  for (let i = 0; i < 200; i += 1) event.run(`run-${String(i % 40).padStart(3, "0")}`, Date.now());
  dbMod.db().prepare("INSERT INTO settings (key, value) VALUES ('weeklyCostLimit', '650')").run();

  const fixtureDir = path.join(root, "fixture");
  const taken = await runScript("backup-db.mjs", [fixtureDir]);
  assert.equal(taken.code, 0, `the fixture backup failed: ${taken.stderr}`);
  fixtureBackup = newestBackup(fixtureDir);
});

after(() => {
  const open = (globalThis as { __ufDb?: Database.Database }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});
