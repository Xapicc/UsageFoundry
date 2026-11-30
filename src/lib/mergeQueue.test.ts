import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isQueueActive,
  planItem,
  refusesEveryLaterResolution,
  selectHistoryBatches,
  selectQueueBatches,
  type BatchSummary,
  type QueueStatus,
} from "./mergeQueue";
import type { LandState } from "./land";
import { evaluateInstallBudget } from "./budget";
import { assistBudgetRefusal, SHUTDOWN_REFUSAL } from "./review";

/**
 * Covers the queue's two pure decisions and nothing else.
 *
 * `planItem` is what the worker does with one branch: whether to write into a
 * directory a person owns, whether to spend their money reconciling a branch
 * first, and whether the problem it just hit is one every branch behind this one
 * will hit too. Each of those is expensive to get wrong in a different way — a
 * merge nobody sanctioned, a billed resolution for a merge that was going to be
 * refused anyway, or ten identical refusals scrolling past because the queue
 * kept trying against a checkout that was never going to accept any of them.
 *
 * `selectQueueBatches` is what the operator can see and therefore stop. The
 * worker drains every queued row whatever batch it belongs to, so a batch left
 * out of this answer goes on merging into the operator's checkout with nothing
 * on the page naming it — and `cancelBatch` is scoped by `batch_id`, so a batch
 * the page cannot name is a batch nobody can cancel. Both failures are silent:
 * the page renders a shorter list, correctly, and says nothing about the merges
 * missing from it.
 */

const base: LandState = {
  runId: "r1",
  runStatus: "completed",
  branch: "uf/repo-1234abcd",
  chain: [{ runId: "r1", status: "completed", iterations: 1, refundedCycles: 0 }],
  target: "main",
  targetInferred: false,
  branchExists: true,
  ahead: 2,
  behind: 0,
  merged: false,
  landedUnchanged: false,
  preview: { outcome: "clean" },
  checkout: {
    path: "/workspace/repo",
    headBranch: "main",
    dirty: false,
    readable: true,
    merging: false,
  },
  pending: null,
  blocked: null,
  verifySwitch: null,
  certification: { required: false },
  seeded: { ok: true, paths: [] },
  resolveBlocked: null,
  resolveGateRefusal: null,
  landedAt: null,
  landedInto: null,
  landedStrategy: null,
};

const conflict: LandState = {
  ...base,
  preview: {
    outcome: "conflict",
    files: [
      {
        path: "src/auth.ts",
        type: "contents",
        message: null,
        regions: [],
        regionsOmitted: 0,
        regionsRead: true,
      },
    ],
  },
  blocked: "Merging into main conflicts in 1 file(s). Resolve them on the branch first.",
};

const open = { autoResolve: true, resolutionsRefused: null };

