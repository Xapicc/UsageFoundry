import assert from "node:assert/strict";
import fsMod from "node:fs";
import osMod from "node:os";
import pathMod from "node:path";
import { describe, it } from "node:test";
import {
  dayKey,
  isReplExistsProbe,
  rollUp,
  selectWritable,
  signatureOf,
  type ErrorObservation,
} from "./dreaming";
import {
  buildProjectSection,
  citedTaskIds,
  fitBatches,
  groupProjectRuns,
  type ProjectBatch,
  isTestPath,
  memoryDirOf,
  parseRegressionLines,
  regressionTaskBody,
  regressionVerdict,
  withProjectTasks,
  type ProjectRun,
  type ProjectTask,
} from "./dreamingProjects";
import { MAX_RUN_PROMPT_BYTES } from "./orchestrator";
import {
  buildDreamingPrompt,
  parseNoteLines,
  rederivedNotePaths,
  type ClaimedRow,
} from "./dreamingRun";

/**
 * The four pure functions Dreaming's behaviour is decided by, and every one of
 * them fails silently.
 *
 * `signatureOf` deciding two failures are different writes a second note beside
 * a note that is already there, which the destination vault's own conventions
 * name as the failure mode they exist to prevent — and nothing throws.
 * `selectWritable` off by one writes 1,177 notes into a 1,224-note vault
 * instead of 77, and the symptom is a vault, not an error. `dayKey` on the
 * wrong zone moves every day boundary the feature is denominated in, so a
 * failure seen twice in one local evening reads as a recurrence and qualifies
 * for a note. `parseNoteLines` mis-parsing leaves a ledger row pointing at
 * nothing, which is the one column that makes a wrong note retractable.
 *
 * The numbers asserted below are the ones in the Dreaming proposal
 * (`git show a74a1bb:"proposals/implemented - Dreaming/"`) and they were
 * measured by `scripts/ledger.mjs` over the same corpus. A change here that
 * moves them is a change to what the proposal claims.
 */

describe("signatureOf", () => {
  it("collapses the varying parts so one failure is one signature", () => {
    // The same denial at two paths on two nights. If these differ, the second
    // night writes a duplicate note.
    const a = signatureOf("bwrap: Can't create file at /home/x/.claude/settings.json: Permission denied");
    const b = signatureOf("bwrap: Can't create file at /var/y/.claude/settings.json: Permission denied");
    assert.equal(a, b);
  });

  it("collapses digits, hex runs and 0x literals", () => {
    assert.equal(signatureOf("Exit code 1"), signatureOf("Exit code 127"));
    assert.equal(
      signatureOf("failed at commit a1b2c3d4e5f6"),
      signatureOf("failed at commit 9f8e7d6c5b4a"),
    );
    assert.equal(signatureOf("segfault at 0xdeadbeef"), signatureOf("segfault at 0xcafe"));
  });

  it("keeps genuinely different failures apart", () => {
    assert.notEqual(
      signatureOf("pdftoppm is not installed"),
      signatureOf("This command requires approval"),
    );
  });

  it("flattens whitespace, so a reflowed message is the same message", () => {
    assert.equal(signatureOf("a   b\n\tc"), signatureOf("a b c"));
  });

  it("reads only the first 400 bytes, so a long tail cannot split a signature", () => {
    const head = "the same opening line ";
    assert.equal(
      signatureOf(head + "x".repeat(500)),
      signatureOf(head + "x".repeat(500) + " and then something else entirely"),
    );
  });
});

describe("dayKey", () => {
  it("buckets on the operator's zone, not UTC", () => {
    // 22:30 UTC on the 1st is already the 2nd in Berlin (UTC+2 in July). A
    // feature whose unit is "a day" gets this wrong in a way nothing reports:
    // two sightings one local evening apart would read as two days.
    const at = Date.parse("2026-07-01T22:30:00Z");
    assert.equal(dayKey(at, "UTC"), "2026-07-01");
    assert.equal(dayKey(at, "Europe/Berlin"), "2026-07-02");
  });

  it("falls back to UTC rather than throwing on a zone the platform rejects", () => {
    // A blank page is worse than a boundary that is off by an hour.
    const at = Date.parse("2026-07-01T10:00:00Z");
    assert.equal(dayKey(at, "Not/AZone"), "2026-07-01");
  });
});

