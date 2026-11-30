#!/usr/bin/env node
/**
 * `npm test`'s replacement for the old `rm -rf .test-build`.
 *
 * The rm -rf served two purposes, and the incremental build this change adds
 * needs neither of them:
 *
 * - Stale outputs. `node --test` picks up whatever `*.test.js` the directory
 *   holds, and tsc never deletes the output of a source that is gone, so a
 *   test renamed or removed between builds keeps running its old compiled
 *   copy — measured in the wild: a reused worktree ran a test whose source no
 *   longer existed, failing on a symbol only the stale file had. This removes
 *   such outputs, one file at a time. A targeted unlink rather than a
 *   recursive removal, which is also the operation the worktree's bind mount
 *   answers with spurious `ENOTEMPTY` (CLAUDE.md, measured 6 of 40); single
 *   unlinks do not hit it.
 *
 * - A clean slate for tsc. The build must not get one: an incremental build
 *   whose outputs were removed re-emits *nothing* for the sources it reads
 *   unchanged from the build info (measured: wipe the outDir, keep the
 *   build info, rebuild — zero files written). The `*.test.js` glob would
 *   then find fewer files and the suite would silently run a subset of
 *   itself. The outputs therefore persist between runs, and this prunes
 *   instead of the rm -rf.
 *
 * Everything else in `.test-build` is left alone: the build info (tsc's, at
 * the outDir root), the `--outDir .test-build/<tag>` spike trees the docs'
 * verification recipes leave behind — their sources are alive, so nothing in
 * them is stale — and empty directories. A manual `rm -rf .test-build` still
 * means "reset": with the directory gone there is no build info, so the next
 * build is a full one, exactly as it was before.
 *
 * The output-to-source mapping is derived from tsc's own program view
 * (`--listFilesOnly`) rather than re-implementing its `include` expansion and
 * `rootDir` inference, so the two cannot drift apart.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const outDir = path.join(root, ".test-build");

// A clean checkout has nothing stale: the first build writes the whole tree
// and the build info in one go, and the next run finds both.
if (!existsSync(outDir)) process.exit(0);

const tscBin = path.join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tscBin)) {
  console.error(`prune-test-build: ${tscBin} is not there — install the dependencies before npm test`);
  process.exit(1);
}
const list = spawnSync(process.execPath, [tscBin, "-p", "tsconfig.test.json", "--listFilesOnly"], { cwd: root, encoding: "utf8" });
if (list.status !== 0) {
  // The full `tsc` step that follows would fail the same way; failing here
  // says which of the two it was, before either has written anything.
  console.error(`prune-test-build: tsc --listFilesOnly exited ${list.status}:\n${list.stderr || list.stdout || "(no output)"}`);
  process.exit(1);
}

// The project's own inputs, and the directory tsc emits from: its inferred
// rootDir is the common directory of the non-declaration inputs, so this
// must be computed over the same set (node_modules and .d.ts excluded).
const files = list.stdout
  .split("\n")
  .filter((line) => line.startsWith(`${root}${path.sep}`) && !line.includes(`${path.sep}node_modules${path.sep}`) && !line.endsWith(".d.ts"));
if (files.length === 0) {
  console.error("prune-test-build: tsc listed no project files for tsconfig.test.json; refusing to touch .test-build");
  process.exit(1);
}
const segments = files.map((file) => file.split(path.sep));
let depth = 0;
outer: for (; ; depth++) {
  const seg = segments[0][depth];
  if (seg === undefined) break;
  for (const s of segments) if (s[depth] !== seg) break outer;
}
const rootDir = segments[0].slice(0, depth).join(path.sep) || path.sep;

let removed = 0;
(function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // a directory that disappeared mid-walk is nothing to prune
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(file);
      continue;
    }
    if (!entry.name.endsWith(".js")) continue; // the build info, maps, anything else: untouched
    // The source this output was written from, for whatever rootDir the
    // build that wrote it used. Absent source, absent future: the file can
    // only be the stale copy of a rename or a deletion.
    const base = path.relative(outDir, file).replace(/\.js$/, "");
    if (!existsSync(path.join(rootDir, `${base}.ts`)) && !existsSync(path.join(rootDir, `${base}.tsx`))) {
      rmSync(file);
      removed++;
    }
  }
})(outDir);

if (removed > 0) console.log(`prune-test-build: removed ${removed} stale output${removed === 1 ? "" : "s"} whose source no longer exists`);
