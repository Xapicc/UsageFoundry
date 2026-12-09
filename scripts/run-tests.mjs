#!/usr/bin/env node
/**
 * `npm test`'s last step: runs the compiled tests, and gives them a temp
 * directory in memory where the container offers one.
 *
 * Once the suite stopped sleeping through production timers what was left of
 * its time was mostly the filesystem: nearly every case builds a git
 * repository or a SQLite file under `os.tmpdir()`, and in the container that
 * is the image's overlay. Measured 2026-12-04 on 30 CPUs, the same 6,507 tests
 * took 18.8 s with their temp files there and 11.1 s with them on a tmpfs,
 * which held 191 MB at one run's fullest. `docker-compose.yml` mounts that
 * tmpfs at `FAST_TEMP_ROOT`, and this points `TMPDIR` into it.
 *
 * It is chosen here rather than exported to every child of the container
 * because the rest of what a work cycle writes under `$TMPDIR` should stay on
 * disk: a build's scratch `.next` is hundreds of megabytes that outlive the
 * command, and memory spent there is taken from the cycles themselves. So an
 * inherited `TMPDIR` is overridden, which is the point: a sandboxed command
 * always arrives with one.
 *
 * The mount is under `/tmp` on purpose. A cycle's sandbox binds the system
 * temp directory writable and nearly everything else read-only
 * (`sandboxOverlay.ts`' `writeSet`, `piCycle.ts`' `piSandboxArgs`), and a
 * bind carries the mounts below it, so a tmpfs anywhere else would be there
 * and refuse every write.
 *
 * Each run works in a directory of its own and removes it, because whatever is
 * left in a tmpfs is memory nobody gets back before the container restarts. A
 * run that was killed cannot remove its own, so each run stamps its directory
 * while it lives and the next one removes what has gone unstamped for
 * `STALE_RUN_MS`.
 *
 * Several cycles run the suite at once, and a tmpfs that fills fails them all:
 * three runs started together into 394 MB of free space ended with over a
 * hundred `ENOSPC` failures each and one hung in a `git commit-tree`
 * (measured 2026-12-04). So a run takes a place only while the mount has
 * `RUN_RESERVE_BYTES` free for every run directory in it, its own included,
 * and otherwise runs on the disk as before. Where the mount is absent (the
 * host, CI, a container not yet recreated) nothing changes and nothing is
 * printed. Where it is there and not used, the reason is printed: slower is a
 * result, a suite failing on `ENOSPC` is not.
 *
 * Arguments narrow the run: `node scripts/run-tests.mjs <path>...
 * [--test-name-pattern=<re>]`, or the same after `npm test --`, which builds
 * first. A path is a compiled `*.test.js` or a directory under `.test-build/`,
 * or the `src/` path it was compiled from; with none the whole suite runs. The
 * suite's glob used to come first and everything after it was dropped, so a
 * check of one file ran all of them and its green was the suite's (measured
 * 2026-12-05: 6,527 tests for one file). Options go ahead of the paths
 * because `node --test` ignores an option that follows a positional. Each path
 * is escaped before it is handed over, because `node --test` reads a
 * positional as a glob: `[id]` in a route's directory is a character class, so
 * the literal path matches nothing and the run passes having run zero tests.
 * A path that is not there, or not a test, is refused rather than passed on,
 * since `node --test` treats a glob that matches nothing as a pass; and a run
 * in which no test ran at all fails in `test-reporter.mjs`, which is what a
 * name pattern matching nothing looks like.
 */
import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, utimesSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Where `docker-compose.yml` mounts the tmpfs; `deployment.test.ts` holds the two together. */
export const FAST_TEMP_ROOT = "/tmp/uf-test";

/**
 * What one run is assumed to come to hold. It was measured at 191 MB at its
 * fullest, and three at once at 554 MB; the rest is room for the suite to grow
 * before this has to.
 */
export const RUN_RESERVE_BYTES = 256 * 1024 * 1024;

/** How often a live run stamps its directory. */
const HEARTBEAT_MS = 30_000;

/**
 * How long a run's directory goes unstamped before another run may remove it:
 * ten missed stamps. Short on purpose, because a killed run's directory is
 * memory and a place in `hasRoom`'s count until it is gone, and a work cycle
 * killed at its deadline is an ordinary event.
 */
export const STALE_RUN_MS = 5 * 60_000;

/**
 * Whether the mount has room for every run in it. Each directory is counted
 * for a whole reserve, whatever it already holds: what it holds is already out
 * of `freeBytes`, so this errs toward the disk, and it is what makes the sum
 * safe. A run admitted while the others had this much left each cannot be
 * squeezed by them, and each later run is admitted against the same count.
 *
 * @param {number} freeBytes
 * @param {number} runs run directories in the mount, the asking run's included
 */