describe("planItem", () => {
  it("lands a branch that is ready", () => {
    assert.deepEqual(planItem(base, open), { action: "land" });
  });

  it("lands a row whose reused checkout the press will switch, and fails one it cannot", () => {
    // The card's verdict is the queue's: `landState` stops calling a switchable
    // slot blocked, so the row reaches `landRun`, which does the switch. One
    // that cannot be switched is blocked in the press's own sentence.
    const switchable = { ...base, verifySwitch: { path: "/w/slot-1", holds: "uf/later" } };
    assert.deepEqual(planItem(switchable, open), { action: "land" });

    const refusal = "It was not switched back to uf/repo-1234abcd, because a run is working in it.";
    assert.deepEqual(planItem({ ...base, blocked: refusal }, open), {
      action: "fail",
      reason: refusal,
    });
  });

  it("resolves a conflict when that was authorised", () => {
    assert.deepEqual(planItem(conflict, open), { action: "resolve" });
  });

  it("fails a conflict rather than spending when it was not", () => {
    const plan = planItem(conflict, { autoResolve: false, resolutionsRefused: null });
    assert.equal(plan.action, "fail");
    assert.match(plan.action === "fail" ? plan.reason : "", /conflicts in 1 file/);
  });

  it("fails a conflicting chain link its owner lands rather than paying to resolve it", () => {
    // `landRefusal` names the owner before it asks about the conflict, so a
    // resolution bought here is followed by the same refusal at the land.
    const ownerRefusal =
      "Run r2 carries this branch on from here and is the one that lands it (it is completed).";
    const plan = planItem(
      {
        ...conflict,
        chain: [
          { runId: "r1", status: "completed", iterations: 1, refundedCycles: 0 },
          { runId: "r2", status: "completed", iterations: 1, refundedCycles: 0 },
        ],
        blocked: ownerRefusal,
      },
      open,
    );
    assert.deepEqual(plan, { action: "fail", reason: ownerRefusal });
  });

  it("fails a conflicting local-model branch rather than paying to resolve it, even one approved", () => {
    // The approval is of the tip as it stands, and the resolution would be a
    // new tip, so the certification gate refuses the land that follows it.
    const plan = planItem(
      {
        ...conflict,
        certification: {
          required: true,
          localRuns: ["local123-run"],
          tip: "abc",
          review: { id: "v1", status: "completed", verdict: "approve", headSha: "abc", model: null, checkedBy: "model", truncated: false, unread: [] },
        },
      },
      open,
    );
    assert.equal(plan.action, "fail");
    const reason = plan.action === "fail" ? plan.reason : "";
    assert.match(reason, /conflicts in 1 file/);
    assert.match(reason, /local model wrote \(run local123\).*none was attempted/);
  });

  it("fails a conflicting branch that carries a seeded file rather than paying to resolve it", () => {
    // `landRun` refuses it whatever the resolution does, and taking the file
    // out of the branch's history rewrites what would have been resolved.
    const plan = planItem({ ...conflict, seeded: { ok: true, paths: [".env"] } }, open);
    assert.equal(plan.action, "fail");
    const reason = plan.action === "fail" ? plan.reason : "";
    assert.match(reason, /conflicts in 1 file/);
    assert.match(reason, /uf\/repo-1234abcd carries \.env, which this app copies into every checkout/);
  });

  it("fails a conflicting branch the verify gate refuses rather than paying to resolve it", () => {
    // A resolution touches neither the slot's uncommitted paths nor a detached
    // HEAD, so `landRun` stops at the gate after the resolution was paid for.
    const gate = "A verify command is configured, but 1 path(s) in /slot are not committed: notes.txt.";
    const plan = planItem({ ...conflict, resolveGateRefusal: gate }, open);
    assert.equal(plan.action, "fail");
    const reason = plan.action === "fail" ? plan.reason : "";
    assert.match(reason, /conflicts in 1 file/);
    assert.ok(reason.endsWith(gate), reason);
  });

  it("stops trying to resolve once one refusal applies to all of them", () => {
    // A window at its ceiling refuses every later resolution identically, and
    // each attempt costs a full transcript scan to find that out again.
    const plan = planItem(conflict, {
      autoResolve: true,
      resolutionsRefused: "Your 5-hour window is already at the ceiling you set.",
    });
    assert.equal(plan.action, "fail");
    assert.match(plan.action === "fail" ? plan.reason : "", /ceiling/);
  });

  it("halts the repository on a dirty checkout rather than failing one branch", () => {
    const plan = planItem(
      { ...base, checkout: { ...base.checkout!, dirty: true }, blocked: "dirty" },
      open,
    );
    assert.equal(plan.action, "halt");
    assert.match(plan.action === "halt" ? plan.reason : "", /uncommitted changes/);
  });

  it("halts on a checkout left mid-merge, which reads as clean", () => {
    // A MERGE_HEAD over an unchanged tree is what a land refused at the index
    // lock leaves when its abort meets the lock too; read as clean, the next
    // row merged into it and failed on git's "You have not concluded your merge".
    const plan = planItem(
      { ...base, checkout: { ...base.checkout!, merging: true }, blocked: "merging" },
      open,
    );
    assert.equal(plan.action, "halt");
    assert.match(plan.action === "halt" ? plan.reason : "", /middle of a merge/);
  });

  it("halts on a checkout standing on the wrong branch", () => {
    const plan = planItem(
      {
        ...base,
        checkout: { ...base.checkout!, headBranch: "feature/other" },
        blocked: "wrong branch",
      },
      open,
    );
    assert.equal(plan.action, "halt");
    assert.match(plan.action === "halt" ? plan.reason : "", /feature\/other/);
  });

  it("treats an unreadable checkout as a halt, not as one branch's problem", () => {
    const plan = planItem(
      {
        ...base,
        checkout: { ...base.checkout!, readable: false, dirty: true },
        blocked: "unreadable",
      },
      open,
    );
    assert.equal(plan.action, "halt");
  });

  it("checks the checkout before the conflict, so a doomed merge is never paid for", () => {
    // `landRefusal` names the conflict first, which is right for "why can this
    // not be landed". Resolving here would bill a model to reconcile a branch
    // into a checkout that is going to refuse the merge regardless.
    const plan = planItem(
      { ...conflict, checkout: { ...base.checkout!, dirty: true } },
      open,
    );
    assert.equal(plan.action, "halt");
  });

  it("fails, never halts, while the run itself is still going", () => {
    // Its own branch is the problem and the ones behind it are unaffected — and
    // a run that is still committing says nothing about the checkout at all.
    for (const runStatus of ["running", "queued", "paused"] as const) {
      const plan = planItem(
        { ...base, runStatus, blocked: "This run is still active." },
        open,
      );
      assert.equal(plan.action, "fail", `${runStatus} should fail, not halt`);
    }
  });

  // A branch can reach its target between being queued and its turn: a later
  // row in the same batch carried its commits, or somebody merged it by hand.
  // Failing it failed the workflow merge block that queued it, and stopped the
  // loop around that block, over work that was already where it belonged.
  const alreadyIn = "Already in main — there is nothing left to land.";

  it("skips a branch that is already in its target, without touching anything", () => {
    const plan = planItem(
      {
        ...base,
        merged: true,
        ahead: 0,
        preview: { outcome: "already-merged" },
        blocked: alreadyIn,
      },
      open,
    );
    assert.deepEqual(plan, { action: "skip", reason: alreadyIn });
  });

  it("skips a branch squashed into its target and unchanged since", () => {
    const plan = planItem(
      { ...base, landedUnchanged: true, blocked: "Already squashed into main." },
      open,
    );
    assert.equal(plan.action, "skip");
    assert.match(plan.action === "skip" ? plan.reason : "", /Already squashed into main/);
  });

  it("skips a chain link whose successor already landed the branch they share", () => {
    // `landRefusal` names the branch's owner before it asks whether the branch
    // is in, so this link's refusal is about who may land it — but its commits
    // are on the target all the same.
    const plan = planItem(
      {
        ...base,
        chain: [
          { runId: "r1", status: "completed", iterations: 1, refundedCycles: 0 },
          { runId: "r2", status: "completed", iterations: 1, refundedCycles: 0 },
        ],
        merged: true,
        preview: { outcome: "already-merged" },
        blocked: "Run r2 carries this branch on from here and is the one that lands it (it is completed).",
      },
      open,
    );
    assert.deepEqual(plan, { action: "skip", reason: alreadyIn });
  });

  it("skips a branch already in behind a dirty checkout, which it never needed", () => {
    const plan = planItem(
      {
        ...base,
        merged: true,
        checkout: { ...base.checkout!, dirty: true },
        blocked: alreadyIn,
      },
      open,
    );
    assert.equal(plan.action, "skip");
  });

  it("never skips a branch whose run can still commit to it", () => {
    // A branch nothing has been committed to yet is an ancestor of its target
    // too, so "already in" says nothing about a run that is still going.
    for (const runStatus of ["running", "queued", "paused"] as const) {
      const plan = planItem(
        { ...base, runStatus, merged: true, ahead: 0, blocked: "This run is still active." },
        open,
      );
      assert.equal(plan.action, "fail", `${runStatus} should fail, not skip`);
    }
  });

  it("fails a run that never had a branch", () => {
    assert.equal(planItem(null, open).action, "fail");
  });
});

