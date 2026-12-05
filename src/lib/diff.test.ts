import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  diffAsText,
  newSideRanges,
  diffRange,
  parseCombinedDiff,
  parseLsTreeSizes,
  parseMerges,
  parseNameStatus,
  parseNumstat,
  resolutionMergeDiff,
  selectForPatch,
  splitPatches,
  targetMergeOn,
  truncatePatch,
  type RunDiff,
} from "./diff";
import { patchRows } from "./patch";

/**
 * Covers the parsing, the budgeting and where the diff is measured from.
 *
 * Every one of them fails silently and expensively. A mis-parsed record shifts
 * every following file by one, so a rename in the middle of a change renames
 * the file list from there on — and a reviewer then writes a confident report
 * about work that happened somewhere else. The budget is the no-silent-caps
 * rule made executable: a diff that quietly shows twelve of forty files reads
 * as a run that touched twelve.
 *
 * `targetMergeOn` is the one case against a real repository, on
 * `conflictedPaths.test.ts`' grounds: the defect was in which merges git was
 * asked for, so a parser test over pasted output passes with `-n1` still on the
 * argv. Under it, a branch that merged the target and then another branch was
 * measured from its base, and the target's files were counted as the run's.
 */

/* ------------------------------------------------------------------ */
/* Parsing git's NUL-separated records                                 */
/* ------------------------------------------------------------------ */

describe("parseNumstat", () => {
  it("reads plain, renamed and binary records in one stream", () => {
    // Captured from `git diff --numstat -z -M`: a rename spends three fields
    // (empty tail, old path, new path) where a plain change spends one.
    const raw =
      "1\t0\tadded.txt\0" +
      "1\t1\tf.txt\0" +
      "0\t0\t\0keep.txt\0kept.txt\0" +
      "-\t-\tlogo.png\0";

    assert.deepEqual(parseNumstat(raw), [
      { path: "added.txt", oldPath: null, added: 1, deleted: 0 },
      { path: "f.txt", oldPath: null, added: 1, deleted: 1 },
      { path: "kept.txt", oldPath: "keep.txt", added: 0, deleted: 0 },
      // `-` is binary, not zero: a binary file has no line counts at all, and
      // reporting it as +0 −0 would say it did not change.
      { path: "logo.png", oldPath: null, added: null, deleted: null },
    ]);
  });

  it("keeps a path containing a tab intact", () => {
    // The reason -z exists. Splitting the record on every tab would truncate
    // this to "odd" and quietly diff a file that does not exist.
    const parsed = parseNumstat("2\t3\todd\tname.txt\0");
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].path, "odd\tname.txt");
  });

  it("stops rather than inventing a path when a rename record is cut short", () => {
    assert.deepEqual(parseNumstat("0\t0\t\0keep.txt\0"), []);
  });
});

describe("parseNameStatus", () => {
  it("keys renames by their new path", () => {
    const map = parseNameStatus("A\0added.txt\0M\0f.txt\0R100\0keep.txt\0kept.txt\0");
    assert.equal(map.get("added.txt"), "added");
    assert.equal(map.get("f.txt"), "modified");
    assert.equal(map.get("kept.txt"), "renamed");
    // The old path is not a changed file in its own right.
    assert.equal(map.get("keep.txt"), undefined);
  });
});

/* ------------------------------------------------------------------ */
/* Splitting one diff into per-file patches                            */
/* ------------------------------------------------------------------ */