export function hasRoom(freeBytes, runs) {
  return freeBytes >= RUN_RESERVE_BYTES * runs;
}

/**
 * The environment the tests run in: the caller's, with `TMPDIR` replaced when
 * the run has a directory in memory. Replaced and not defaulted, because a
 * sandboxed command always arrives with one.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string | null} dir
 */
export function testEnvironment(env, dir) {
  return dir === null ? env : { ...env, TMPDIR: dir };
}

/**
 * Whether the mount at `root` can hold the suite: null when no mount is
 * there, else `{ usable: true }` or the reason it is not.
 *
 * A tmpfs and nothing else, because a plain directory of that name is the
 * disk again and a tmpfs is the one filesystem this was measured on. Not
 * `noexec`, which is Docker's default for a tmpfs: the cases write the stubs
 * they spawn under the temp directory, and 362 of them failed on a `noexec`
 * `/dev/shm`. The last mount at the path is the one in force.
 *
 * @param {string} mountinfo `/proc/self/mountinfo`
 * @param {string} root
 * @returns {null | { usable: true } | { usable: false, reason: string }}
 */
export function fastTempMount(mountinfo, root) {
  let found = null;
  for (const line of mountinfo.split("\n")) {
    // id parent major:minor root mountpoint options [optional...] - fstype source superoptions
    const [before, after] = line.split(" - ");
    if (after === undefined) continue;
    const fields = before.split(" ");
    if (fields[4] !== root) continue;
    found = { options: (fields[5] ?? "").split(","), type: after.split(" ")[0] };
  }
  if (found === null) return null;
  if (found.type !== "tmpfs") return { usable: false, reason: `it is ${found.type}, not a tmpfs` };
  if (found.options.includes("noexec")) {
    return { usable: false, reason: "it is mounted noexec, and the tests spawn stubs they write there" };
  }
  if (found.options.includes("ro")) return { usable: false, reason: "it is read-only here" };
  return { usable: true };
}

const isRunDirectory = (name) => name.startsWith("r-");

/** Where `tsconfig.test.json` emits, from `src/`, which is its inferred rootDir. */
const BUILD_DIR = ".test-build";
const SOURCE_DIR = "src";
const SUITE_GLOB = `${BUILD_DIR}/**/*.test.js`;
const REPORTER = "--test-reporter=./scripts/test-reporter.mjs";

/**
 * `literal` as a glob that matches only itself: every character a glob reads
 * is put in a class of its own. `(` and `)` too, so no `+(`/`@(` extglob forms.
 *
 * @param {string} literal
 */
export function escapeGlob(literal) {
  return literal.replace(/[[\]*?{}()]/g, (character) => `[${character}]`);
}

/**
 * The `.test-build/` path an argument names, relative to `root`: itself when
 * it is under `.test-build/`, its compiled counterpart when it is under
 * `src/`, and null when it is under neither.
 *
 * @param {string} arg
 * @param {string} root
 */
function builtPath(arg, root) {
  const relative = path.relative(root, path.resolve(root, arg)).split(path.sep).join("/");
  const [top, ...rest] = relative.split("/");
  if (top === BUILD_DIR) return relative;
  if (top !== SOURCE_DIR) return null;
  return [BUILD_DIR, ...rest].join("/").replace(/\.tsx?$/, ".js");
}

/**
 * The `node --test` argv for what the caller asked to run, or why it will not
 * be run. Options are passed on in their order, ahead of the paths.
 *
 * @param {string[]} args what followed the script on its command line
 * @param {string} root the checkout, which `.test-build/` is in
 * @param {(target: string) => "file" | "directory" | null} kindOf what stands at a path relative to `root`
 * @returns {{ argv: string[] } | { refusal: string }}
 */
export function testArguments(args, root, kindOf) {
  const options = [];
  const patterns = [];
  for (const arg of args) {
    if (arg.startsWith("-")) {
      options.push(arg);
      continue;
    }
    const target = builtPath(arg, root);
    if (target === null) {
      return {
        refusal:
          `${arg} is not under ${SOURCE_DIR}/ or ${BUILD_DIR}/. Paths name test files or directories; ` +
          `an option's value goes after "=", as in --test-name-pattern="merge worker".`,
      };
    }
    const kind = kindOf(target);
    if (kind === "directory") {
      patterns.push(`${escapeGlob(target)}/**/*.test.js`);
    } else if (kind === "file" && target.endsWith(".test.js")) {
      patterns.push(escapeGlob(target));
    } else if (kind === "file") {
      return { refusal: `${target} is not a test file: only *.test.js files under ${BUILD_DIR}/ hold tests.` };
    } else {
      return {
        refusal: `${target} does not exist. If it is a test the build has not emitted yet, \`npm test -- ${arg}\` builds first and then runs it.`,
      };
    }
  }
  return { argv: ["--test", REPORTER, ...options, ...(patterns.length > 0 ? patterns : [SUITE_GLOB])] };
}

