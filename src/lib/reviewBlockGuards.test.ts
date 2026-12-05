import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  dbMod,
  git,
  landGate,
  MOUNT_DIR,
  orch,
  repoRoot,
  retuneReviewPoll,
  reviewMod,
  reviewPoll,
  reviewRunning,
  reviewScene,
  reviewsOf,
  root,
  settledWithin,
  SLOW_REVIEW_MS,
  snapshotHooks,
  until,
  workflows,
} from "./reviewBlockRunHarness";

/**
 * A review block stopped while it works: by its workflow's halt, by the
 * install's hold on new work and by its instance's limit. On
 * `reviewBlockRunHarness.ts`, split from `reviewBlockRun.test.ts` so that
 * these suites run in a process of their own.
 */
function storedInstance(instanceId: string): { status: string; stoppedAt: number | null } {
  return dbMod
    .db()
    .prepare("SELECT status, stopped_at AS stoppedAt FROM workflow_instances WHERE id=?")
    .get(instanceId) as { status: string; stoppedAt: number | null };
}

/* ------------------------------------------------------------------ */
/* Helpers for the cases that stop a block under a verify command       */
/* ------------------------------------------------------------------ */

/** A branch carrying `check.js`, left on `main` with no checkout of its own. */
function branchWithCheck(branch: string, body: string): void {
  git(repoRoot(), "switch", "-q", "-c", branch);
  fs.writeFileSync(path.join(repoRoot(), "check.js"), body);
  git(repoRoot(), "add", "check.js");
  git(repoRoot(), "commit", "-q", "-m", `check for ${branch}`);
  git(repoRoot(), "switch", "-q", "main");
}

/** A checkout under the mount, standing on `branch`. */
function slotOn(name: string, branch: string): string {
  const slot = path.join(root, MOUNT_DIR, ".uf-worktrees", name);
  git(repoRoot(), "worktree", "add", "-q", slot, branch);
  return slot;
}

const itemOf = (instanceId: string, originRunId: string) =>
  workflows.reviewItemsOf(instanceId, "r").find((i) => i.origin_run_id === originRunId)!;

const fixesOf = (runId: string) =>
  dbMod.db().prepare("SELECT id FROM runs WHERE continues_run = ?").all(runId) as Array<{ id: string }>;