/**
 * The probe filter, on its boundary.
 *
 * The one thing a wrong answer costs here is a real failure dropped from the
 * inventory — a `Read` the model genuinely wanted, counted as a host-side
 * `exists()` poll. So every way to vary one part of the shape is asserted to
 * not be a probe, and the two first-line-only spellings the filter accepts
 * (offset written, offset left at its default) are the only two that are.
 */
describe("isReplExistsProbe", () => {
  const probe = { file_path: "/tmp/benchmark.csv", offset: 0, limit: 1 };

  it("marks a repl_ Read of the first line only", () => {
    assert.equal(isReplExistsProbe("repl_abc123", { name: "Read", input: probe }), true);
  });

  it("marks a probe whose offset is left at its default rather than written", () => {
    assert.equal(
      isReplExistsProbe("repl_abc123", { name: "Read", input: { file_path: "/x", limit: 1 } }),
      true,
    );
  });

  it("does not mark a wider read of the same file", () => {
    assert.equal(
      isReplExistsProbe("repl_abc123", { name: "Read", input: { file_path: "/x", offset: 0, limit: 2 } }),
      false,
    );
  });

  it("does not mark a one-line read from the middle of a file", () => {
    assert.equal(
      isReplExistsProbe("repl_abc123", { name: "Read", input: { file_path: "/x", offset: 40, limit: 1 } }),
      false,
    );
  });

  it("does not mark a one-line read issued outside the repl_ prefix", () => {
    assert.equal(isReplExistsProbe("toolu_abc123", { name: "Read", input: probe }), false);
  });

  it("does not mark another tool's repl_ call at the same shape", () => {
    assert.equal(isReplExistsProbe("repl_abc123", { name: "Grep", input: probe }), false);
  });

  it("does not mark a repl_ result whose call record its file did not carry", () => {
    assert.equal(isReplExistsProbe("repl_abc123", undefined), false);
  });

  it("does not mark a repl_ Read whose input is not the probe's", () => {
    assert.equal(isReplExistsProbe("repl_abc123", { name: "Read", input: {} }), false);
    assert.equal(
      isReplExistsProbe("repl_abc123", { name: "Read", input: { file_path: 42, offset: 0, limit: 1 } }),
      false,
    );
  });
});

let nextKey = 0;
const ob = (signature: string, day: string, sessionId = "s1"): ErrorObservation => ({
  signature,
  sample: signature,
  day,
  sessionId,
  // Unique per observation: `rollUp` counts what it is given, and the scan is
  // what drops copies before they reach it.
  key: `k${nextKey++}`,
});

describe("rollUp", () => {
  it("counts distinct days apart from instances", () => {
    const [row] = rollUp([
      ob("a", "2026-08-10"),
      ob("a", "2026-08-10"),
      ob("a", "2026-08-12"),
    ]);
    assert.deepEqual(row.days, ["2026-08-10", "2026-08-12"]);
    assert.equal(row.instances, 3);
  });

  it("orders by days spanned, then instances, then signature", () => {
    const rows = rollUp([
      ob("once-often", "2026-08-10"),
      ob("once-often", "2026-08-10"),
      ob("once-often", "2026-08-10"),
      ob("twice", "2026-08-10"),
      ob("twice", "2026-08-11"),
    ]);
    // Days outrank instances: a failure on two days is a standing property, a
    // failure three times in one day is one bad afternoon.
    assert.deepEqual(
      rows.map((r) => r.signature),
      ["twice", "once-often"],
    );
  });

  it("is stable for two signatures with identical counts", () => {
    const rows = rollUp([ob("b", "2026-08-10"), ob("a", "2026-08-10")]);
    assert.deepEqual(
      rows.map((r) => r.signature),
      ["a", "b"],
    );
  });

  it("caps the sessions it lists rather than holding every one", () => {
    const many = Array.from({ length: 40 }, (_, i) => ob("a", "2026-08-10", `s${i}`));
    const [row] = rollUp(many);
    assert.equal(row.instances, 40);
    assert.ok(row.sessions.length <= 12, `held ${row.sessions.length} sessions`);
  });
});

