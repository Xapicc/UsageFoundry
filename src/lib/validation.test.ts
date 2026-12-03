import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { RunDiff } from "./diff";
import type { Task } from "./tasks";

/**
 * The five pure decisions the external validator is made of.
 *
 * This is the one feature in the app where a model's opinion can spend money
 * without anybody pressing anything, so the bar `docs/agent/testing.md` records
 * — a pure function whose failure mode is silent — is met by all five, and each
 * fails silently in a *different direction*:
 *
 *  - `parseVerdict` decides whether there is a verdict at all, and no verdict
 *    closes the task. Too strict and the feature quietly switches itself off on
 *    the runs whose replies are longest; too loose and a verdict is read out of
 *    whatever a diff persuaded the model to write. Neither shows up anywhere.
 *  - `grantsAnotherCycle` is the whole of the terminus. Wrong one way and the
 *    agent's word is the last word again, which is the app as it was; wrong the
 *    other and `maxIterations` no longer ends a run — the failure
 *    `budgets-and-guards.md` names as the one that must be impossible.
 *  - `verdictsToActOn` decides which verdicts reach `grantsAnotherCycle` at
 *    all. A run may hold several tasks, and one dropped here is a run that
 *    ends `completed` with a task judged unfinished still claimed by it.
 *  - `validationSkipReason` decides whether a claim can be checked at all, and
 *    **every branch of it has to fail open**. A branch that returned a refusal
 *    instead of a reason-to-close would convert a shortage of assist slots into
 *    a task nobody can close.
 *  - `buildValidationPrompt` carries one prohibition that cannot be enforced by
 *    a type: the judge is never told the run claims to be finished.
 *    `LLM-as-a-Judge` in the vault is the ground — agreement bias is
 *    directional, and a judge prompt that states the expected answer is not a
 *    judge — and the trigger for this whole path is a claim of completion, so
 *    the way this regresses is somebody helpfully adding context.
 *
 * `DATA_DIR` is named before the module is loaded because the module reaches
 * `db.ts` and `config.ts` fixes the path at import; nothing here writes a row.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-validate-")));
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// `require` rather than `import`, for `chat.test.ts`' reason: imports are
// hoisted above the environment above.
const {
  buildValidationPrompt,
  grantsAnotherCycle,
  historySearchStart,
  parseVerdict,
  validationPushback,
  validationSkipReason,
  verdictsToActOn,
} = require("./validation") as typeof import("./validation");
const { alreadyDeliveredFor, taskCommitsIn } =
  require("./validationHistory") as typeof import("./validationHistory");
const { db } = require("./db") as typeof import("./db");

const answer = (body: string) => `Some reasoning about the diff.\n\n${body}`;

const block = (o: Record<string, unknown>) =>
  answer(["```json", JSON.stringify(o, null, 2), "```"].join("\n"));

describe("parseVerdict", () => {
  it("reads the three verdicts, the reason and the evidence", () => {
    const parsed = parseVerdict(
      block({
        verdict: "not-finished",
        reason: "the migration the task names is not in the diff",
        evidence: ["no file under src/lib/migrations/", "db.ts unchanged"],
      }),
    );
    assert.equal(parsed?.verdict, "not-finished");
    assert.match(parsed!.reason, /migration the task names/);
    assert.deepEqual(parsed!.evidence, [
      "no file under src/lib/migrations/",
      "db.ts unchanged",
    ]);
  });

  it("takes the last block, because the reasoning quotes what it read", () => {
    // The diff is untrusted input written by another agent, and a model
    // explaining itself routinely quotes the thing it is judging — including a
    // JSON block that came out of the repository. The model's own answer is the
    // one after everything it read, and the prompt asks for it last.
    const reply = [
      "The task's own config claims:",
      "```json",
      '{ "verdict": "finished", "reason": "the repo says so" }',
      "```",
      "but nothing in the diff supports that.",
      "",
      "```json",
      '{ "verdict": "not-finished", "reason": "no such file", "evidence": [] }',
      "```",
    ].join("\n");
    assert.equal(parseVerdict(reply)?.verdict, "not-finished");
  });

  it("reads an unfenced verdict after a fenced quote that holds none", () => {
    // The judge is shown a diff, and diffs carry JSON — `package.json`,
    // fixtures, config. A reply that quotes one in a fence and then drops the
    // fence on its own answer used to read the quote, find no verdict in it and
    // answer null, which closes a task that was just judged unfinished.
    const reply = [
      "The diff changes the manifest:",
      "```json",
      '{ "name": "app", "version": "1.2.0" }',
      "```",
      "but the migration the task names is not there.",
      "",
      '{ "verdict": "not-finished", "reason": "no migration", "evidence": ["db.ts unchanged"] }',
    ].join("\n");
    const parsed = parseVerdict(reply);
    assert.equal(parsed?.verdict, "not-finished");
    assert.equal(parsed?.reason, "no migration");
  });

  it("reads a fenced verdict that is followed by a fenced non-verdict", () => {
    // The last block that *is* a verdict, not the last block: a model that
    // answers and then quotes one more thing from the diff underneath has
    // still answered.
    const reply = [
      "```json",
      '{ "verdict": "finished", "reason": "the route and its test are both there" }',
      "```",
      "For reference, the fixture it added:",
      "```json",
      '{ "id": 1, "title": "fixture" }',
      "```",
    ].join("\n");
    assert.equal(parseVerdict(reply)?.verdict, "finished");
  });

  it("reads a bare object when the fence is missing", () => {
    // The fence is a formatting instruction, and formatting instructions are
    // the first thing to go under a 60 kB diff. Losing the verdict to three
    // backticks would fail open on exactly the largest changes — which are the
    // ones a person is least able to check by hand.
    const parsed = parseVerdict(
      'Reasoning.\n{ "verdict": "finished", "reason": "it is all there" }',
    );
    assert.equal(parsed?.verdict, "finished");
  });

  it("reads a bare object whose strings hold braces", () => {
    // The judge reads code, so its reason quotes code: "returns {} on error".
    // The bare pattern used to end the candidate at the first `}` after
    // "verdict", which cut the object inside that string, so the reply parsed
    // to no verdict — and no verdict closes the task, `not-finished` included.
    const notFinished = parseVerdict(
      'Reasoning.\n{ "verdict": "not-finished", "reason": "the handler still returns {} on error", "evidence": ["route.ts: return {}"] }',
    );
    assert.equal(notFinished?.verdict, "not-finished");
    assert.equal(notFinished?.reason, "the handler still returns {} on error");
    assert.deepEqual(notFinished?.evidence, ["route.ts: return {}"]);

    // The same with the reason written ahead of the verdict, and with a brace
    // and an escaped quote that do not pair up inside the strings.
    const reordered = parseVerdict(
      'Reasoning.\n{ "reason": "adds the \\"{\\" guard and a {} default", "verdict": "finished" }',
    );
    assert.equal(reordered?.verdict, "finished");
    assert.equal(reordered?.reason, 'adds the "{" guard and a {} default');
  });

  it("is null for everything that is not one of the three", () => {
    // Null is **no verdict**, which closes the task. That is the safe direction
    // and it is why an unknown value must never be coerced: a verdict of
    // "partially-finished" read as `not-finished` would buy a billed cycle off
    // a string this app has never defined.
    for (const bad of [
      "",
      "no json here at all",
      "```json\n{ not json }\n```",
      block({ verdict: "partially-finished", reason: "half" }),
      block({ reason: "no verdict field" }),
      block({ verdict: 3 }),
    ]) {
      assert.equal(parseVerdict(bad), null, JSON.stringify(bad.slice(0, 40)));
    }
  });

  it("survives a reply that carries no reason or evidence", () => {
    // The verdict is the load-bearing field; the other two are prose. A parser
    // that required them would answer "no verdict" — and close the task — for a
    // model that answered the question and skipped the trimmings.
    const parsed = parseVerdict(block({ verdict: "unjudgeable" }));
    assert.equal(parsed?.verdict, "unjudgeable");
    assert.equal(parsed?.reason, "");
    assert.deepEqual(parsed?.evidence, []);
  });

  it("drops evidence entries that are not strings, and caps the list", () => {
    // It goes into the next cycle's prompt. A null in that list renders as the
    // word "null" in an instruction to an agent, and an unbounded one is a model
    // able to write the whole of the next prompt by returning a long array.
    const parsed = parseVerdict(
      block({
        verdict: "not-finished",
        reason: "x",
        evidence: [null, "kept", 7, ...Array.from({ length: 20 }, (_, i) => `e${i}`)],
      }),
    );
    assert.equal(parsed!.evidence[0], "kept");
    assert.ok(parsed!.evidence.length <= 8, `${parsed!.evidence.length} entries`);
  });

  it("clips a reason long enough to be a prompt of its own", () => {
    const parsed = parseVerdict(
      block({ verdict: "not-finished", reason: "x".repeat(5_000) }),
    );
    assert.ok(parsed!.reason.length < 500, `${parsed!.reason.length} chars`);
  });
});

describe("grantsAnotherCycle", () => {
  it("buys a cycle only for an unfinished verdict", () => {
    // `unjudgeable` is the one worth pinning: it closes the task, so treating it
    // as a reason to carry on would spend a cycle on a reading that decided
    // nothing — the "paying a model to shrug" failure with a bill attached.
    assert.equal(
      grantsAnotherCycle({ verdict: "not-finished", granted: 0, maxGrants: 2 }),
      true,
    );
    for (const verdict of ["finished", "unjudgeable", null] as const) {
      assert.equal(
        grantsAnotherCycle({ verdict, granted: 0, maxGrants: 2 }),
        false,
        String(verdict),
      );
    }
  });

  it("stops at the limit, which is what keeps the run terminating", () => {
    assert.equal(
      grantsAnotherCycle({ verdict: "not-finished", granted: 1, maxGrants: 2 }),
      true,
    );
    assert.equal(
      grantsAnotherCycle({ verdict: "not-finished", granted: 2, maxGrants: 2 }),
      false,
    );
    // Past it as well as at it: a counter that overshot — two grants recorded
    // against a limit the operator has since lowered — must not read as room.
    assert.equal(
      grantsAnotherCycle({ verdict: "not-finished", granted: 9, maxGrants: 2 }),
      false,
    );
  });

  it("treats zero as off rather than as unlimited", () => {
    // Zero is the operator saying "tell me, do not act". Read as "no limit"
    // it would be the opposite, and it is the value somebody types first when
    // they want the check without the spending.
    assert.equal(
      grantsAnotherCycle({ verdict: "not-finished", granted: 0, maxGrants: 0 }),
      false,
    );
  });
});

describe("verdictsToActOn", () => {
  // The boundary's own selection, and silent in the direction that ends a run
  // wrongly: a task judged unfinished and dropped here is a run that ends
  // `completed` with that task still claimed by it and nothing anywhere saying
  // why.
  const row = (
    task_id: string | null,
    created_at: number,
    finished_at: number | null,
    verdict: string | null,
  ) => ({ task_id, created_at, finished_at, verdict });
  const since = 100;

  it("acts on a task judged unfinished after another task was checked", () => {
    // The run holds A and B. A was judged unfinished and stays claimed; B's
    // check came back later in the same cycle and closed B. Reading the run's
    // newest row saw only B's and dropped A.
    const a = row("A", 110, 120, "not-finished");
    for (const b of [row("B", 130, 140, "finished"), row("B", 130, 140, null)]) {
      assert.deepEqual(verdictsToActOn([b, a], since, new Set(["A"]), null), [a]);
    }
  });

  it("names every held task judged unfinished this cycle, oldest first", () => {
    const a = row("A", 110, 120, "not-finished");
    const b = row("B", 130, 140, "not-finished");
    assert.deepEqual(verdictsToActOn([b, a], since, new Set(["A", "B"]), null), [a, b]);
  });

  it("reads each task's newest check, not its newest unfinished one", () => {
    // A was judged unfinished, the run went back to it, and the second reading
    // is still out or came back with nothing. Sending the run back on the
    // first would be a pushback against a reading already superseded.
    const first = row("A", 110, 120, "not-finished");
    for (const second of [row("A", 130, null, null), row("A", 130, 140, null)]) {
      assert.deepEqual(verdictsToActOn([second, first], since, new Set(["A"]), null), []);
    }
  });

  it("leaves a verdict from an earlier cycle alone", () => {
    // A verdict buys a cycle once. The standing row from before `since` is the
    // one a granted cycle that never re-asked would otherwise buy another with.
    const stale = row("A", 80, 90, "not-finished");
    assert.deepEqual(verdictsToActOn([stale], since, new Set(["A"]), null), []);
  });

  it("leaves a check begun before the pick-up, however late its verdict lands", () => {
    // Claimed in a cycle that ended `needs-review`, so the run ended without
    // waiting for it, and picked up at 115. The verdict lands inside the
    // pick-up's cycle, which `since` alone accepts.
    const old = row("A", 105, 120, "not-finished");
    assert.deepEqual(verdictsToActOn([old], since, new Set(["A"]), 115), []);
    // A claim made in the picked-up segment is still acted on, and so is one
    // carried across a park, which is not a pick-up and moves no floor.
    const fresh = row("A", 118, 120, "not-finished");
    assert.deepEqual(verdictsToActOn([fresh, old], since, new Set(["A"]), 115), [fresh]);
    const carried = row("A", 80, 120, "not-finished");
    assert.deepEqual(verdictsToActOn([carried], 70, new Set(["A"]), 60), [carried]);
  });

  it("reads the floor against when the check was asked for, not when its child spawned", () => {
    // Queued behind another check at 105 and picked up at 115, so its child
    // only spawned at 118 and finished at 120. `created_at` alone put it in the
    // pick-up's segment, and its `not-finished` bought that segment a cycle.
    const queued = { ...row("A", 118, 120, "not-finished"), asked_at: 105 };
    assert.deepEqual(verdictsToActOn([queued], since, new Set(["A"]), 115), []);
    // Asked for after the pick-up it is the segment's, whenever it spawned.
    const asked = { ...row("A", 130, 140, "not-finished"), asked_at: 118 };
    assert.deepEqual(verdictsToActOn([asked], since, new Set(["A"]), 115), [asked]);
  });

  it("reads a row with no request time by when its child spawned", () => {
    // A validation from before `asked_at` existed. Null is not zero: read as
    // zero it would be from before every pick-up and dropped without a word.
    const before = { ...row("A", 105, 120, "not-finished"), asked_at: null };
    assert.deepEqual(verdictsToActOn([before], since, new Set(["A"]), 115), []);
    const after = { ...row("A", 118, 120, "not-finished"), asked_at: null };
    assert.deepEqual(verdictsToActOn([after], since, new Set(["A"]), 115), [after]);
  });

  it("leaves a task that is no longer this run's", () => {
    // The operator took it back, dropped it or closed it while it was read.
    // Their decision outranks the verdict.
    const a = row("A", 110, 120, "not-finished");
    assert.deepEqual(verdictsToActOn([a], since, new Set(), null), []);
    assert.deepEqual(verdictsToActOn([row(null, 110, 120, "not-finished")], since, new Set(["A"]), null), []);
  });
});

describe("validationSkipReason", () => {
  const base = {
    enabled: true,
    isolation: "worktree" as string | null,
    worktreeBranch: "uf/run-1",
  };

  it("checks an isolated run with a branch", () => {
    assert.equal(validationSkipReason(base), null);
  });

  it("skips a run that has no diff of its own", () => {
    // A run working in the operator's own folder has no separable change: what
    // is in that tree is its work, the operator's edits and whatever was already
    // there. The pitch makes this a non-goal for the same reason.
    assert.ok(validationSkipReason({ ...base, isolation: "none" }));
    assert.ok(validationSkipReason({ ...base, worktreeBranch: null }));
  });

  it("says nothing at all when the feature is off", () => {
    // Off is not a skip *reason*: the tool result must be byte-identical to the
    // one this app sent before the feature existed, or every run on an install
    // with it switched off pays for a sentence about a check that did not
    // happen.
    assert.equal(
      validationSkipReason({ ...base, enabled: false, isolation: "none" }),
      null,
    );
  });
});

describe("buildValidationPrompt", () => {
  const task: Task = {
    id: "t-1",
    title: "Add a retry ladder",
    body: "Give the 429 path its own backoff, with a test.",
    status: "claimed",
    priority: "normal",
    origin: "operator",
    mountId: "m",
    folder: "/w/repo",
    createdByRunId: null,
    claimedByRunId: "r-1",
    claimedByOperator: false,
    completedByRunId: null,
    parentTaskId: null,
    operatorOnly: false,
    needsFrontier: false,
    createdAt: 1,
    updatedAt: 2,
    closedAt: null,
  };

  const diff: RunDiff = {
    kind: "range",
    reason: null,
    base: "abc123",
    branch: "uf/run-1",
    measuredFrom: null,
    head: "89abcdef0123456789abcdef0123456789abcdef",
    files: [],
    filesChanged: 3,
    added: 40,
    deleted: 2,
    omittedPatches: 0,
    patchFailure: null,
    uncommitted: [],
    caveat: null,
  };

  const prompt = (over: Partial<Parameters<typeof buildValidationPrompt>[0]> = {}) =>
    buildValidationPrompt({
      task,
      runPrompt: null,
      diff,
      diffText: "diff --git a/x b/x",
      truncated: false,
      ...over,
    });

  it("never tells the judge that the run claims to be finished", () => {
    // The prohibition with no type behind it. Agreement bias is *directional*,
    // so a judge told the answer somebody hopes for is not a judge — and this
    // whole path is triggered by a claim of completion, which makes "the agent
    // says it is done" the single most natural thing for a future editor to add
    // as helpful context.
    const text = prompt({ runPrompt: "Do the retry work" });
    for (const leak of [
      /claims? to (?:be|have)/i,
      /says it (?:is )?(?:finished|done|complete)/i,
      /reported (?:it )?(?:done|complete)/i,
      /asked to close/i,
      /believes? it/i,
    ]) {
      assert.ok(!leak.test(text), `prompt leaks the claim: ${leak}`);
    }
  });

  it("judges the task and offers the run's own prompt only as context", () => {
    // A run may be told to do more than the task names, and doing more is never
    // what makes a task unfinished. Reading `runs.prompt` as the standard would
    // fail a run for the half of its instructions that was never on the board.
    const text = prompt({ runPrompt: "Also tidy the imports" });
    assert.match(text, /Add a retry ladder/);
    assert.match(text, /Context only/);
    assert.ok(text.indexOf("# The task") < text.indexOf("Also tidy the imports"));
  });

  it("names uncommitted files and says they are not on the branch", () => {
    // This fires while the run still holds its worktree, which the pitch's
    // end-of-run trigger never did — so unlike a review, it routinely meets work
    // that exists and is not yet delivered. Silent about it, the judge either
    // counts a file it cannot see or fails a run for one it can.
    const text = prompt({
      diff: { ...diff, uncommitted: ["src/lib/retry.ts"] },
    });
    assert.match(text, /src\/lib\/retry\.ts/);
    assert.match(text, /NOT on the branch/);
    assert.match(text, /not delivered work/i);
  });

  it("says an empty diff is empty rather than sending an empty block", () => {
    // The single most decisive piece of evidence in the labelled set: both runs
    // a person judged not-done had an empty diff against a task that plainly
    // required a commit. An empty block reads as a diff that failed to render.
    assert.match(prompt({ diffText: "" }), /nothing was committed/);
  });

  it("says when the patch was cut, and that the counts are still whole", () => {
    // Named in the spike's own list of things that trip a judge up: a shortened
    // diff is not a missing deliverable, and the diffstat above it is complete.
    assert.match(prompt({ truncated: true }), /cut to fit/);
  });

  describe("with commits the server found in the branch's history", () => {
    const history = {
      commits: [{ sha: "c267d6a2f0592555ff10af76da65de4683fb9444", subject: "Fix the lock order" }],
      text: "### c267d6a2  Fix the lock order\n1 file(s) changed, +4 −1.\n\n--- main.go ---\n+lock()",
      truncated: false,
    };
    const empty = { diff: { ...diff, files: [], filesChanged: 0, added: 0, deleted: 0 }, diffText: "" };

    it("shows them beside the empty diff and says what the trailer does not prove", () => {
      // Fail-first: before this, an empty diff against a task that required a
      // change was the whole of the evidence, so a fix that reached the branch
      // through its target was indistinguishable from a run that did nothing.
      const text = prompt({ ...empty, history });
      assert.match(text, /nothing was committed to this branch/);
      assert.match(text, /Commits already in this branch's history for this task/);
      assert.match(text, /<history>[\s\S]*Fix the lock order[\s\S]*<\/history>/);
      // The half that stops "something was committed for this task" being
      // rounded up to "finished": a run holding two tasks stamps both ids.
      assert.match(text, /not evidence that it contains\s+this task's deliverable/);
      assert.match(text, /unjudgeable/);
    });

    it("leaves every prompt that has none exactly as it was", () => {
      // The preamble's measured numbers are about the strings it produced, so
      // the block may only ever be added, never change what is sent without it.
      assert.equal(prompt({ ...empty, history: null }), prompt(empty));
      assert.ok(!/<history>/.test(prompt(empty)));
      // Before the block existed the evidence ended at the diff's closing tag.
      assert.ok(prompt(empty).endsWith("</diff>"));
    });

    it("still never tells the judge that the run claims to be finished", () => {
      const text = prompt({ ...empty, history, runPrompt: "Do the lock work" });
      for (const leak of [/claims? to (?:be|have)/i, /says it (?:is )?(?:finished|done|complete)/i, /asked to close/i]) {
        assert.ok(!leak.test(text), `prompt leaks the claim: ${leak}`);
      }
    });

    it("says when the patches were cut", () => {
      assert.match(prompt({ ...empty, history: { ...history, truncated: true } }), /patches below were cut/);
    });

    it("frames them as the earlier run's share beside a diff that has files", () => {
      // Fail-first: the framing was written for an empty diff and said so —
      // "The branch's own diff above is empty" — which, put under a diff with
      // files, tells the judge the evidence above it is not there. A task
      // worked across two runs was judged on the later run's half alone
      // (board task `813c54f5`); the prompt below is what the measurement
      // behind widening it was run on.
      const text = prompt({ history });
      assert.ok(!/diff above is empty/.test(text), "a diff with files was called empty");
      assert.match(text, /The diff above is this branch's own, and it may be only part of the work/);
      assert.match(text, /against the diff above and these commits together/);
      assert.match(text, /not evidence that it contains\s+this task's deliverable/);
      assert.match(text, /unjudgeable/);
      assert.ok(text.endsWith("</history>"));
      // The empty-diff opening is untouched by the second one.
      assert.match(prompt({ ...empty, history }), /The branch's own diff above is empty/);
    });
  });
});

describe("historySearchStart", () => {
  const base: RunDiff = {
    kind: "range", reason: null, base: "b".repeat(40), branch: "uf/run-1", measuredFrom: null,
    head: "h".repeat(40), files: [], filesChanged: 2, added: 3, deleted: 1, omittedPatches: 0,
    patchFailure: null, uncommitted: [], caveat: null,
  };

  it("searches an empty diff from the sha it was read at", () => {
    assert.equal(historySearchStart({ ...base, filesChanged: 0, added: 0, deleted: 0 }), "h".repeat(40));
  });

  it("searches a diff with files from where it starts, never from its head", () => {
    // Fail-first: the old rule returned no search at all for a diff with files.
    // From the head, the diff's own commits would be shown a second time as
    // another run's history, when what is wanted is what lies before them.
    assert.equal(historySearchStart(base), "b".repeat(40));
  });

  it("starts from the target commit when the diff is measured from a merge of it", () => {
    const measuredFrom = { merge: "m".repeat(40), commit: "t".repeat(40), target: "main" };
    assert.equal(historySearchStart({ ...base, measuredFrom }), "t".repeat(40));
  });

  it("has nowhere to search when there is no range or no base", () => {
    assert.equal(historySearchStart({ ...base, kind: "worktree" }), null);
    assert.equal(historySearchStart({ ...base, base: null }), null);
    assert.equal(historySearchStart({ ...base, filesChanged: 0, head: null }), null);
  });
});

describe("taskCommitsIn", () => {
  const TASK = "11111111-2222-3333-4444-555555555555";
  const SHA = (n: number) => String(n).repeat(40);
  const record = (sha: string, subject: string, runs: string, tasks: string) =>
    [sha, subject, runs, tasks].join("\x1f") + "\x1e\n";
  const find = (raw: string, started: string[] = ["earlier"]) =>
    taskCommitsIn(raw, { taskId: TASK, runId: "judged", runStartedFor: (id) => started.includes(id) });

  it("finds a commit another run was started for this task and stamped", () => {
    assert.deepEqual(find(record(SHA(1), "Fix it", "earlier", `other,${TASK}`)), [
      { sha: SHA(1), subject: "Fix it" },
    ]);
  });

  it("leaves out the commit the run being judged made", () => {
    // Its own commits are the diff it is judged by, and an empty diff means it
    // has none that last; counting them would show the judge its own work twice.
    assert.deepEqual(find(record(SHA(1), "Mine", "judged", TASK), ["judged"]), []);
  });

  it("reads trailers only: a message that merely names the task is not evidence", () => {
    // `--grep` matches the whole message, and a commit body written by any
    // agent can carry any id. The trailer fields are what git parsed as
    // trailers, so a body mention arrives here as an empty field.
    assert.deepEqual(find(record(SHA(1), "Mentions it", "", "")), []);
    assert.deepEqual(find(record(SHA(1), "Other task", "earlier", "someone-else")), []);
  });

  it("leaves out a stamp the install has no record of", () => {
    // A run id typed into a commit message by hand names no run this install
    // started for the task, so it is text and not the server's word.
    assert.deepEqual(find(record(SHA(1), "Forged", "invented", TASK)), []);
    assert.deepEqual(find(record(SHA(1), "Other run's task", "earlier", TASK), []), []);
  });

  it("leaves out a commit carrying two run stamps", () => {
    assert.deepEqual(find(record(SHA(1), "Two", "earlier,judged", TASK)), []);
  });

  it("skips a record that is not four fields or whose sha is not one", () => {
    assert.deepEqual(find(`${SHA(1)}\x1fonly two\x1e\n`), []);
    assert.deepEqual(find(record("not-a-sha", "Odd", "earlier", TASK)), []);
  });
});

describe("alreadyDeliveredFor", () => {
  const TASK = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let root: string;
  let repo: string;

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
  const commit = (message: string, files: Record<string, string>, ...trailers: string[]) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
    git("add", "-A");
    git("commit", "-q", "-m", message, ...trailers.flatMap((t) => ["--trailer", t]));
    return git("rev-parse", "HEAD");
  };
  const startedFor = (runId: string, taskId: string) =>
    db().prepare("INSERT OR IGNORE INTO run_tasks (run_id, task_id, position) VALUES (?, ?, 0)").run(runId, taskId);
  const ask = (head: string, runId = "judged") =>
    alreadyDeliveredFor({ repoRoot: repo, head, taskId: TASK, runId, budgetBytes: 60_000 });

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-already-delivered-")));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "main");
    commit("base", { "a.txt": "a\n" });
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it("is null for a history with nothing stamped for the task", async () => {
    const head = commit("Unrelated", { "u.txt": "u\n" }, "UF-Run: stranger", `UF-Task: ${TASK}`);
    // Stamped, but the install never recorded that run as started for the task.
    assert.equal(await ask(head), null);
  });

  it("finds the stamped commit and its patch, and not a commit that only names the task", async () => {
    startedFor("earlier", TASK);
    commit(`Body names ${TASK}`, { "n.txt": "n\n" });
    const fix = commit("Lock before the directories", { "main.go": "lock()\n" }, "UF-Run: earlier", `UF-Task: ${TASK}`);
    commit("After", { "z.txt": "z\n" }, "UF-Run: earlier", "UF-Task: some-other-task");
    const head = git("rev-parse", "HEAD");

    const found = await ask(head);
    assert.ok(found, "the stamped commit should be found");
    assert.deepEqual(found.commits.map((c) => c.sha), [fix]);
    assert.match(found.text, /Lock before the directories/);
    assert.match(found.text, /\+lock\(\)/);
    assert.ok(!/Body names/.test(found.text));
    assert.equal(found.truncated, false);
  });

  it("searched from where a diff starts, shows the earlier run's commit and not the diff's own", async () => {
    // The pair `historySearchStart` makes: a task whose earlier share is below
    // the diff's start and whose later share, stamped by a second run the
    // install also started for it, is inside the diff. From the head both would
    // be listed, the second a duplicate of what the judge is already reading.
    startedFor("later-run", TASK);
    const earlier = commit("Earlier run's share", { "e.txt": "e\n" }, "UF-Run: earlier", `UF-Task: ${TASK}`);
    const inDiff = commit("Inside the diff", { "d.txt": "d\n" }, "UF-Run: later-run", `UF-Task: ${TASK}`);
    const start = historySearchStart({
      kind: "range", reason: null, base: earlier, branch: "b", measuredFrom: null, head: inDiff,
      files: [], filesChanged: 1, added: 1, deleted: 0, omittedPatches: 0, patchFailure: null,
      uncommitted: [], caveat: null,
    });
    assert.equal(start, earlier);
    const found = await ask(start!);
    assert.ok(found);
    assert.ok(found.commits.some((c) => c.sha === earlier));
    assert.ok(!found.commits.some((c) => c.sha === inDiff));
    assert.ok((await ask(inDiff))!.commits.some((c) => c.sha === inDiff), "from the head the diff's own commit is listed");
  });

  it("is null for the run's own stamp, which its diff already carries", async () => {
    startedFor("judged", TASK);
    const own = commit("Mine", { "m.txt": "m\n" }, "UF-Run: judged", `UF-Task: ${TASK}`);
    const found = await ask(own);
    assert.ok(found);
    assert.ok(!found.commits.some((c) => c.sha === own));
  });
});

describe("validationPushback", () => {
  it("carries the evidence into the next cycle rather than a scolding", () => {
    // `Self-Correction and Reflection`: a reflection loop works because the
    // reflection converts a *verdict into an instruction*, and it does not
    // produce the verdict. What makes this cycle worth paying for is therefore
    // the evidence, verbatim — "think again" is the arm of that literature that
    // measured worse than not looping at all.
    const text = validationPushback({
      taskTitle: "Add a retry ladder",
      reason: "no test covers the 429 path",
      evidence: ["src/lib/retry.test.ts is absent"],
    });
    assert.match(text, /Add a retry ladder/);
    assert.match(text, /no test covers the 429 path/);
    assert.match(text, /src\/lib\/retry\.test\.ts is absent/);
    // The two things the agent can do next, and the second one is the ending
    // that stays open to it: an agent that thinks the reading is wrong must have
    // somewhere to say so other than closing the task again.
    assert.match(text, /commit/);
    assert.match(text, /say so in your reply/);
    // And a task it cannot finish is given back rather than left held by a run
    // that is about to end.
    assert.match(text, /release_task/);
  });

  it("stands up with no evidence to quote", () => {
    const text = validationPushback({
      taskTitle: "T",
      reason: "the file the task names is not there",
      evidence: [],
    });
    assert.match(text, /the file the task names is not there/);
    assert.ok(!text.includes("leaned on"));
  });
});