describe("a review block whose workflow is halted", () => {
  it("starts no fix run for a rejection that lands just after the halt", async () => {
    // The reviewer answers at once, so the review is over while the block's
    // poll is still asleep — the gap the halt has to land in.
    reviewScene("inst-fix", {
      fixRounds: 1,
      runs: [{ id: "fix-origin", prompt: "Do it.", branch: "uf/repo-bad" }],
    });
    // The app's own 2 s of sleep, not the harness's 20 ms: the halt has to land
    // before the poll wakes, and the real length is what makes that a wide gap.
    retuneReviewPoll(2_000);
    try {
      const driving = workflows.startReviewBlock("inst-fix", "r", ["fix-origin"]);
      await until("the review to be written", () => reviewsOf("fix-origin").length > 0);
      await until("the review to finish", () => !reviewRunning("fix-origin"));
      const halt = workflows.stopInstance("inst-fix", { kind: "operator" });
      assert.ok(halt.ok && halt.report.acted, "the halt closed the door");
      await settledWithin(driving, 30_000, "startReviewBlock");
    } finally {
      retuneReviewPoll(20);
    }

    const members = dbMod
      .db()
      .prepare("SELECT node_id AS nodeId FROM workflow_instance_runs WHERE instance_id='inst-fix'")
      .all() as Array<{ nodeId: string }>;
    assert.deepEqual(members, [], "a fix run was created into the workflow after its halt");
    assert.equal(workflows.getInstance("inst-fix")!.status, "stopped");
  });

  it("spawns no reviewer when the halt lands while the review is being prepared", async () => {
    // Pressed inside `startReview`'s own snapshot read — after the block's
    // door, which reads one before the branches are seeded, and before the
    // child would be spawned.
    reviewScene("inst-gap", {
      runs: [{ id: "gap-origin", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" }],
    });
    let pressed = false;
    snapshotHooks.during = () => {
      if (workflows.reviewItemsOf("inst-gap", "r").length === 0) return false;
      pressed = workflows.stopInstance("inst-gap", { kind: "operator" }).ok;
      return true;
    };
    try {
      await settledWithin(workflows.startReviewBlock("inst-gap", "r", ["gap-origin"]), 30_000, "startReviewBlock");
    } finally {
      snapshotHooks.during = null;
    }
    assert.ok(pressed, "the halt landed inside the review's preparation");
    assert.deepEqual(reviewsOf("gap-origin"), [], "a reviewer was spawned into a stopped workflow");
    assert.equal(workflows.getInstance("inst-gap")!.status, "stopped");
  });

  it("sets the branch nowhere over a refusal that was the halt", async () => {
    // The press above, read off the branch's row: `startReview` refuses with
    // "no longer wanted by the time it could start", which is not busy, not
    // held and not a review already running — so without the question after the
    // refusal the branch is set aside with that sentence as the reason a model
    // could not review it, and no model was asked. Its own scene rather than one
    // more assertion on `inst-gap`'s, so that the check this pins has a case
    // named for it: `inst-gap` asks whether a reviewer was spawned, this asks
    // what the branch was left holding.
    reviewScene("inst-gap-wording", {
      runs: [{ id: "gap-wording-origin", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" }],
    });
    let pressed = false;
    snapshotHooks.during = () => {
      if (workflows.reviewItemsOf("inst-gap-wording", "r").length === 0) return false;
      pressed = workflows.stopInstance("inst-gap-wording", { kind: "operator" }).ok;
      return true;
    };
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-gap-wording", "r", ["gap-wording-origin"]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      snapshotHooks.during = null;
    }
    assert.ok(pressed, "the halt landed inside the review's preparation");
    assert.deepEqual(reviewsOf("gap-wording-origin"), [], "a reviewer was spawned into a stopped workflow");
    assert.deepEqual(
      workflows.reviewItemsOf("inst-gap-wording", "r").map((i) => [i.status, i.note]),
      [["reviewing", null]],
      "the branch was set aside over a refusal that was the halt, not a verdict on the work",
    );
  });

  it("reads no verdict on the branch when the halt lands under its verify command", async () => {
    // A command-verdict block, stopped while the command is running in the
    // branch's checkout: what it prints when it finishes is no answer on a
    // workflow that reads stopped, and the card would otherwise show the branch
    // approved by a command nobody was waiting for.
    branchWithCheck("uf/halt-cmd", "console.log('all green');\n");
    const slot = slotOn("halt-cmd", "uf/halt-cmd");
    reviewScene("inst-halt-cmd", {
      verdictSource: { kind: "command", command: `${process.execPath} check.js` },
      runs: [{ id: "halt-cmd", prompt: "Do it.", branch: "uf/halt-cmd", slot }],
    });
    // Counted as well as pressed for, so the case says whether a command ran at
    // all rather than passing on a block that never got as far as one.
    const realRunVerify = landGate.runVerify;
    let calls = 0;
    let halted = false;
    (landGate as { runVerify: typeof realRunVerify }).runVerify = (cwd, raw, deps = {}) => {
      calls += 1;
      halted = workflows.stopInstance("inst-halt-cmd", { kind: "operator" }).ok;
      return realRunVerify(cwd, raw, deps);
    };
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-halt-cmd", "r", ["halt-cmd"]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      (landGate as { runVerify: typeof realRunVerify }).runVerify = realRunVerify;
    }
    assert.ok(halted, "the halt did not land under the command");
    assert.equal(calls, 1, "the command was not run at all, so this proves nothing");
    assert.deepEqual(
      workflows.reviewItemsOf("inst-halt-cmd", "r").map((i) => [i.status, i.note]),
      [["reviewing", null]],
      "the branch was judged by a command that ended after the halt",
    );
  });

  it("runs no further verify command after a halt that lands in the wait for a busy slot", async () => {
    // The same wait `reviewBlockRun.test.ts` covers for a check that ends:
    // another command holds the checkout, so the block polls. A halt pressed in
    // that poll must end it — the next ask would switch this run's checkout and
    // run its suite under a workflow that already reads stopped.
    branchWithCheck("uf/halt-wait-early", "console.log('all green');\n");
    branchWithCheck("uf/halt-wait-late", "console.log('all green');\n");
    // The slot stands on a branch the run is not on, as a reused checkout does.
    const late = slotOn("halt-wait-shared", "uf/halt-wait-late");
    reviewScene("inst-halt-wait", {
      verdictSource: { kind: "command", command: `${process.execPath} check.js` },
      runs: [{ id: "halt-wait", prompt: "Do it.", branch: "uf/halt-wait-early", slot: late }],
    });

    // A land's or a delivery's check, holding the slot as `verifyInSlot` does.
    const release = orch.holdSlot(late);
    assert.ok(release, "the slot was free to hold");
    // The run's checkout stands on another branch, so the command would go through
    // `verifyOnSwitchedSlot`, which cannot borrow a slot a check already holds:
    // it answers `busy` there, before `runVerify` is reached. A call counted below
    // is therefore a command that really ran in a checkout.
    const realRunVerify = landGate.runVerify;
    let calls = 0;
    (landGate as { runVerify: typeof realRunVerify }).runVerify = (cwd, raw, deps = {}) => {
      calls += 1;
      return realRunVerify(cwd, raw, deps);
    };
    // The busy wait's poll is the block's only one, so its counter is the clock
    // the halt is pressed against.
    const roundsAtWait = reviewPoll.entered;
    const driving = workflows.startReviewBlock("inst-halt-wait", "r", ["halt-wait"]);
    let halted = false;
    try {
      await until("the block to be waiting on the busy slot", () => reviewPoll.entered > roundsAtWait);
      halted = workflows.stopInstance("inst-halt-wait", { kind: "operator" }).ok;
      // Free by the next ask, which is the one below is about: it runs the
      // command rather than finding the slot busy again.
      release();
      await settledWithin(driving, 30_000, "startReviewBlock");
    } finally {
      (landGate as { runVerify: typeof realRunVerify }).runVerify = realRunVerify;
      release();
    }
    assert.ok(halted, "the halt did not land in the wait");
    assert.equal(
      calls,
      0,
      "the block's verify command ran in the branch's checkout after the halt",
    );
    assert.deepEqual(
      workflows.reviewItemsOf("inst-halt-wait", "r").map((i) => [i.status, i.note]),
      [["reviewing", null]],
      "the branch was judged by a command that ran after the halt",
    );
  });

  it("signals the reviewer a halt lands between the door and the review_id write", async () => {
    // The gap the halt's own sweep cannot cover. `stopInstance` signals a
    // running reviewer through `runningReviewsOf`, which joins on the item's
    // `review_id`, so a reviewer whose id is not on the item yet is invisible to
    // it — and the question after that write is the only thing that signals it.
    // Left alone the reviewer runs on to its answer under a workflow already
    // reading stopped: it billed money and reported a verdict to a block that
    // had been closed.
    reviewScene("inst-signal", {
      runs: [{ id: "signal-origin", prompt: "Do it. SLOW-ONE", branch: "uf/repo-bad" }],
    });
    // The one place a case can put a halt in that turn: after `startAssist` has
    // written the reviewer's row and spawned its child, and before the caller
    // writes `review_id`. Pressed on the module object, `orch.currentSnapshot`'s
    // and `landGate.runVerify`'s way, because under the test build's CommonJS
    // emit `workflows.ts` calls `startReview` through it.
    const realStartReview = reviewMod.startReview;
    let halted = false;
    (reviewMod as { startReview: typeof realStartReview }).startReview = async (runId, opts) => {
      const started = await realStartReview(runId, opts);
      const outcome = workflows.stopInstance("inst-signal", { kind: "operator" });
      halted = outcome.ok && outcome.report.acted;
      return started;
    };
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-signal", "r", ["signal-origin"]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      (reviewMod as { startReview: typeof realStartReview }).startReview = realStartReview;
    }
    assert.ok(halted, "the halt did not land in the turn after the review started");
    const stoppedAt = storedInstance("inst-signal").stoppedAt!;
    // The one assertion here that tells "with the check" from "without it": the
    // stub answers by itself after `SLOW_REVIEW_MS`, so a reviewer left to run on
    // finishes close to that and this fails on the arithmetic.
    const [review] = reviewsOf("signal-origin");
    assert.ok(
      review.finished_at! - stoppedAt < SLOW_REVIEW_MS - 500,
      `the reviewer ran on to its own answer ${review.finished_at! - stoppedAt} ms after the halt`,
    );
    // The two below hold either way and say only that the case reached the
    // moment: the block cannot settle before its reviewer ends, and what keeps the
    // reviewer's exit off the item is the `!open()` after it has settled, the one
    // immediately before `createRun`.
    assert.equal(reviewRunning("signal-origin"), false, "the reviewer was still running when the block settled");
    assert.deepEqual(
      workflows.reviewItemsOf("inst-signal", "r").map((i) => [i.status, i.note]),
      [["reviewing", null]],
      "the reviewer's own answer was written onto the item",
    );
  });

  it("stops waiting for its fix run the moment the block is closed under it", async () => {
    // A fix run this case never ends, and the block's row closed the way a halt
    // closes one. Nothing stops that run here — no walk, no signal — so the wait
    // has no other way out, and a block left polling one holds the review block
    // open against a workflow that reads stopped.
    //
    // The halt is written rather than pressed, and that is the judgement call:
    // a real `stopInstance` walks the instance's runs and ends a `queued` fix
    // run, so it cannot leave the state this question exists for. What it writes
    // is written here instead — `haltBlocks`' own row for a review block that was
    // `thinking`, down to the sentence `haltCause` composes — and because
    // `reviewStillOpen` reads only the block's row and the shutdown flag, that
    // row is the whole of what the question asks.
    //
    // The fix run is left `queued` and never ended. Nothing promotes it only
    // because the harness sets `maxConcurrentRuns: 0`, so a case that raises that
    // would be spawning a real run from a closed block.
    branchWithCheck("uf/halt-fix", "console.error('FAIL a.test.ts');\nprocess.exitCode = 1;\n");
    const slot = slotOn("halt-fix", "uf/halt-fix");
    reviewScene("inst-halt-fix", {
      fixRounds: 1,
      runs: [{ provider: "local", id: "halt-fix", prompt: "Do it.", branch: "uf/halt-fix", slot }],
    });
    const driving = workflows.startReviewBlock("inst-halt-fix", "r", ["halt-fix"]);
    await until("the check fix run", () => fixesOf("halt-fix").length === 1);
    const [fix] = fixesOf("halt-fix");
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM runs WHERE id=?").get(fix.id) as { status: string }).status,
      "queued",
      "the fix run had already ended, so nothing was left to wait for",
    );
    // The same statement `haltBlocks` runs for a block whose kind is `review` and
    // whose status is `thinking`, guarded on that status so the write below is
    // known to have closed one rather than nothing. The workflow's name is read
    // off the instance rather than spelled out, because the sentence is only the
    // halt's if it is.
    const closed = dbMod
      .db()
      .prepare(
        "UPDATE workflow_instance_blocks SET status='failed', finished_at=?, error=?" +
          " WHERE instance_id='inst-halt-fix' AND node_id='r' AND status='thinking'",
      )
      .run(
        Date.now(),
        `${workflows.haltCause(
          { kind: "operator" },
          workflows.getInstance("inst-halt-fix")!.workflowName,
        )} while it was reviewing branches.`,
      );
    assert.equal(closed.changes, 1, "the block was not `thinking`, so nothing below was closed as a halt would");

    // A deadline of the case's own rather than the harness's 30 s: the fix run is
    // never ended, so on a block that kept waiting this is the only thing that
    // ends the case, and it rejects rather than only holding on.
    await settledWithin(driving, 3_000, "the closed block's wait for its fix run");
    assert.equal(
      itemOf("inst-halt-fix", "halt-fix").status,
      "fixing",
      "the fix run's end was read as a verdict on a closed block",
    );
  });

  it("stops the reviews still running, and reads stopping until they end", async () => {
    reviewScene("inst-halt", {
      runs: [
        { id: "halt-good", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
        { id: "halt-slow", prompt: "Do it. SLOW-ONE", branch: "uf/repo-bad" },
      ],
    });
    const driving = workflows.startReviewBlock("inst-halt", "r", ["halt-good", "halt-slow"]);
    await until("the fast review to be approved", () =>
      workflows.reviewItemsOf("inst-halt", "r").some((i) => i.origin_run_id === "halt-good" && i.status === "approved"));
    await until("the slow review to be running", () => reviewRunning("halt-slow"));

    workflows.stopInstance("inst-halt", { kind: "operator" });
    const stoppedAt = storedInstance("inst-halt").stoppedAt!;
    assert.ok(reviewRunning("halt-slow"), "the slow reviewer is still dying at this point");
    assert.equal(
      workflows.getInstance("inst-halt")!.status,
      "stopping",
      "the instance reads stopped while a reviewer it started is still running",
    );

    await settledWithin(driving, 30_000, "startReviewBlock");
    assert.equal(reviewRunning("halt-slow"), false);
    const slow = reviewsOf("halt-slow")[0];
    assert.ok(
      slow.finished_at! - stoppedAt < SLOW_REVIEW_MS - 500,
      `the slow reviewer ran on to its own answer ${slow.finished_at! - stoppedAt} ms after the halt`,
    );
    assert.equal(workflows.getInstance("inst-halt")!.status, "stopped");
  });

  it("keeps what its reviews billed in the instance total", async () => {
    reviewScene("inst-total", {
      runs: [
        { id: "total-good", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
        { id: "total-slow", prompt: "Do it. SLOW-ONE", branch: "uf/repo-bad" },
      ],
    });
    const driving = workflows.startReviewBlock("inst-total", "r", ["total-good", "total-slow"]);
    await until("the fast review to be approved", () =>
      workflows.reviewItemsOf("inst-total", "r").some((i) => i.origin_run_id === "total-good" && i.status === "approved"));
    await until("the slow review to be running", () => reviewRunning("total-slow"));
    workflows.stopInstance("inst-total", { kind: "operator" });
    await settledWithin(driving, 30_000, "startReviewBlock");
    await until("the slow review to end", () => !reviewRunning("total-slow"));

    const reviews = [...reviewsOf("total-good"), ...reviewsOf("total-slow")];
    const billed = reviews.reduce((sum, r) => sum + r.cost_usd, 0);
    // A review that ended with nothing reported is a gap, not a measured zero.
    const silent = reviews.filter((r) => r.status === "failed" && r.cost_usd === 0).length;
    const spend = workflows.instanceSpend("inst-total");
    assert.ok(billed >= 0.02);
    assert.equal(spend.spentUSD.toFixed(4), billed.toFixed(4), "the halted block's reviews are missing from the total");
    assert.equal(spend.unmeasured, silent, "a reviewer killed before it reported reads as a measured $0.00");
  });
});

describe("a review block while the install's new work is held", () => {
  it("spawns no reviewer when the hold lands while the review is being prepared, and reviews on the lift", async () => {
    // The halt case above with the halt replaced by the hold: pressed inside
    // `startReview`'s own snapshot read, after `driveReviewItem`'s door asked
    // `newWorkPaused()` and before the child would be spawned.
    const settings = await import("./settings");
    reviewScene("inst-hold-gap", {
      runs: [{ id: "hold-gap-origin", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" }],
    });
    let pressed = false;
    snapshotHooks.during = () => {
      if (workflows.reviewItemsOf("inst-hold-gap", "r").length === 0) return false;
      settings.setNewWorkPaused(true);
      pressed = true;
      return true;
    };
    const driving = workflows.startReviewBlock("inst-hold-gap", "r", ["hold-gap-origin"]);
    try {
      await until("the hold to be pressed", () => pressed);
      // The door has gone round twice since the hold landed: the poll asleep
      // across the press may not have looked, the one after it did, so a
      // reviewer spawned past the hold would be running by now.
      const roundsAtPress = reviewPoll.entered;
      // Or what the assertions below name has already happened: a reviewer's row
      // or a branch set aside ends the door's rounds, and waiting on for a round
      // that never comes would report the wait instead of the defect.
      await until(
        "the door to go round twice after the hold",
        () =>
          reviewPoll.entered >= roundsAtPress + 2 ||
          reviewsOf("hold-gap-origin").length > 0 ||
          workflows.reviewItemsOf("inst-hold-gap", "r").some((i) => i.status !== "reviewing"),
      );
      assert.deepEqual(
        reviewsOf("hold-gap-origin").map((r) => r.status),
        [],
        "a billed reviewer was spawned after the operator held new work",
      );
      assert.deepEqual(
        workflows.reviewItemsOf("inst-hold-gap", "r").map((i) => [i.status, i.note]),
        [["reviewing", null]],
        "the branch was set aside over the hold rather than waiting for the lift",
      );
    } finally {
      snapshotHooks.during = null;
      settings.setNewWorkPaused(false);
      await settledWithin(driving, 30_000, "startReviewBlock");
    }
    assert.deepEqual(
      workflows.reviewItemsOf("inst-hold-gap", "r").map((i) => [i.status, i.note]),
      [["approved", null]],
    );
    assert.equal(reviewsOf("hold-gap-origin").length, 1, "the lift started the one review");
  });
});

describe("a review block and its workflow's limit", () => {
  it("counts a finished review in the guard figure while the block is still working", async () => {
    reviewScene("inst-mid", {
      runs: [
        { id: "mid-good", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
        { id: "mid-slow", prompt: "Do it. SLOW-ONE", branch: "uf/repo-bad" },
      ],
    });
    const driving = workflows.startReviewBlock("inst-mid", "r", ["mid-good", "mid-slow"]);
    await until("the fast review to be approved", () =>
      workflows.reviewItemsOf("inst-mid", "r").some((i) => i.origin_run_id === "mid-good" && i.status === "approved"));
    const midBlock = workflows.instanceSpend("inst-mid");
    workflows.stopInstance("inst-mid", { kind: "operator" });
    await settledWithin(driving, 30_000, "startReviewBlock");

    assert.ok(midBlock.spentGuardUSD >= 0.02, `the guard figure mid-block omits a finished review: ${midBlock.spentGuardUSD}`);
    assert.equal(midBlock.subjects, 1, "the review block is not counted among what pays");
  });

  it("is held at its boundary rather than starting billed reviews past the limit", async () => {
    reviewScene("inst-over", {
      budget: { maxInstanceCostUSD: 0.01 },
      runs: [
        { id: "over-good", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
        { id: "over-spender", prompt: "spent", branch: "uf/repo-good", spent: 1, member: true },
      ],
    });
    await settledWithin(workflows.startReviewBlock("inst-over", "r", ["over-good"]), 30_000, "startReviewBlock");

    assert.deepEqual(reviewsOf("over-good"), [], "a review was started with the workflow $0.99 past its limit");
    const stored = dbMod
      .db()
      .prepare("SELECT status, stop_cause AS cause FROM workflow_instances WHERE id='inst-over'")
      .get() as { status: string; cause: string };
    assert.deepEqual(stored, { status: "stopping", cause: "guard" });
  });

  it("starts no queued review once the reviews it already banked are past the limit", async () => {
    // One slot, so branches two to four each wait in the queue, and each review
    // reports $0.02: two reviews put $0.04 on the block against $0.03.
    const settings = await import("./settings");
    settings.saveSettings({ maxConcurrentAssists: 1 });
    const ids = ["queued-a", "queued-b", "queued-c", "queued-d"];
    try {
      reviewScene("inst-queued", {
        budget: { maxInstanceCostUSD: 0.03 },
        runs: ids.map((id) => ({ id, prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" })),
      });
      await settledWithin(workflows.startReviewBlock("inst-queued", "r", ids), 30_000, "startReviewBlock");
    } finally {
      settings.saveSettings({ maxConcurrentAssists: 2 });
    }

    const started = ids.filter((id) => reviewsOf(id).length > 0).length;
    const total = workflows.instanceSpend("inst-queued").spentUSD;
    assert.equal(started, 2, `${started} reviews started; $${total.toFixed(2)} against a $0.03 limit`);
    // A sibling's guard read banks a review its own branch has not polled for
    // yet, and the branch's poll then finds it banked: once, never twice.
    const billed = ids.flatMap((id) => reviewsOf(id)).reduce((sum, r) => sum + r.cost_usd, 0);
    assert.equal(total.toFixed(4), billed.toFixed(4), "a review was banked twice, or not at all");
    const stored = dbMod
      .db()
      .prepare("SELECT status, stop_cause AS cause FROM workflow_instances WHERE id='inst-queued'")
      .get() as { status: string; cause: string | null };
    assert.equal(stored.cause, "guard");
  });

  it("starts one review across two blocks of one instance when a second would cross its limit", async () => {
    // Two blocks side by side, one assist slot, and a limit the first review's
    // $0.02 crosses: the second block's branch must find the slot taken and then
    // the limit spent. Each block's own door cannot see the other's, so both
    // passed the one free slot and the guard at $0 in the same tick.
    const settings = await import("./settings");
    settings.saveSettings({ maxConcurrentAssists: 1 });
    const ids = ["two-blocks-x", "two-blocks-y"];
    snapshotHooks.meeting = [];
    try {
      reviewScene("inst-two-blocks", {
        budget: { maxInstanceCostUSD: 0.01 },
        secondBlock: true,
        runs: ids.map((id) => ({ id, prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" })),
      });
      await Promise.all([
        settledWithin(workflows.startReviewBlock("inst-two-blocks", "r", [ids[0]]), 30_000, "startReviewBlock r"),
        settledWithin(workflows.startReviewBlock("inst-two-blocks", "r2", [ids[1]]), 30_000, "startReviewBlock r2"),
      ]);
    } finally {
      snapshotHooks.meeting = null;
      settings.saveSettings({ maxConcurrentAssists: 2 });
    }

    const started = ids.filter((id) => reviewsOf(id).length > 0).length;
    const total = workflows.instanceSpend("inst-two-blocks").spentUSD;
    assert.equal(started, 1, `${started} reviews started; $${total.toFixed(2)} against a $0.01 limit`);
    const stored = dbMod
      .db()
      .prepare("SELECT status, stop_cause AS cause FROM workflow_instances WHERE id='inst-two-blocks'")
      .get() as { status: string; cause: string | null };
    assert.equal(stored.cause, "guard");
  });

  it("hands its door on to the next branch when one branch's passage through it throws", async () => {
    // The first branch's guard read throws inside the door, and its branch is
    // set aside by `startReviewBlock`'s catch. The second is queued behind it at
    // the door: left waiting on a passage that never settled cleanly, the block
    // never ends, and nothing says why.
    reviewScene("inst-door-throw", {
      budget: { maxInstanceCostUSD: 1 },
      runs: [
        { id: "door-throws", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
        { id: "door-after", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
      ],
    });
    let thrown = false;
    snapshotHooks.during = () => {
      // The block's own read at its start comes before any item is seeded.
      if (thrown || workflows.reviewItemsOf("inst-door-throw", "r").length === 0) return false;
      thrown = true;
      throw new Error("the window could not be read");
    };
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-door-throw", "r", ["door-throws", "door-after"]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      snapshotHooks.during = null;
    }

    assert.deepEqual(
      workflows.reviewItemsOf("inst-door-throw", "r").map((i) => [i.origin_run_id, i.status]),
      [
        ["door-throws", "set-aside"],
        ["door-after", "approved"],
      ],
    );
    assert.equal(reviewsOf("door-throws").length, 0);
    assert.equal(reviewsOf("door-after").length, 1);
  });

  it("counts a review that has ended before its own branch's poll has noticed", async () => {
    // What `driveReviewItem` leaves for up to `MERGE_POLL_MS`: the review's row
    // is `completed`, so its assist slot is free, and the poll that banks it
    // onto the block has not come round. A guard read in that window — a queued
    // sibling's, a fix run's cycle boundary — is the one asked here.
    reviewScene("inst-unbanked", {
      budget: { maxInstanceCostUSD: 0.03 },
      runs: [{ id: "unbanked-origin", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" }],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO run_reviews (id, run_id, kind, created_at, finished_at, status, cost_usd)
       VALUES ('rv-unbanked', 'unbanked-origin', 'review', ?, ?, 'completed', 0.05)`,
    ).run(Date.now(), Date.now());
    db.prepare(
      `INSERT INTO workflow_review_items
         (instance_id, block_id, origin_run_id, run_id, position, round, status, review_id, updated_at)
       VALUES ('inst-unbanked', 'r', 'unbanked-origin', 'unbanked-origin', 0, 0, 'reviewing', 'rv-unbanked', ?)`,
    ).run(Date.now());

    const guard = workflows.enforceInstanceBudgetForBlock("inst-unbanked", await orch.currentSnapshot());
    const spend = workflows.instanceSpend("inst-unbanked");
    assert.equal(guard?.kind, "halted", `a $0.05 review passed a $0.03 limit: ${JSON.stringify(spend)}`);
    assert.equal(spend.spentUSD.toFixed(4), "0.0500");
  });
});