describe("splitPatches", () => {
  const patch = [
    "diff --git a/one.txt b/one.txt",
    "index 111..222 100644",
    "--- a/one.txt",
    "+++ b/one.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/two.txt b/two.txt",
    "index 333..444 100644",
    "--- a/two.txt",
    "+++ b/two.txt",
    "@@ -0,0 +1 @@",
    "+hello",
  ].join("\n");

  it("splits on file headers, in emission order", () => {
    const chunks = splitPatches(patch);
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0].startsWith("diff --git a/one.txt"));
    assert.ok(chunks[1].startsWith("diff --git a/two.txt"));
  });

  it("does not split on a header inside a hunk", () => {
    // A file that itself contains a diff. Every body line carries a prefix, so
    // the forged header arrives as "+diff --git …" and is not a seam. Splitting
    // here would file the rest of this file's hunk under a filename taken from
    // its own contents.
    const nested = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -0,0 +2 @@",
      "+diff --git a/evil.txt b/evil.txt",
      "+@@ -1 +1 @@",
    ].join("\n");
    assert.equal(splitPatches(nested).length, 1);
  });

  it("returns nothing for an empty diff", () => {
    assert.deepEqual(splitPatches(""), []);
  });

  it("keeps a file that became a symlink as one chunk, as numstat counts it", () => {
    // git 2.39.5's own output for `rm f; ln -s g f; echo y >> g`: numstat
    // lists `f` and `g`, the patch writes `f` twice under one header. Split
    // three ways, the count disagrees and every file loses its patch.
    const typeChange = [
      "diff --git a/f b/f",
      "deleted file mode 100644",
      "index 7898192..0000000",
      "--- a/f",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-a",
      "diff --git a/f b/f",
      "new file mode 120000",
      "index 0000000..7937c68",
      "--- /dev/null",
      "+++ b/f",
      "@@ -0,0 +1 @@",
      "+g",
      "\\ No newline at end of file",
      "diff --git a/g b/g",
      "index 01058d8..b21bd8b 100644",
      "--- a/g",
      "+++ b/g",
      "@@ -1 +1,2 @@",
      " g",
      "+y",
    ].join("\n");
    const chunks = splitPatches(typeChange);
    assert.equal(chunks.length, 2);
    assert.match(chunks[0], /^diff --git a\/f b\/f\ndeleted file mode/);
    assert.match(chunks[0], /\nnew file mode 120000\n/);
    assert.ok(chunks[1].startsWith("diff --git a/g b/g"));
  });
});

/* ------------------------------------------------------------------ */
/* Where a run's diff is measured from                                 */
/* ------------------------------------------------------------------ */

describe("diffRange", () => {
  const base = "b".repeat(40);
  const head = "h".repeat(40);
  // `git rev-list --first-parent --merges --parents base..head` after
  // `git merge main` on the run's branch, on git 2.39.5: the merge, then the
  // branch before it, then main as it was merged in.
  const revList =
    "8e9bedec455d8e3f153a17d9c401177a12efec7a " +
    "88a8db805816d2306dcff41679d70c25d2a3ec2c " +
    "bd820da6100d630ec3a530cdd61d7595c7dda54d\n";

  it("measures from what a merge of the target brought in, not from the base", () => {
    // From the base, every commit the target gained before the merge is in
    // the range: measured on that repository, `base...head` listed main's two
    // files as the run's and doubled its count on the file both touched.
    const [merge] = parseMerges(revList);
    assert.ok(merge);
    assert.deepEqual(diffRange(base, head, { ...merge, target: "main" }), {
      from: "bd820da6100d630ec3a530cdd61d7595c7dda54d",
      range: `bd820da6100d630ec3a530cdd61d7595c7dda54d...${head}`,
    });
  });

  it("reads the merged-in side as the second parent, never the first", () => {
    // The first parent is the branch before the merge; measured from there
    // the run's own commits disappear from its diff.
    assert.deepEqual(parseMerges(revList), [
      {
        merge: "8e9bedec455d8e3f153a17d9c401177a12efec7a",
        commit: "bd820da6100d630ec3a530cdd61d7595c7dda54d",
      },
    ]);
  });

  it("returns every merge, newest first, so an older one of the target is reachable", () => {
    // The same command after `git merge main` and then `git merge side` on
    // the run's branch, on git 2.39.5: side's merge first, whose first parent
    // is main's merge on the next line. Reading only the first line measured
    // that branch from its base, main's files and all.
    const twoMerges =
      "d60755b48afc1c96a434d7866eb014ace14c2cd0 " +
      "88f0a937ab1af2791e67a9cf61c5dffd2aa3ba04 " +
      "6b0a531d4504f09de6bc4d2359511794c62cc0d8\n" +
      "88f0a937ab1af2791e67a9cf61c5dffd2aa3ba04 " +
      "d76aa5166d8f33e8ff41cb9663fb8830ca53d06a " +
      "1e74aaaa9a1bcb90d31832f5e1cf0b29a6ec52a8\n";
    assert.deepEqual(parseMerges(twoMerges), [
      {
        merge: "d60755b48afc1c96a434d7866eb014ace14c2cd0",
        commit: "6b0a531d4504f09de6bc4d2359511794c62cc0d8",
      },
      {
        merge: "88f0a937ab1af2791e67a9cf61c5dffd2aa3ba04",
        commit: "1e74aaaa9a1bcb90d31832f5e1cf0b29a6ec52a8",
      },
    ]);
  });

  it("measures from the base when the branch has no merge", () => {
    assert.deepEqual(parseMerges(""), []);
    assert.deepEqual(diffRange(base, head, null), {
      from: base,
      range: `${base}...${head}`,
    });
  });
});