describe("selectWritable", () => {
  const rows = rollUp([
    ob("one-day", "2026-08-10"),
    ob("two-days", "2026-08-10"),
    ob("two-days", "2026-08-11"),
    ob("three-days", "2026-08-10"),
    ob("three-days", "2026-08-11"),
    ob("three-days", "2026-08-12"),
  ]);

  it("writes nothing about a failure seen on one day only", () => {
    // The measurement this whole policy rests on: writing on first sight makes
    // 93.5% of the notes about something that never recurred.
    const picked = selectWritable(rows, new Set(), 2).map((r) => r.signature);
    assert.deepEqual(picked.sort(), ["three-days", "two-days"]);
  });

  it("suppresses a signature this app has already written", () => {
    const picked = selectWritable(rows, new Set(["two-days"]), 2).map((r) => r.signature);
    assert.deepEqual(picked, ["three-days"]);
  });

  it("honours a raised threshold", () => {
    const picked = selectWritable(rows, new Set(), 3).map((r) => r.signature);
    assert.deepEqual(picked, ["three-days"]);
  });

  it("treats minDays below one as one rather than selecting everything twice", () => {
    // 0 or a negative would make the filter vacuous, which is the write-every-
    // signature policy arrived at by accident.
    const picked = selectWritable(rows, new Set(), 0);
    assert.equal(picked.length, 3);
  });
});

