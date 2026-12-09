#!/usr/bin/env node
/**
 * `npm test`'s replacement for the old `rm -rf .test-build`: it runs between
 * the checkout and the build and leaves `.test-build` in a state the
 * incremental tsc that follows is entitled to trust.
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
 *   unchanged from the build info (measured: wipe the outDir, keep the build
 *   info, rebuild — zero files written). The `*.test.js` glob would then find
 *   fewer files and the suite would silently run a subset of itself. The
 *   outputs therefore persist between runs, and this prunes instead of the
 *   rm -rf.
 *
 * That same "reads unchanged from the build info" decision is what makes the
 * build info a trust problem, in two on-disk states tsc would never see:
 *
 * - An output deleted since the build. For a `*.test.js` that is the silent
 *   case: the glob finds fewer files, the suite runs a subset of itself, and
 *   nothing says so. The bind mount this tree sits on answers a recursive
 *   removal with spurious `ENOTEMPTY` partway through a tree (CLAUDE.md:
 *   6 of 40) — exactly such a partial deletion, build info intact.
 * - An output edited since the build. The docs' verification recipes do
 *   exactly that to prove a test fails: edit the compiled `.test-build/lib/
 *   *.js` in place (docs/agent/testing/landing-and-delivery.md,
 *   local-provider.md). The source is unchanged, so the build info still
 *   calls the output current, and tsc never rewrites the edit — until the
 *   source next moves, `npm test` runs the edited code. The build writes the
 *   build info last, so a `*.js` newer than it was not written by that
 *   build.
 *
 * Either way this deletes the build info, and tsc falls back to a full
 * re-emit: the loud cost the rm -rf used to pay on every run, now paid only
 * when the build info is not telling the truth. An edit that also backdates
 * its own mtime is invisible to the mtime half; `rm -rf .test-build` remains
 * the reset.
 *
 * The opposite state is out of its sight: a build info ahead of the source.
 * Runs on 2026-12-05 found an emitted file without its source's edit after a
 * build that exited 0, and only deleting both the `.js` and the build info
 * brought the edit through:
 * `rm -f .test-build/lib/<name>.js .test-build/tsconfig.test.tsbuildinfo && npx tsc -p tsconfig.test.json --incremental`.
 * This does not compare a source's mtime with its output's to catch it: a
 * checkout that rewrites a file unchanged makes the source newer with nothing
 * to re-emit, and a false positive here costs a full re-emit on every run.
 * docs/agent/testing/narrowed-runs.md has how a hand check proves which build
 * it ran, by a marker grepped out of the emitted file.
 *
 * Everything else in `.test-build` is left alone: the build info (tsc's, at
 * the outDir root), the rest of the `--outDir .test-build/<tag>` spike trees
 * the docs' verification recipes leave behind, and empty directories. The
 * one exception inside a spike tree is its `*.test.js` copies: the
 * `*.test.js` glob reaches into every subdirectory of `.test-build`, so a
 * spike left by an earlier verification run would run the whole suite a
 * second time (the old rm -rf hid this by wiping the spike first). They are
 * pruned even while their sources are alive; the spike recipe's own
 * `tsc --outDir` step re-emits them in seconds if it is run again, and the
 * spike's non-test outputs are left for it. A manual `rm -rf .test-build`
 * still means "reset": with the directory gone there is no build info, so
 * the next build is a full one, exactly as it was before.
 *
 * The liveness of a main-tree output is checked against the one source tsc
 * would emit it from — `rootDir` plus the output's path under the outDir —
 * rather than any ancestor suffix of it: a suffix check keeps a stale
 * `lib/x/foo.test.js` alive because `src/foo.test.ts` or `src/x/foo.test.ts`
 * happens to exist, and a test renamed into a deeper tree then runs its old
 * compiled copy until the source moves.
 *
 * One limitation the mapping cannot see: a spike whose tag names a directory
 * that exists directly under `src/` (e.g. `lib`) lands its outputs inside the
 * main tree's paths. A spike compiled from this same `tsconfig` — what every
 * documented recipe is — mirrors `src/` under that extra segment, so each of
 * its copies implies a source under `src/<tag>/…` that does not exist and is
 * pruned as stale like any other. A spike compiled from a different root can,
 * at a colliding path, be indistinguishable from a main output standing
 * there; no guard can tell the two apart. Tags that exist under `src/` are
 * not worth the ambiguity — the recipes' own `<tag>`/`spike` names do not.
 *
 * The output-to-source mapping is derived from tsc's own program view
 * (`--listFilesOnly`) rather than re-implementing its `include` expansion and
 * `rootDir` inference, so the two cannot drift apart.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const outDir = path.join(root, ".test-build");
const project = "tsconfig.test.json";
// `--incremental` without a `tsBuildInfoFile` puts the build info in the
// outDir, named after the project file.
const buildInfo = path.join(outDir, `${project.replace(/\.json$/, "")}.tsbuildinfo`);

// A clean checkout has nothing stale: the first build writes the whole tree
// and the build info in one go, and the next run finds both.
if (!existsSync(outDir)) process.exit(0);

const tscBin = path.join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tscBin)) {
  console.error(`prune-test-build: ${tscBin} is not there — install the dependencies before npm test`);
  process.exit(1);
}
const list = spawnSync(process.execPath, [tscBin, "-p", project, "--listFilesOnly"], { cwd: root, encoding: "utf8" });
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
  console.error(`prune-test-build: tsc listed no project files for ${project}; refusing to touch .test-build`);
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

// Every output the build owes, exactly: one .js per non-declaration input,
// at outDir plus the input's path under rootDir. The build info is trusted
// only while all of them still stand where the build left them.
let missing = 0;
for (const file of files) {
  const output = path.join(outDir, path.relative(rootDir, file).replace(/\.tsx?$/, ".js"));
  try {
    if (!statSync(output).isFile()) missing++; // a directory where the output belongs is not the output
  } catch {
    missing++; // absent: the build owed it, and an incremental build would never give it back
  }
}

let buildInfoStat = null;
try {
  buildInfoStat = statSync(buildInfo);
} catch {
  // No build info: tsc has none to lean on and will re-emit everything, so
  // whatever the tree is missing or has been edited to, the build repairs it.
}

let stale = 0;
let spikeCopies = 0;
let touched = 0;
(function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // Only a directory that vanished mid-walk is excusable. An EACCES that
    // leaves stale files behind is the silent partial prune this script
    // exists to prevent, so it fails the run rather than shrugging.
    if (err?.code !== "ENOENT") throw err;
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(file);
      continue;
    }
    if (!entry.name.endsWith(".js")) continue; // the build info, maps, anything else: untouched
    const rel = path.relative(outDir, file);
    if (rel.includes(path.sep)) {
      // The first path segment names the output root this file stands under.
      // Main outputs stand under a directory that exists under rootDir; a
      // tag that does not is a spike (or other foreign) subtree.
      let firstIsDir = false;
      try {
        firstIsDir = statSync(path.join(rootDir, rel.split(path.sep)[0])).isDirectory();
      } catch {
        // absent under rootDir: foreign
      }
      if (!firstIsDir) {
        if (entry.name.endsWith(".test.js")) {
          rmSync(file);
          spikeCopies++;
        }
        continue; // non-test .js in a foreign subtree is inert under the glob: left for the spike
      }
    }
    // The one source tsc would emit this output from, for whichever output
    // root it stands under. Stale only if that source is gone — an absent
    // source has no future, so the file can only be the stale copy of a
    // rename or a deletion.
    const base = rel.replace(/\.js$/, "");
    const live = existsSync(path.join(rootDir, `${base}.ts`)) || existsSync(path.join(rootDir, `${base}.tsx`));
    if (!live) {
      rmSync(file);
      stale++;
      continue;
    }
    // A live output newer than the build info was written after the build
    // finished — tsc writes the build info last, so the build did not write
    // it (the docs' in-place edits do). The source is unchanged in the
    // build info's eyes, so tsc would never rewrite it: distrust the build
    // info instead, and let the build restore the source's own code.
    if (buildInfoStat) {
      let stat;
      try {
        stat = statSync(file);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        continue; // gone between the readdir and now: nothing to distrust
      }
      if (stat.mtimeMs > buildInfoStat.mtimeMs) touched++;
    }
  }
})(outDir);

const distrust = [];
if (missing > 0) distrust.push(`${missing} output${missing === 1 ? "" : "s"} the build owes are absent from the tree`);
if (touched > 0) distrust.push(`${touched} output${touched === 1 ? "" : "s"} are newer than the build info`);
if (distrust.length > 0) {
  if (buildInfoStat) {
    rmSync(buildInfo); // let this fail loudly: a build over a known-stale build info is the bug
    console.log(`prune-test-build: removed the build info (${distrust.join(", and ")}); the build re-emits everything instead of trusting it`);
  } else {
    console.log(`prune-test-build: ${distrust.join(", and ")}, but no build info stood in the way of a full build`);
  }
}
if (stale > 0 || spikeCopies > 0) {
  const parts = [];
  if (stale > 0) parts.push(`${stale} stale output${stale === 1 ? "" : "s"} whose source no longer exists`);
  if (spikeCopies > 0) parts.push(`${spikeCopies} spike .test.js cop${spikeCopies === 1 ? "y" : "ies"} the glob would run twice`);
  console.log(`prune-test-build: removed ${parts.join(", and ")}`);
}