describe("targetMergeOn", () => {
  let root: string;
  let repo: string;
  let base: string;
  let head: string;

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  const commit = (message: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(repo, name), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-target-merge-")));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);

    git("init", "-q", "-b", "main");
    commit("base", { shared: "base\n" });
    base = git("rev-parse", "HEAD");

    git("checkout", "-q", "-b", "run");
    commit("run", { "run.txt": "run\n", shared: "run\n" });

    git("checkout", "-q", "main");
    commit("main a", { "main-a.txt": "a\n" });
    commit("main b", { "main-b.txt": "b\n" });

    git("checkout", "-q", "run");
    git("merge", "-q", "--no-edit", "main");

    git("checkout", "-q", "-b", "side", base);
    commit("side", { "side.txt": "side\n" });

    git("checkout", "-q", "run");
    git("merge", "-q", "--no-edit", "side");
    head = git("rev-parse", "HEAD");
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("finds the target's merge under a newer merge of another branch", async () => {
    const merge = await targetMergeOn(repo, "main", base, head);

    assert.ok(merge, "no merge of main was found on the branch");
    assert.equal(merge.merge, git("rev-parse", "HEAD^1"));
    assert.equal(merge.commit, git("rev-parse", "main"));
    // What landing this branch onto main would bring: the run's two files and
    // side's, and none of what main already had.
    const { range } = diffRange(base, head, merge);
    assert.deepEqual(git("diff", "--name-only", range).split("\n"), [
      "run.txt",
      "shared",
      "side.txt",
    ]);
  });
});

describe("parseCombinedDiff", () => {
  // Real `git show --cc` output: one file whose resolution differs from both
  // parents, verbatim down to the `@@@` header's per-parent columns.
  const OUT = [
    "diff --cc shared.md",
    "index 1111,2222..3333",
    "--- a/shared.md",
    "+++ b/shared.md",
    "@@@ -1,2 -1,2 +1,1 @@@",
    "-branch line",
    " -main line",
    "++merged line",
    "",
    "diff --cc other.md",
    "index 4444,5555..6666",
    "--- a/other.md",
    "+++ b/other.md",
    "@@@ -3,1 -3,1 +3,1 @@@",
    "++third line",
    "",
  ].join("\n");

  it("splits on the section header and keeps each section verbatim", () => {
    const files = parseCombinedDiff(OUT);
    assert.ok(files);
    assert.deepEqual(
      files.map((f) => f.path),
      ["shared.md", "other.md"],
    );
    assert.equal(files[0]!.patch.split("\n")[0], "diff --cc shared.md");
    assert.match(files[0]!.patch, /@@@ -1,2 -1,2 \+1,1 @@@/);
    assert.match(files[0]!.patch, /\+\+merged line/);
  });

  it("reads an empty merge as no files, not as a failure", () => {
    assert.deepEqual(parseCombinedDiff(""), []);
  });

  it("falls back on a path git printed quoted, rather than pair it with the wrong file", () => {
    assert.equal(parseCombinedDiff('diff --cc "docs/\\303\\251.md"\nindex 1,2..3\n'), null);
  });

  it("keeps a section git printed with nothing in it, rather than drop it silently", () => {
    const files = parseCombinedDiff("diff --cc a.md\nindex 1,2..3\n--- a/a.md\n+++ b/a.md\n");
    assert.deepEqual(
      files?.map((f) => f.path),
      ["a.md"],
    );
  });
});

describe("resolutionMergeDiff", () => {
  let root: string;
  let repo: string;
  let gitx: (...args: string[]) => string;
  let workTip: string;
  let mergeSha: string;

  const commit = (message: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    gitx("add", "-A");
    gitx("commit", "-q", "-m", message);
  };

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-resolution-diff-")));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    gitx = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: repo,
        encoding: "utf8",
      }).trim();

    gitx("init", "-q", "-b", "main");
    commit("base", { "shared.md": "base\n", untouched: "same on both\n" });
    gitx("switch", "-q", "-c", "uf/repo-1");
    commit("work", { "shared.md": "branch MARK-WORK\n" });
    workTip = gitx("rev-parse", "HEAD");
    gitx("switch", "-q", "main");
    commit("main a", { "main-only.md": "MARK-MAIN\n", "shared.md": "main MARK-MAIN\n" });
    gitx("switch", "-q", "uf/repo-1");
    try {
      gitx("merge", "main");
    } catch {
      // The conflict is the point.
    }
    fs.writeFileSync(path.join(repo, "shared.md"), "merged MARK-RESOLVED\n");
    gitx("add", "-A");
    gitx("commit", "-q", "--no-edit");
    mergeSha = gitx("rev-parse", "HEAD");
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is the resolution's own files and hunks, measured from the commit the approval was shown", async () => {
    const diff = await resolutionMergeDiff(repo, mergeSha, {
      base: workTip,
      head: mergeSha,
      branch: "uf/repo-1",
      uncommitted: ["scratch.txt"],
    });

    assert.ok(diff, "git gave no combined diff");
    // Only the file the resolution changed: `untouched` matches both parents
    // and `main-only.md` came from one, so neither is the resolution's work.
    assert.deepEqual(
      diff.files.map((f) => f.path),
      ["shared.md"],
    );
    assert.match(diff.files[0]!.patch ?? "", /MARK-RESOLVED/);
    assert.equal(diff.base, workTip);
    assert.equal(diff.head, mergeSha);
    assert.equal(diff.branch, "uf/repo-1");
    assert.equal(diff.filesChanged, 1);
    assert.deepEqual(diff.uncommitted, ["scratch.txt"], "the checkout's leftovers carry over");
  });

  it("reads a merge that resolved nothing as no files", async () => {
    gitx("switch", "-q", "-c", "uf/repo-2", "main");
    commit("branch side", { "branch-side.md": "branch\n" });
    gitx("switch", "-q", "main");
    commit("main side", { "main-side.md": "main\n" });
    gitx("switch", "-q", "uf/repo-2");
    gitx("merge", "-q", "--no-edit", "main");
    const clean = gitx("rev-parse", "HEAD");
    const diff = await resolutionMergeDiff(repo, clean, { base: clean, head: clean, branch: "uf/repo-2", uncommitted: [] });
    assert.ok(diff);
    assert.equal(diff.files.length, 0);
  });
});