/**
 * A batch written as the statuses of its rows, which is how the queue is read.
 *
 * `isQueueActive` rather than a list spelled out here: it is the one definition
 * of "the worker still owes this row an answer", and the SQL that builds these
 * summaries is built from the same one.
 */
const batch = (
  batchId: string,
  createdAt: number,
  statuses: QueueStatus[],
): BatchSummary => ({
  batchId,
  createdAt,
  unfinished: statuses.some(isQueueActive),
});

const ids = (batches: BatchSummary[]) => batches.map((b) => b.batchId);

describe("selectQueueBatches", () => {
  it("keeps an earlier batch that is still queued when a newer one is added", () => {
    // The defect this exists for: five branches queued for one repository, three
    // for another while the first was still landing. The worker goes on merging
    // the five into a checkout the page had stopped mentioning.
    const view = selectQueueBatches(
      [
        batch("r1", 1_000, ["landed", "landing", "queued", "queued", "queued"]),
        batch("r2", 2_000, ["queued", "queued", "queued"]),
      ],
      3,
    );
    assert.deepEqual(ids(view), ["r1", "r2"]);
  });

  it("keeps every outstanding batch, however many there are", () => {
    // The tail below bounds finished batches only. Bounding these would be the
    // same defect with a larger number in it.
    const many = Array.from({ length: 6 }, (_, i) =>
      batch(`b${i}`, 1_000 + i, ["queued"]),
    );
    assert.equal(selectQueueBatches(many, 1).length, 6);
  });

  it("keeps a batch whole, so its progress still reads", () => {
    // "2 landed · 1 waiting" is a sentence about a batch; trimmed to its
    // unfinished rows, a batch most of the way through looks like one that has
    // not started.
    const view = selectQueueBatches(
      [batch("r1", 1_000, ["landed", "landed", "queued"])],
      3,
    );
    assert.deepEqual(ids(view), ["r1"]);
  });

  it("orders oldest first, breaking a shared instant on the batch id", () => {
    // Two merge blocks of one workflow instance enqueue in the same synchronous
    // pass, so the timestamps really do collide. Nothing makes one of them the
    // operator's order, but a list that reshuffles between two polls of an
    // unchanged queue is nobody's.
    const view = selectQueueBatches(
      [
        batch("bbb", 2_000, ["queued"]),
        batch("aaa", 2_000, ["queued"]),
        batch("ccc", 1_000, ["queued"]),
      ],
      3,
    );
    assert.deepEqual(ids(view), ["ccc", "aaa", "bbb"]);
  });

  it("drops all but the most recent finished batches", () => {
    const view = selectQueueBatches(
      [
        batch("old", 1_000, ["landed"]),
        batch("mid", 2_000, ["failed"]),
        batch("new", 3_000, ["landed", "cancelled"]),
      ],
      2,
    );
    assert.deepEqual(ids(view), ["mid", "new"]);
  });

  it("counts the tail in finished batches, not in batches", () => {
    // An outstanding batch between two finished ones must not consume the tail:
    // what the tail is for is the report of what landed, and this is the case
    // where the operator has just queued more work on top of it.
    const view = selectQueueBatches(
      [
        batch("done1", 1_000, ["landed"]),
        batch("live", 2_000, ["queued"]),
        batch("done2", 3_000, ["failed"]),
      ],
      2,
    );
    assert.deepEqual(ids(view), ["done1", "live", "done2"]);
  });

  it("is total on the edges", () => {
    assert.deepEqual(selectQueueBatches([], 3), []);
    assert.deepEqual(ids(selectQueueBatches([batch("a", 1, ["landed"])], 0)), []);
    // A tail longer than the queue keeps what there is rather than reading past
    // the start of the list.
    assert.deepEqual(ids(selectQueueBatches([batch("a", 1, ["landed"])], 9)), ["a"]);
    // Cancelled and skipped are terminal: the worker owes them nothing.
    assert.deepEqual(
      ids(selectQueueBatches([batch("a", 1, ["cancelled", "skipped"])], 0)),
      [],
    );
  });
});