/** @param {string} target */
function kindOnDisk(target) {
  try {
    const stat = statSync(target);
    if (stat.isDirectory()) return "directory";
    return stat.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

/**
 * Remove what killed runs left: memory nobody else will give back.
 *
 * @param {string} root
 * @param {number} now
 */
export function removeStaleRuns(root, now) {
  for (const name of readdirSync(root)) {
    if (!isRunDirectory(name)) continue;
    const dir = path.join(root, name);
    try {
      // lstat: a link planted under this name is removed as a link, never followed.
      if (now - lstatSync(dir).mtimeMs < STALE_RUN_MS) continue;
      rmSync(dir, { recursive: true, force: true });
      console.log(`run-tests: removed ${dir}, left by a run that never finished`);
    } catch (error) {
      // Another uid's directory under the sticky bit, or one its own run is
      // removing this instant. Neither is this run's to fail on.
      console.error(`run-tests: could not remove ${dir}: ${error.message}`);
    }
  }
}

/** This run's own directory in the tmpfs, or null with the reason printed. */
function fastTempDir() {
  let mountinfo;
  try {
    mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    // No /proc: macOS, where there is no such mount either.
    return null;
  }
  const mount = fastTempMount(mountinfo, FAST_TEMP_ROOT);
  if (mount === null) return null;
  if (!mount.usable) {
    console.log(`run-tests: not using ${FAST_TEMP_ROOT}: ${mount.reason}`);
    return null;
  }
  let dir = null;
  try {
    removeStaleRuns(FAST_TEMP_ROOT, Date.now());
    // Made before the others are counted, so that two runs starting together
    // each see the other. Counted first, both would find room for one.
    dir = mkdtempSync(path.join(FAST_TEMP_ROOT, "r-"));
    const runs = readdirSync(FAST_TEMP_ROOT).filter(isRunDirectory).length;
    const stat = statfsSync(FAST_TEMP_ROOT);
    const free = stat.bavail * stat.bsize;
    if (hasRoom(free, runs)) return dir;
    rmSync(dir, { recursive: true, force: true });
    console.log(
      `run-tests: not using ${FAST_TEMP_ROOT}: ${Math.floor(free / 2 ** 20)} MB free for ${runs} runs ` +
        `at ${RUN_RESERVE_BYTES / 2 ** 20} MB each; temp files go to the disk`,
    );
    return null;
  } catch (error) {
    // A mount this uid cannot write, say. The suite does not depend on the
    // mount, so it runs without it and says why.
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    console.log(`run-tests: not using ${FAST_TEMP_ROOT}: ${error.message}; temp files go to the disk`);
    return null;
  }
}

function main() {
  const selection = testArguments(process.argv.slice(2), process.cwd(), kindOnDisk);
  if ("refusal" in selection) {
    console.error(`run-tests: ${selection.refusal}`);
    process.exit(2);
  }
  const dir = fastTempDir();
  if (dir !== null) console.log(`run-tests: temp files in ${dir}, which is memory`);
  const child = spawn(process.execPath, selection.argv, { stdio: "inherit", env: testEnvironment(process.env, dir) });
  const removeRunDirectory = () => {
    if (dir === null) return;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      // A process a case left behind can still be writing. The tests' own
      // result stands, and a later run removes the directory once it is stale.
      console.error(`run-tests: could not remove ${dir}: ${error.message}`);
    }
  };
  const heartbeat = setInterval(() => {
    if (dir === null) return;
    try {
      const now = new Date();
      utimesSync(dir, now, now);
    } catch {
      // Gone: removed by a run that took this one for dead. There is nothing to
      // stamp, and the cases that then fail say so themselves.
    }
  }, HEARTBEAT_MS);
  // The child is in this process's group and a terminal's Ctrl-C reaches it
  // directly; a signal sent to this pid alone is passed on, and either way the
  // directory is removed once the child is gone.
  const forward = (signal) => child.kill(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("error", (error) => {
    clearInterval(heartbeat);
    removeRunDirectory();
    console.error(`run-tests: could not start node --test: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    clearInterval(heartbeat);
    removeRunDirectory();
    if (signal) {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