/* ------------------------------------------------------------------ */
/* Budgeting                                                           */
/* ------------------------------------------------------------------ */

describe("selectForPatch", () => {
  const file = (path: string, added: number, deleted = 0, bytes: number | null = 100) => ({
    path,
    oldPath: null,
    added,
    deleted,
    bytes,
  });
  const limits = { maxFiles: 10, maxLines: 100, maxFileLines: 600, maxBytes: 1_000_000 };

  it("stops at the line budget and reports what it left out", () => {
    const { selected, omitted } = selectForPatch(
      [file("a", 40), file("b", 40), file("c", 40)],
      limits,
    );
    assert.deepEqual(
      selected.map((e) => e.path),
      ["a", "b"],
    );
    // Not dropped, not silently shortened — named, so the caller can say so.
    assert.deepEqual(
      omitted.map((e) => e.path),
      ["c"],
    );
  });

  it("charges a huge file only what its patch will actually cost", () => {
    // A 100k-line lockfile is truncated to maxFileLines before it is rendered,
    // so charging the budget its full size would push every later file out for
    // lines that are never shown.
    const { selected } = selectForPatch([file("lock", 100_000), file("src", 10)], {
      ...limits,
      maxFileLines: 50,
    });
    assert.deepEqual(
      selected.map((e) => e.path),
      ["lock", "src"],
    );
  });

  it("lets a binary file through without spending the budget", () => {
    // Its blobs can be any size: git writes one "Binary files … differ" line
    // for it, and that is all the read carries.
    const { selected, omitted } = selectForPatch(
      [{ path: "logo.png", oldPath: null, added: null, deleted: null, bytes: 5_000_000 }],
      { ...limits, maxLines: 0, maxBytes: 0 },
    );
    assert.equal(selected.length, 1);
    assert.equal(omitted.length, 0);
  });

  it("leaves out a one-line file of megabytes and keeps the small change beside it", () => {
    // A minified bundle: one line, so no line budget notices it, and more
    // bytes than the one read all the selected patches share. Selected, it
    // failed that read and took `small.ts`'s patch with it.
    const { selected, omitted } = selectForPatch(
      [file("dist.min.js", 1, 0, 4_200_000), file("small.ts", 1, 0, 120)],
      { ...limits, maxBytes: 3_000_000 },
    );
    assert.deepEqual(
      selected.map((e) => e.path),
      ["small.ts"],
    );
    assert.deepEqual(
      omitted.map((e) => e.path),
      ["dist.min.js"],
    );
  });

  it("charges the byte budget across files, not per file", () => {
    const { selected, omitted } = selectForPatch(
      [file("a", 1, 0, 599), file("b", 1, 0, 599), file("c", 1, 0, 299)],
      { ...limits, maxBytes: 1_000 },
    );
    assert.deepEqual(
      selected.map((e) => e.path),
      ["a", "c"],
    );
    assert.deepEqual(
      omitted.map((e) => e.path),
      ["b"],
    );
  });

  it("charges a marker for every changed line on top of the content", () => {
    // Two million blank lines are two megabytes of file and four of patch,
    // since each line gains a "+". Charged the file alone it fits and then
    // overflows the read.
    // A line budget this file fits, so only the byte charge can leave it out.
    const { omitted } = selectForPatch([file("blank.txt", 2_000_000, 0, 2_000_000)], {
      ...limits,
      maxLines: 4_000,
      maxBytes: 3_000_000,
    });
    assert.deepEqual(
      omitted.map((e) => e.path),
      ["blank.txt"],
    );
  });

  it("gives no patch to a text file whose size was never read", () => {
    // Its cost is unknown, and the read it would join fails whole.
    const { selected, omitted } = selectForPatch([file("a", 1, 0, null)], limits);
    assert.equal(selected.length, 0);
    assert.deepEqual(
      omitted.map((e) => e.path),
      ["a"],
    );
  });
});