/**
 * The other end of the same decision.
 *
 * `selectQueueBatches` says what the panel opens on; this says what is behind
 * the disclosure under it, and the pair has to *partition* the finished batches.
 * A batch in neither is a press of Land with no record anywhere in the app —
 * silent, because the panel renders whatever list it is handed and says nothing
 * about what is missing, and the operator's only sign of it is a merge commit in
 * a directory they own. A batch in both is the same rows twice on one card.
 */
describe("selectHistoryBatches", () => {
  it("holds the finished batches the panel drops, newest first", () => {
    const all = [
      batch("oldest", 1_000, ["landed"]),
      batch("middle", 2_000, ["failed"]),
      batch("newest", 3_000, ["landed"]),
    ];
    assert.deepEqual(ids(selectQueueBatches(all, 1)), ["newest"]);
    assert.deepEqual(ids(selectHistoryBatches(all, 1)), ["middle", "oldest"]);
  });

  it("never holds an unfinished batch, however old it is", () => {
    // The one that must not be behind a disclosure: the worker drains the whole
    // table, so this batch is still merging into somebody's checkout. It belongs
    // on the panel by `selectQueueBatches`' rule and nowhere else.
    const all = [
      batch("ancient", 1_000, ["queued", "queued"]),
      batch("recent", 2_000, ["landed"]),
    ];
    assert.deepEqual(ids(selectQueueBatches(all, 1)), ["ancient", "recent"]);
    assert.deepEqual(ids(selectHistoryBatches(all, 1)), []);
  });

  it("partitions every batch between the two lists", () => {
    const all = [
      batch("a", 1_000, ["landed"]),
      batch("b", 2_000, ["queued"]),
      batch("c", 3_000, ["cancelled"]),
      batch("d", 4_000, ["landing", "queued"]),
      batch("e", 5_000, ["failed", "landed"]),
    ];
    for (const tail of [0, 1, 2, 9]) {
      const shown = ids(selectQueueBatches(all, tail));
      const hidden = ids(selectHistoryBatches(all, tail));
      assert.deepEqual(
        [...shown, ...hidden].sort(),
        ids(all).sort(),
        `tail ${tail} lost or duplicated a batch`,
      );
      assert.equal(
        new Set([...shown, ...hidden]).size,
        all.length,
        `tail ${tail} put a batch in both lists`,
      );
    }
  });

  it("is total on the edges", () => {
    assert.deepEqual(selectHistoryBatches([], 1), []);
    // Everything finished is on the panel, so there is nothing earlier to show.
    assert.deepEqual(ids(selectHistoryBatches([batch("a", 1, ["landed"])], 9)), []);
    // A tail of nothing puts every finished batch here.
    assert.deepEqual(ids(selectHistoryBatches([batch("a", 1, ["landed"])], 0)), ["a"]);
  });
});