describe("buildDreamingPrompt", () => {
  const rows = rollUp([ob("bwrap denied", "2026-08-10"), ob("bwrap denied", "2026-08-12")]);
  const prompt = buildDreamingPrompt(rows, "2026-08-12");

  /**
   * Every constraint this feature has that is not enforced by code is enforced
   * by this string. A prompt that quietly stopped saying one of these would
   * still run, still write, and still look right in the log.
   */
  it("tells the run to read the vault's conventions before writing", () => {
    assert.match(prompt, /CLAUDE\.md/);
    assert.match(prompt, /before you write anything/i);
  });

  it("separates transcription from diagnosis", () => {
    assert.match(prompt, /hypothesis/i);
    assert.match(prompt, /transcription/i);
  });

  it("says a signature is a string rather than a cause", () => {
    assert.match(prompt, /strings\*\*, not causes|not causes/i);
  });

  it("asks it to grow an existing note rather than write a second one beside it", () => {
    assert.match(prompt, /grow an existing note/i);
  });

  it("grows a note by appending and never licenses rewriting it in place", () => {
    // The vault's CLAUDE.md §8 says "Append, do not restate". "In place" read
    // as licence to reword what a note already claimed, so the prompt defers to
    // §8 and says the two things a writer can do wrong without it.
    assert.match(prompt, /§8/);
    assert.match(prompt, /## Added/);
    assert.match(prompt, /Superseded/);
    assert.doesNotMatch(prompt, /in\s+place/i);
  });

  it("quotes the machine verbatim and names the days spanned", () => {
    assert.match(prompt, /bwrap denied/);
    assert.match(prompt, /2 days/);
    assert.match(prompt, /2026-08-10, 2026-08-12/);
  });

  it("asks for the paths back, which is what makes a note retractable", () => {
    assert.match(prompt, /NOTE <item number>/);
  });

  it("tells it which file to report, because the parser cannot tell a note from a hub", () => {
    // The ledger records one path per item. Without the verb a run lists every
    // file it touched and the hub that links the new note comes last.
    assert.match(prompt, /NOTE <item number> created </);
    assert.match(prompt, /NOTE <item number> edited </);
    assert.match(prompt, /index, a hub, a MOC/);
  });

  it("names the two conventions the first real run got wrong", () => {
    // Its notes passed the vault's ERROR gate and tripped two warnings, both
    // one line each: a `sources:` block with no `## Sources` section, and a
    // seed with no `seeded_by:`. Following the conventions was not enough, so
    // these are said outright.
    assert.match(prompt, /## Sources/);
    assert.match(prompt, /seeded_by/);
  });
});

/**
 * The project pass, the half of a night that grows each repository's note.
 *
 * Its prompt is its only enforcement, on the error half's grounds, and the
 * grouping decides which note a run's report reaches: a run filed under the
 * wrong name grows a note no run in its repository is ever shown, a run read
 * twice is the same finding appended twice, and a run in the vault's own
 * repository would make the vault a project about itself. None of it throws.
 */
describe("the project pass", () => {
  const run = (runId: string, repository: string, finishedAt: number, extra: Partial<ProjectRun> = {}): ProjectRun => ({
    runId,
    repository,
    status: "completed",
    stopReason: null,
    needsReviewReason: null,
    landed: false,
    finishedAt,
    task: "Fix the flaky test",
    report: "The flake was a shared tmpdir; fixed by keying it on the run.",
    ...extra,
  });

  it("groups by folder name, newest first, without runs already read or the vault's own", () => {
    const batches = groupProjectRuns(
      [
        run("old-uf", "/workspace/UsageFoundry", 1),
        run("new-uf", "/workspace/UsageFoundry/", 3),
        run("host-uf", "/Users/x/GIT/UsageFoundry", 2),
        run("read", "/workspace/UsageFoundry", 4),
        run("vault", "/workspace2", 5),
        run("dock", "/workspace/Dockrac", 1),
      ],
      { learned: new Set(["read"]), vaultRoot: "/workspace2/" },
    );
    assert.deepEqual(
      batches.map((b) => [b.name, b.runs.map((r) => r.runId)]),
      [
        ["Dockrac", ["dock"]],
        ["UsageFoundry", ["new-uf", "host-uf", "old-uf"]],
      ],
    );
    // A vault kept in a subfolder of a repository makes that repository the vault's.
    assert.deepEqual(groupProjectRuns([run("in", "/workspace/Docs", 1)], { learned: new Set(), vaultRoot: "/workspace/Docs/vault" }), []);
  });

  it("caps each repository at its newest runs and leaves the rest unread", () => {
    const runs = [1, 2, 3, 4].map((t) => run(`r${t}`, "/workspace/UsageFoundry", t));
    const [batch] = groupProjectRuns(runs, { learned: new Set(), vaultRoot: null, perRepository: 2 });
    assert.deepEqual(batch.runs.map((r) => r.runId), ["r4", "r3"]);
  });

  const batches = groupProjectRuns(
    [run("abcdef0123", "/workspace/UsageFoundry", Date.parse("2026-11-09T10:00:00Z"), { stopReason: "budget", landed: true })],
    { learned: new Set(), vaultRoot: null },
  );
  const projectOnly = buildDreamingPrompt([], "2026-11-10", batches);

  it("keeps the opening for a night with only projects, and leaves the failure items out", () => {
    assert.match(projectOnly, /^You are writing into this knowledge vault/);
    assert.match(projectOnly, /before you write anything/i);
    assert.match(projectOnly, /seeded_by/, "the conventions the first night got wrong hold for project notes too");
    assert.doesNotMatch(projectOnly, /NOTE <item number>/);
    assert.doesNotMatch(projectOnly, /failures observed/);
    // And a night with only failures reads no project instructions.
    const rows = rollUp([ob("bwrap denied", "2026-08-10"), ob("bwrap denied", "2026-08-12")]);
    assert.doesNotMatch(buildDreamingPrompt(rows, "2026-08-12"), /## Projects/);
  });

  it("says the repo field must be exactly the name, because it is the only way a run finds the note", () => {
    assert.match(projectOnly, /`repo: <name>`/);
    assert.match(projectOnly, /must be exactly the name/);
    assert.match(projectOnly, /### UsageFoundry \(1 run, 0 closed tasks\)/);
  });

  it("grows a project note by appending in topic sections and never licenses rewriting it", () => {
    assert.match(projectOnly, /§8/);
    assert.match(projectOnly, /Superseded/);
    assert.match(projectOnly, /second-level headings/);
    assert.doesNotMatch(projectOnly, /in\s+place/i);
  });

  it("keeps the abstract every run is shown short and about what stays true", () => {
    // The first night's abstracts were one 600-character sentence each, and
    // UsageFoundry's led with what that week's runs happened to work on.
    assert.match(projectOnly, /two sentences at most/);
    assert.match(projectOnly, /stays true of the repository/);
  });

  it("treats a report as what a run said, and keeps out what the repository's own docs say", () => {
    assert.match(projectOnly, /\*\*said\*\*/);
    assert.match(projectOnly, /Attribute/);
    assert.match(projectOnly, /own `CLAUDE\.md` or docs already say/);
  });

  it("shows each run's task, ending and report, and asks for the notes back", () => {
    assert.match(projectOnly, /#### Run abcdef01: completed, budget, landed, finished 2026-11-09/);
    assert.match(projectOnly, /shared tmpdir/);
    assert.match(projectOnly, /PROJECT <name> created </);
    assert.match(projectOnly, /PROJECT <name> edited </);
  });
});

/**
 * The board half of the project pass. A task attached to the wrong earlier task
 * records a regression of something that never broke; a regression line read
 * wrongly, or a test-file match that misses, files a task on somebody's board
 * that a loop may start and pay for; one missed leaves a fix unguarded. All of
 * it reads as a plausible note or a plausible task.
 */
describe("the project pass's board half", () => {
  const ids = [
    "7b444070-1111-4222-8333-444455556666",
    "7b444070-9999-4222-8333-444455556666",
    "c011fcd1-0000-4000-8000-000000000000",
    "abcdef01-2222-4333-8444-555566667777",
  ];

  it("names a task by its prefix or full id, never by an ambiguous prefix, a commit hash or itself", () => {
    const text =
      "Undoes board task C011FCD1, see also abcdef01-2222-4333-8444-555566667777 and 7b444070, " +
      "introduced by c011fcd1aa00bb11cc22dd33ee44ff5566778899.";
    assert.deepEqual(citedTaskIds(text, "none", ids), [ids[2], ids[3]]);
    assert.deepEqual(citedTaskIds("about c011fcd1", ids[2], ids), [], "a task does not cite itself");
  });

  const task = (taskId: string, folder: string, closedAt: number, extra: Partial<ProjectTask> = {}): ProjectTask => ({
    taskId,
    folder,
    title: `Task ${taskId}`,
    body: "",
    status: "done",
    closedAt,
    notes: [],
    runIds: [],
    cites: [],
    ...extra,
  });

  it("adds closed tasks to each repository's batch, newest first, without read ones or the vault's", () => {
    const runs = groupProjectRuns(
      [{ runId: "r1", repository: "/workspace/UsageFoundry", status: "completed", stopReason: null, needsReviewReason: null, landed: false, finishedAt: 1, task: "t", report: "r" }],
      { learned: new Set(), vaultRoot: null },
    );
    const batches = withProjectTasks(
      runs,
      [
        task("t-old", "/workspace/UsageFoundry", 1),
        task("t-new", "/workspace/UsageFoundry", 3),
        task("t-read", "/workspace/UsageFoundry", 4),
        task("t-vault", "/workspace2", 5),
        task("t-dock", "/workspace/Dockrac", 2),
        task("t-over", "/workspace/UsageFoundry", 0),
      ],
      { learned: new Set(["t-read"]), vaultRoot: "/workspace2", perRepository: 2 },
    );
    assert.deepEqual(
      batches.map((b) => [b.name, b.runs.map((r) => r.runId), b.tasks.map((t) => t.taskId)]),
      [
        ["Dockrac", [], ["t-dock"]],
        ["UsageFoundry", ["r1"], ["t-new", "t-old"]],
      ],
    );
  });

  it("shows a task with its notes and the earlier task it names, and asks for regressions in one exact form", () => {
    const section = buildProjectSection(
      [
        {
          name: "Dockrac",
          runs: [],
          tasks: [
            task("11112222-aaaa", "/workspace/Dockrac", Date.parse("2026-11-09T12:00:00Z"), {
              title: "Every CLI command sends status first again",
              notes: ["Found by the bug hunt", "Fixed in the client"],
              runIds: ["99998888-run"],
              cites: [{ taskId: "7b444070-x", title: "Stop asking for the container list on connect", status: "done", closedAt: Date.parse("2026-10-20T08:00:00Z") }],
            }),
          ],
        },
      ],
      "2026-11-10",
    );
    assert.match(section, /### Dockrac \(0 runs, 1 closed task\)/);
    assert.match(section, /#### Task 11112222: done, closed 2026-11-09, runs 99998888/);
    assert.match(section, /Found by the bug hunt\n---\nFixed in the client/);
    assert.match(section, /Names earlier task 7b444070 \(done, closed 2026-10-20\): Stop asking/);
    assert.match(section, /## Keeps breaking/);
    assert.match(section, /A citation alone is not a regression/);
    assert.match(section, /^REGRESSION <task id> undoes <earlier task id>$/m);
  });

  it("reads a regression line however it is bulleted or quoted, and nothing that only resembles one", () => {
    const report = [
      "REGRESSION 11112222 undoes 7B444070",
      "- `REGRESSION 33334444 undoes 55556666`",
      "REGRESSION 11112222 undoes 7b444070 and also something else",
      "regression in 11112222",
      "NOTE 1 created x.md",
    ].join("\n");
    assert.deepEqual(parseRegressionLines(report), [
      { task: "11112222", earlier: "7b444070" },
      { task: "33334444", earlier: "55556666" },
    ]);
  });

  it("finds a repository's auto-memory where the CLI keeps it, and points the writer at it", () => {
    const home = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "uf-claude-"));
    try {
      const dir = pathMod.join(home, "projects", "-workspace-UsageFoundry", "memory");
      fsMod.mkdirSync(dir, { recursive: true });
      assert.equal(memoryDirOf("/workspace/UsageFoundry/", home), null, "an empty directory is no memory");
      fsMod.writeFileSync(pathMod.join(dir, "MEMORY.md"), "- [x](x.md)\n");
      assert.equal(memoryDirOf("/workspace/UsageFoundry/", home), dir);
      assert.equal(memoryDirOf("/workspace/Dockrac", home), null);
      const section = buildProjectSection([{ name: "UsageFoundry", runs: [], tasks: [], memoryDir: dir }], "2026-11-10");
      assert.match(section, /Claude Code memory directory is `[^`]+memory`\. Runs no longer load it/);
    } finally {
      fsMod.rmSync(home, { recursive: true, force: true });
    }
  });

  it("cuts a night's batches to fit one argument, oldest work first, and never below empty", () => {
    // The prompt is one argv string, and Linux refuses one over 128 KiB with
    // E2BIG: a night that does not fit writes nothing at all.
    const runs = (n: number): ProjectRun[] =>
      Array.from({ length: n }, (_, i) => ({
        runId: `r${i}`, repository: "/workspace/UsageFoundry", status: "completed", stopReason: null,
        needsReviewReason: null, landed: false, finishedAt: 100 - i, task: "t", report: "x".repeat(1_000),
      }));
    const big = [{ name: "UsageFoundry", runs: runs(30), tasks: [] }, { name: "Dockrac", runs: runs(5), tasks: [] }];
    const render = (b: readonly { runs: unknown[] }[]) => "y".repeat(b.reduce((n, x) => n + x.runs.length * 1_000, 0));
    const fitted = fitBatches(big, render, 20_000);
    assert.equal(render(fitted).length <= 20_000, true);
    assert.deepEqual(fitted.map((b) => [b.name, b.runs.length]), [["UsageFoundry", 15], ["Dockrac", 5]]);
    assert.equal(fitted[0].runs[0].runId, "r0", "the newest run is kept");
    assert.equal(big[0].runs.length, 30, "the batches passed in are not changed");
    assert.deepEqual(fitBatches(big, () => "z".repeat(50), 10), [], "nothing fits: nothing is shown, so nothing is claimed");
    // The real prompt, at the real limit, with the real caps.
    const real = buildDreamingPrompt([], "2026-11-10", fitBatches(big.map((b) => ({ ...b, runs: runs(20).map((r) => ({ ...r, report: "z".repeat(5_000), task: "t".repeat(2_000) })) })), (b) => buildDreamingPrompt([], "2026-11-10", b)));
    assert.equal(Buffer.byteLength(real, "utf8") <= MAX_RUN_PROMPT_BYTES, true);
  });

  it("cuts a night of multi-byte notes in bytes, and keeps a prompt at the limit", () => {
    // The bound both ends keep is UTF-8 bytes: the kernel refuses one argument
    // over 128 KiB, and `createRun` refuses a task over `MAX_RUN_PROMPT_BYTES`.
    // A night counted in characters could fit here and be refused there, which
    // records it as a refused night having written nothing.
    const euro = "€".repeat(1_000); // 1,000 characters, 3,000 bytes
    const runs = (n: number): ProjectRun[] =>
      Array.from({ length: n }, (_, i) => ({
        runId: `r${i}`, repository: "/workspace/UsageFoundry", status: "completed", stopReason: null,
        needsReviewReason: null, landed: false, finishedAt: 100 - i, task: "t", report: euro,
      }));
    const whole: ProjectBatch[] = [{ name: "UsageFoundry", runs: runs(40), tasks: [] }];
    const render = (batches: readonly { runs: unknown[] }[]) =>
      "€".repeat(batches.reduce((n, x) => n + x.runs.length, 0) * 1_000);
    const unfitted = render(whole);
    assert.ok(unfitted.length <= MAX_RUN_PROMPT_BYTES, "the premise: under the limit in characters");
    assert.ok(Buffer.byteLength(unfitted, "utf8") > MAX_RUN_PROMPT_BYTES, "over it in bytes");

    const fitted = fitBatches(whole, render);
    assert.ok(Buffer.byteLength(render(fitted), "utf8") <= MAX_RUN_PROMPT_BYTES);
    assert.ok(fitted[0].runs.length < 40, "it drops the oldest rather than hand a night over to `createRun` it will refuse");
    assert.equal(fitted[0].runs[0].runId, "r0", "the newest run is kept");

    // The limit itself is admitted, and one byte past it empties the night,
    // which is what `createRun` does with the same string.
    const one = [{ name: "UsageFoundry", runs: runs(1), tasks: [] }];
    // 1 ASCII byte + 33,333 three-byte characters: `MAX_RUN_PROMPT_BYTES` exactly.
    const atLimit = "a" + "€".repeat(33_333);
    assert.equal(Buffer.byteLength(atLimit, "utf8"), MAX_RUN_PROMPT_BYTES);
    assert.equal(fitBatches(one, () => atLimit).length, 1, "the limit itself is admitted");
    assert.deepEqual(
      fitBatches(one, () => `${atLimit}b`),
      [],
      "one byte over: nothing fits, so nothing is shown and nothing is claimed",
    );
  });

  it("knows a test by the layouts of the repositories here", () => {
    for (const p of ["src/lib/land.test.ts", "cmd/dockrac/daemon_test.go", "gui/tests/prune-test.sh", "tests/test_x.py", "Sources/AppTests.swift", "web/a.spec.tsx"]) {
      assert.equal(isTestPath(p), true, p);
    }
    for (const p of ["src/lib/land.ts", "docs/agent/testing.md", "scripts/test-reporter.mjs", "contest/x.go"]) {
      assert.equal(isTestPath(p), false, p);
    }
  });

  it("files a test task only when both fixes were read and neither changed a test", () => {
    assert.equal(regressionVerdict({ task: false, earlier: false }), "untested");
    assert.equal(regressionVerdict({ task: true, earlier: false }), "tested");
    assert.equal(regressionVerdict({ task: null, earlier: true }), "tested");
    assert.equal(regressionVerdict({ task: false, earlier: null }), "unknown");
    assert.equal(regressionVerdict({ task: null, earlier: null }), "unknown");
  });

  it("writes a brief a run can act on with no other context, and says what it rests on", () => {
    const body = regressionTaskBody(
      { id: "11112222-aaaa", title: "Sends status first again" },
      { id: "7b444070-bbbb", title: "Stop asking for the list" },
      "2026-11-10",
      "abcd0000-night",
    );
    assert.match(body, /Task 11112222 .* undid what task 7b444070/);
    assert.match(body, /Add a test that fails if 7b444070's fix is undone/);
    assert.match(body, /check both before working this/);
  });
});

describe("parseNoteLines", () => {
  it("reads the reporting line", () => {
    const got = parseNoteLines("NOTE 1 2 Areas/Tooling/Poppler.md", 2);
    assert.deepEqual([...got], [[1, "2 Areas/Tooling/Poppler.md"]]);
  });

  it("tolerates a bullet, backticks and stray spacing", () => {
    const got = parseNoteLines("- NOTE  2   `3 Resources/X.md` ", 2);
    assert.deepEqual([...got], [[2, "3 Resources/X.md"]]);
  });

  it("drops an item number nobody asked about", () => {
    // A ledger row pointing at a file for an item that was never sent is worse
    // than no row: it claims provenance the run cannot have had.
    assert.equal(parseNoteLines("NOTE 9 X.md", 2).size, 0);
    assert.equal(parseNoteLines("NOTE 0 X.md", 2).size, 0);
  });

  it("ignores prose that merely mentions the word", () => {
    assert.equal(parseNoteLines("I did not write a NOTE for item 1.", 2).size, 0);
  });

  it("keeps the note an item created over the hubs it edited to link it", () => {
    // The vault's orphan rule makes every new note two writes: the note, then a
    // hub that links it. The last line is therefore the hub on nearly every item
    // (45 of 49 in the 19 transcripts that were read), and recording it points
    // the retraction list at a file shared by every other item.
    const report = [
      "NOTE 1 created 1 Projects/Agent Error Memory/Unquoted Globs.md",
      "NOTE 1 edited 1 Projects/Agent Error Memory/Standing Failures in This Install.md",
      "NOTE 1 edited 1 Projects/Agent Error Memory/Agent Error Memory.md",
    ].join("\n");
    assert.deepEqual([...parseNoteLines(report, 1)], [[1, "1 Projects/Agent Error Memory/Unquoted Globs.md"]]);
  });

  it("does not depend on the hub being listed after the created note", () => {
    const got = parseNoteLines("NOTE 1 edited Hub.md\nNOTE 1 created New.md", 1);
    assert.deepEqual([...got], [[1, "New.md"]]);
  });

  it("falls back to the note an item grew when it created none", () => {
    const report = "NOTE 2 edited Existing.md\nNOTE 2 edited Hub.md";
    assert.deepEqual([...parseNoteLines(report, 2)], [[2, "Existing.md"]]);
  });

  it("keeps the first of several notes created for one item", () => {
    // A source note and a question note follow the note the item is about.
    const report = "NOTE 1 created Main.md\nNOTE 1 created Source.md";
    assert.deepEqual([...parseNoteLines(report, 1)], [[1, "Main.md"]]);
  });

  it("reads the verb through a bullet, a colon and backticks", () => {
    const got = parseNoteLines("- NOTE 2 Created: `3 Resources/X.md`", 2);
    assert.deepEqual([...got], [[2, "3 Resources/X.md"]]);
  });

  it("keeps the first line when no line says which note was created", () => {
    // The format before the verb existed, and still what an unreconciled run
    // recorded under it holds. Created-then-hub is the order every real report
    // used, so the first line is the better guess than the last.
    const got = parseNoteLines("NOTE 1 first.md\nNOTE 1 second.md", 1);
    assert.deepEqual([...got], [[1, "first.md"]]);
  });
});

/**
 * The decision half of the one-off that repairs rows attached while the parser
 * kept the last line of an item's report. A wrong answer here either leaves a
 * hub in the retraction list or moves a real note's path onto the wrong row, and
 * the pane shows a real file either way.
 */
describe("rederivedNotePaths", () => {
  const row = (signature: string, notePath: string | null, promptItem: number | null = null): ClaimedRow => ({
    signature,
    notePath,
    promptItem,
  });
  const report = [
    "Done.",
    "NOTE 1 created Notes/New.md",
    "NOTE 1 edited Hubs/Standing Failures.md",
    "NOTE 2 edited Notes/Existing.md",
    "NOTE 2 edited Hubs/Standing Failures.md",
  ].join("\n");

  it("replaces the hub the last-line parser stored with the note the item created", () => {
    const rows = [row("a", "Hubs/Standing Failures.md", 1), row("b", "Hubs/Standing Failures.md", 2)];
    assert.deepEqual(rederivedNotePaths(rows, report), [
      { signature: "a", notePath: "Notes/New.md" },
      { signature: "b", notePath: "Notes/Existing.md" },
    ]);
  });

  it("leaves a row that already holds the note the parser now chooses", () => {
    const rows = [row("a", "Notes/New.md", 1), row("b", "Notes/Existing.md", 2)];
    assert.deepEqual(rederivedNotePaths(rows, report), []);
  });

  it("leaves a row that has no path for the reconciler to attach", () => {
    assert.deepEqual(rederivedNotePaths([row("a", null, 1)], report), []);
  });

  it("changes nothing when the report no longer yields a line for the item", () => {
    // Retention trims events, and a reopened run can end on prose. Either way the
    // row's path is the only record left and must not be blanked or replaced.
    const rows = [row("a", "Hubs/Standing Failures.md", 1)];
    assert.deepEqual(rederivedNotePaths(rows, ""), []);
    assert.deepEqual(rederivedNotePaths(rows, "All finished, nothing to report."), []);
    assert.deepEqual(rederivedNotePaths(rows, "NOTE 2 created Notes/Other.md"), []);
  });

  it("does not touch a path the report never gave this item", () => {
    // Rows with no item number are matched by position, which is wrong once an
    // earlier row has been forgotten: item 2's row sits where item 1 was looked
    // up. Its path is not among item 1's lines, so it is not item 1's to replace.
    const rows = [row("b", "Hubs/Standing Failures.md", null)];
    assert.deepEqual(rederivedNotePaths(rows, "NOTE 1 created Notes/New.md\nNOTE 1 edited Hubs/Hub.md"), []);
  });

  it("repairs a legacy report with no verbs by keeping the first line", () => {
    const rows = [row("a", "Hub.md", null)];
    assert.deepEqual(rederivedNotePaths(rows, "NOTE 1 Note.md\nNOTE 1 Hub.md"), [
      { signature: "a", notePath: "Note.md" },
    ]);
  });

  it("is idempotent: applying its answer gives nothing further to change", () => {
    const rows = [row("a", "Hubs/Standing Failures.md", 1)];
    const [update] = rederivedNotePaths(rows, report);
    assert.deepEqual(rederivedNotePaths([row("a", update.notePath, 1)], report), []);
  });
});