describe("parseLsTreeSizes", () => {
  it("reads padded sizes, keeps a path with a tab whole, and charges a submodule nothing", () => {
    const raw = [
      "100644 blob 1b4b06b233fd658b13575dad591777215d83326e       5\td/sub/we*ird.txt",
      "120000 blob 7937c68fbcf7c484f2d5ce7801944416eedf0d2c       1\tf",
      "100644 blob b21bd8ba4bd872f25b29543ac0db785a0442b8e8 4200000\ttab\there.js",
      "160000 commit 8e9bedec455d8e3f153a17d9c401177a12efec7a       -\tvendor/lib",
      "",
    ].join("\0");
    assert.deepEqual(
      [...parseLsTreeSizes(raw)],
      [
        ["d/sub/we*ird.txt", 5],
        ["f", 1],
        ["tab\there.js", 4_200_000],
        ["vendor/lib", 0],
      ],
    );
  });
});

describe("truncatePatch", () => {
  it("says how much it dropped", () => {
    const cut = truncatePatch("a\nb\nc\nd", 2);
    assert.equal(cut.truncated, true);
    assert.match(cut.text, /2 more lines not shown/);
  });

  it("leaves a patch inside the limit exactly as it was", () => {
    const cut = truncatePatch("a\nb", 2);
    assert.deepEqual(cut, { text: "a\nb", truncated: false });
  });

  it("does not count git's trailing newline as a line", () => {
    // `splitPatches` leaves it on the last file's chunk only, so a patch of
    // exactly the limit was reported as one line over: "Only the first part of
    // this file's change is shown" over a change that was shown whole.
    const whole = "a\nb\n";
    assert.deepEqual(truncatePatch(whole, 2), { text: whole, truncated: false });

    const cut = truncatePatch("a\nb\nc\nd\n", 2);
    assert.equal(cut.truncated, true);
    assert.match(cut.text, /2 more lines not shown/);
  });

  it("writes a marker the gutter does not number", () => {
    // The marker rides inside the patch text, and a line in a hunk that starts
    // with none of `+`, `-` or `\` is a context line to `patchRows` — which gave
    // it the next line number, as if the file had a line saying so.
    const hunk = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,9 +1,9 @@"];
    const context = Array.from({ length: 9 }, (_, i) => ` line ${i + 1}`);
    const cut = truncatePatch([...hunk, ...context].join("\n"), 8);
    assert.equal(cut.truncated, true);

    const marker = patchRows(cut.text).at(-1);
    assert.deepEqual(marker, {
      kind: "note",
      oldLine: null,
      newLine: null,
      text: "… 5 more lines not shown",
    });
    // And the lines it follows keep the numbers git gave them.
    assert.equal(patchRows(cut.text).at(-2)?.newLine, 4);
  });
});