describe("refusesEveryLaterResolution", () => {
  it("recognises the window ceiling's refusal", () => {
    assert.equal(
      refusesEveryLaterResolution(
        "Your 5-hour window is already at the ceiling you set. A review spends " +
          "against the same window, so it would push you further past it.",
      ),
      true,
    );
  });

  it("recognises the install limit's refusal, read off the verdict that words it", () => {
    // Taken from `evaluateInstallBudget` rather than typed out, so rewording
    // that sentence fails here instead of quietly costing every later branch in
    // the queue a fresh refusal.
    const verdict = evaluateInstallBudget(
      { maxInstallCostUSD: 5 },
      { spentUSD: 6, spentGuardUSD: 6 },
    );
    assert.equal(verdict.allowed, false);
    assert.equal(refusesEveryLaterResolution(verdict.allowed ? "" : verdict.reason), true);
  });

  it("does not skip the queue on a full process budget, which clears in minutes", () => {
    assert.equal(refusesEveryLaterResolution(assistBudgetRefusal(2, 2) ?? ""), false);
  });

  it("skips the rest of the queue on a shutdown, which holds for every later item", () => {
    // The sentence `assistRefusal` returns, not a copy, so rewording it fails
    // here instead of costing each later branch a `landState` in a process that
    // is exiting.
    assert.equal(refusesEveryLaterResolution(SHUTDOWN_REFUSAL), true);
  });

  it("does not skip the queue on a refusal about this branch", () => {
    assert.equal(
      refusesEveryLaterResolution("uf/a does not conflict with main, so there is nothing to resolve."),
      false,
    );
  });
});