/* ------------------------------------------------------------------ */
/* What the reviewer is shown                                          */
/* ------------------------------------------------------------------ */

describe("newSideRanges", () => {
  it("reads each hunk's new side, with git's count left off for one line", () => {
    const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,0 +2,3 @@ fn\n+a\n+b\n+c\n@@ -9 +12 @@\n-o\n+n\n";
    assert.deepEqual(newSideRanges(patch), [
      { start: 2, end: 4 },
      { start: 12, end: 12 },
    ]);
  });

  it("asks for no line of a pure deletion, and reads no hunk out of content", () => {
    assert.deepEqual(newSideRanges("@@ -5,4 +4,0 @@\n-gone\n"), []);
    assert.deepEqual(newSideRanges("@@ -1 +1 @@\n-x\n+@@ -1 +90,9 @@\n"), [{ start: 1, end: 1 }]);
  });
});

describe("diffAsText", () => {
  const diff = (files: RunDiff["files"]): RunDiff => ({
    kind: "range",
    reason: null,
    base: "abc",
    branch: "uf/x-1",
    measuredFrom: null,
    head: "0123456789abcdef0123456789abcdef01234567",
    files,
    filesChanged: files.length,
    added: 0,
    deleted: 0,
    omittedPatches: 0,
    patchFailure: null,
    uncommitted: [],
    caveat: null,
  });

  const file = (path: string, patch: string | null) => ({
    path,
    oldPath: null,
    status: "modified" as const,
    added: 1,
    deleted: 0,
    binary: false,
    patch,
    patchTruncated: false,
  });

  it("names every file it could not include", () => {
    // The whole point. A reviewer handed a third of a change with no marker
    // writes a confident review of a change that did not happen.
    const out = diffAsText(diff([file("a", "+one"), file("b", "+two")]), 20);
    assert.equal(out.truncated, true);
    assert.equal(out.shown, 1);
    assert.match(out.text, /TRUNCATED: 1 of 2/);
    assert.match(out.text, /\bb\b/);
  });

  it("hides every file after one that does not fit, unless told to pack past it", () => {
    const files = [file("a", "+one"), file("long", "+".repeat(200)), file("z", "+two")];
    assert.deepEqual(diffAsText(diff(files), 60).missing.map((f) => f.path), ["long", "z"]);
    const packed = diffAsText(diff(files), 60, { packPastOversized: true });
    assert.deepEqual(packed.missing.map((f) => f.path), ["long"]);
    assert.equal(packed.shown, 2);
    assert.match(packed.text, /--- z ---/);
  });

  it("counts a file whose patch was already withheld as missing", () => {
    const out = diffAsText(diff([file("a", "+one"), file("big", null)]), 10_000);
    assert.equal(out.shown, 1);
    assert.equal(out.truncated, true);
    assert.match(out.text, /big/);
  });

  it("says nothing about truncation when everything fits", () => {
    const out = diffAsText(diff([file("a", "+one")]), 10_000);
    assert.equal(out.truncated, false);
    assert.doesNotMatch(out.text, /TRUNCATED/);
  });
});
