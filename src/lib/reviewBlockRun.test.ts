import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  dbMod,
  DONE_TASK,
  git,
  HELD_RELEASE_FILE,
  installBudget,
  INSTANCE,
  landGate,
  MOUNT_DIR,
  orch,
  OTHERS_TASK,
  repoRoot,
  reviewRunning,
  reviewScene,
  reviewsOf,
  root,
  settledWithin,
  sleep,
  TASK,
  until,
  workflows,
} from "./reviewBlockRunHarness";

/**
 * A workflow's review block driven for real: a repository, two finished
 * branches, and a stand-in for `claude` that reviews them.
 *
 * `reviewBlock.test.ts` pins each decision and `workflows.test.ts` pins what the
 * scheduler hands on. What neither can see is whether the block, given two
 * branches, actually asks for a verdict, reads the one the reviewer gave, hands
 * on only the approved branch and marks the rejected branch's task — every one
 * of which fails silently, and the first as a merge of work nobody approved.
 *
 * The stub approves a brief carrying `APPROVE-ME` and rejects every other one,
 * printing the `stream-json` result Claude Code ends a review with, and answers
 * a brief carrying `SLOW-ONE` only after `SLOW_REVIEW_MS`, and one carrying
 * `HELD-ONE` only once the case has written `HELD_RELEASE_FILE`. Its own
 * `DATA_DIR` before the first import, `loopMergeOwnership.test.ts`' reason.
 */
describe("a review block with no fix rounds", () => {
  it("hands on the approved branch, sets the rejected one aside and marks its task", async () => {
    await settledWithin(
      workflows.startReviewBlock(INSTANCE, "r", ["run-good", "run-bad"]),
      30_000,
      "startReviewBlock",
    );
    const db = dbMod.db();

    const items = workflows.reviewItemsOf(INSTANCE, "r");
    assert.deepEqual(
      items.map((i) => [i.origin_run_id, i.status]),
      [
        ["run-good", "approved"],
        ["run-bad", "set-aside"],
      ],
    );
    assert.match(items[1].note ?? "", /rejected by the frontier review — its tasks are marked needs-frontier/);

    // Each review was asked for a verdict and recorded the tip it was shown,
    // which is what the Land gate reads for a local branch.
    const reviews = db
      .prepare("SELECT run_id, verdict, head_sha FROM run_reviews ORDER BY run_id")
      .all() as Array<{ run_id: string; verdict: string | null; head_sha: string | null }>;
    assert.deepEqual(
      reviews.map((r) => [r.run_id, r.verdict]),
      [
        ["run-bad", "reject"],
        ["run-good", "approve"],
      ],
    );
    assert.equal(
      reviews.find((r) => r.run_id === "run-good")?.head_sha,
      git(repoRoot(), "rev-parse", "uf/repo-good"),
    );

    const block = db
      .prepare("SELECT status, error, cost_usd FROM workflow_instance_blocks WHERE node_id='r'")
      .get() as { status: string; error: string; cost_usd: number };
    assert.equal(block.status, "emitted");
    assert.match(block.error, /Approved 1 of 2 branch\(es\); set aside/);
    assert.ok(block.cost_usd > 0, "the reviews' cost lands on the block");

    // The same money is on the block's row and in `run_reviews`; the install's
    // rolling spend must see it once, not twice.
    const reviewed = db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM run_reviews")
      .get() as { s: number };
    assert.equal(installBudget.installSpend().spentUSD.toFixed(4), reviewed.s.toFixed(4));

    const tasks = db
      .prepare(
        "SELECT id, status, needs_frontier, claimed_by_run_id, completed_by_run_id, closed_at FROM tasks ORDER BY id",
      )
      .all() as Array<{
      id: string;
      status: string;
      needs_frontier: number;
      claimed_by_run_id: string | null;
      completed_by_run_id: string | null;
      closed_at: number | null;
    }>;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const id of [TASK, DONE_TASK]) {
      const t = byId.get(id)!;
      assert.deepEqual(
        [t.status, t.claimed_by_run_id, t.completed_by_run_id, t.closed_at, t.needs_frontier],
        ["open", null, null, null, 1],
        id,
      );
    }
    const others = byId.get(OTHERS_TASK)!;
    assert.equal(others.status, "done", "another run's closed task is left alone");
    assert.equal(others.needs_frontier, 1);

    const comment = (id: string) =>
      (db.prepare("SELECT body FROM task_comments WHERE task_id=?").all(id) as Array<{ body: string }>)
        .map((c) => c.body)
        .join("\n");
    assert.match(comment(TASK), /set run run-bad's branch aside.*so this task is open again/);
    assert.match(comment(OTHERS_TASK), /left done because it was closed by the operator or by another run/);
  });
});

describe("a review block handed more branches than there are assist slots", () => {
  it("waits for a slot rather than setting a branch aside over it", async () => {
    // The siblings all pass the block's own budget check before any of them has
    // written the row that fills a slot, so all but the first few are refused at
    // `startReview`'s door — by the queue, not by a review.
    const settings = await import("./settings");
    assert.equal(settings.getSettings().maxConcurrentAssists, 2, "the default slot count this case is about");
    const ids = ["four-a", "four-b", "four-c", "four-d"];
    reviewScene("inst-four", {
      runs: ids.map((id) => ({ id, prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" })),
    });
    await settledWithin(workflows.startReviewBlock("inst-four", "r", ids), 30_000, "startReviewBlock");

    assert.deepEqual(
      workflows.reviewItemsOf("inst-four", "r").map((i) => [i.origin_run_id, i.status, i.note]),
      ids.map((id) => [id, "approved", null]),
    );
    assert.deepEqual(
      ids.map((id) => reviewsOf(id).length),
      [1, 1, 1, 1],
      "each branch was reviewed exactly once",
    );
  });

  it("still sets a branch aside over a spent install limit, which no wait would clear", async () => {
    // A run the block is not handed has spent past the limit on its own.
    const settings = await import("./settings");
    settings.saveSettings({ installDailyCostLimitUSD: 0.5 });
    try {
      reviewScene("inst-capped", {
        runs: [
          { id: "capped-good", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good" },
          { id: "capped-spender", prompt: "spent", branch: "uf/repo-good", spent: 1 },
        ],
      });
      await settledWithin(workflows.startReviewBlock("inst-capped", "r", ["capped-good"]), 30_000, "startReviewBlock");
      const refusal = installBudget.installBudgetRefusal();
      assert.ok(refusal, "the install limit is spent");
      assert.deepEqual(
        workflows.reviewItemsOf("inst-capped", "r").map((i) => [i.status, i.note]),
        [["set-aside", `it could not be reviewed: ${refusal}`]],
      );
      assert.deepEqual(reviewsOf("capped-good"), []);
    } finally {
      settings.saveSettings({ installDailyCostLimitUSD: null });
    }
  });
});

describe("a review block whose branch the operator is already reviewing", () => {
  it("waits for that review to end, then runs its own, rather than setting the branch aside", async () => {
    const review = await import("./review");
    reviewScene("inst-dup", {
      runs: [{ id: "dup-origin", prompt: "Do it. APPROVE-ME HELD-ONE", branch: "uf/repo-good" }],
    });
    // The Review button on the run's own page; the stub holds it open until
    // this case lets it go, and it asks no verdict of a Claude run, so the block
    // cannot borrow it.
    const manual = await review.startReview("dup-origin");
    assert.ok(manual.ok, "the operator's review started");
    await until("the operator's review to be running", () => reviewRunning("dup-origin"));
    const driving = workflows.startReviewBlock("inst-dup", "r", ["dup-origin"]);
    const release = path.join(root, HELD_RELEASE_FILE);
    try {
      // Seeded, whatever it reads by now: a branch already set aside is for the
      // assertion below to name, not for this wait to time out on.
      await until("the block to have picked the branch up", () =>
        workflows.reviewItemsOf("inst-dup", "r").length > 0);
      // Several polls of the block's wait, with the operator's review held open.
      await sleep(300);
      assert.deepEqual(
        [workflows.reviewItemsOf("inst-dup", "r").map((i) => [i.status, i.note]), reviewsOf("dup-origin").length],
        [[["reviewing", null]], 1],
        "the block did not wait for the operator's review while it ran",
      );
      fs.writeFileSync(release, "");
      await settledWithin(driving, 30_000, "startReviewBlock");
    } finally {
      // Written on the way out of a failure too, and left: a held reviewer has
      // no clock, so one still running, or the block's own started later, ends.
      fs.writeFileSync(release, "");
    }

    assert.deepEqual(
      workflows.reviewItemsOf("inst-dup", "r").map((i) => [i.status, i.note]),
      [["approved", null]],
      "the branch was set aside because a review of it was already running",
    );
    assert.deepEqual(
      reviewsOf("dup-origin").map((r) => r.status),
      ["completed", "completed"],
      "the operator's review and the block's own",
    );
  });
});

/* ------------------------------------------------------------------ */
/* A review block that judges by run status                            */
/* ------------------------------------------------------------------ */

describe("a review block that judges by run status", () => {
  it("starts no reviewer, and sets aside what did not complete without marking its task", async () => {
    // Both silent: a reviewer started here bills a review per branch on a block
    // saved to spend nothing, and a mark or a reopen moves a task no model
    // judged — the claim a run left when it ended is the operator's to release.
    reviewScene("inst-status", {
      verdictSource: { kind: "status" },
      runs: [
        // No APPROVE-ME: a frontier review by the stub would reject it.
        { id: "status-done", prompt: "Do it.", branch: "uf/repo-good" },
        { id: "status-asked", prompt: "Do it.", branch: "uf/repo-bad", status: "needs-review" },
      ],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id,
         created_at, updated_at)
       VALUES ('task-status-held', 'Held', 'brief', 'claimed', 'normal', 'operator',
         'status-asked', 0, 0)`,
    ).run();
    db.prepare(
      "INSERT INTO run_tasks (run_id, task_id, position) VALUES ('status-asked', 'task-status-held', 0)",
    ).run();

    await settledWithin(
      workflows.startReviewBlock("inst-status", "r", ["status-done", "status-asked"]),
      30_000,
      "startReviewBlock",
    );

    const items = workflows.reviewItemsOf("inst-status", "r");
    assert.deepEqual(
      items.map((i) => [i.origin_run_id, i.status, i.note, i.review_id, i.committed_nothing]),
      [
        ["status-done", "approved", null, null, 0],
        ["status-asked", "set-aside", "its run ended needs-review rather than completed", null, 0],
      ],
    );
    assert.deepEqual(reviewsOf("status-done"), [], "a reviewer was started for a status verdict");
    assert.deepEqual(reviewsOf("status-asked"), []);

    const block = db
      .prepare(
        "SELECT status, error, cost_usd FROM workflow_instance_blocks WHERE instance_id='inst-status' AND node_id='r'",
      )
      .get() as { status: string; error: string; cost_usd: number };
    assert.equal(block.status, "emitted");
    assert.match(block.error, /Approved 1 of 2 branch\(es\); set aside .*needs-review rather than completed/);
    assert.equal(block.cost_usd, 0);

    const task = db
      .prepare("SELECT status, claimed_by_run_id, needs_frontier FROM tasks WHERE id='task-status-held'")
      .get() as { status: string; claimed_by_run_id: string | null; needs_frontier: number };
    assert.deepEqual(task, { status: "claimed", claimed_by_run_id: "status-asked", needs_frontier: 0 });
    const comments = db
      .prepare("SELECT COUNT(*) AS n FROM task_comments WHERE task_id='task-status-held'")
      .get() as { n: number };
    assert.equal(comments.n, 0);
  });
});

/* ------------------------------------------------------------------ */
/* A review block over a run on a model that is not a frontier one     */
/* ------------------------------------------------------------------ */

describe("a review block over a Claude run on a below-frontier model", () => {
  const HAIKU = "claude-haiku-4-5";

  /** The model each of a run's reviews was recorded under. */
  function reviewModels(runId: string): Array<string | null> {
    return (
      dbMod.db().prepare("SELECT model FROM run_reviews WHERE run_id=?").all(runId) as Array<{
        model: string | null;
      }>
    ).map((r) => r.model);
  }

  /** A task the run holds, so a needs-frontier mark has somewhere to land. */
  function holdTask(taskId: string, runId: string): void {
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id,
         created_at, updated_at)
       VALUES (?, 'Held', 'brief', 'claimed', 'normal', 'operator', ?, 0, 0)`,
    ).run(taskId, runId);
    db.prepare("INSERT INTO run_tasks (run_id, task_id, position) VALUES (?, ?, 0)").run(runId, taskId);
  }

  it("reviews it on the default model, so the review the block calls frontier is one", async () => {
    const settings = await import("./settings");
    settings.saveSettings({ defaultModel: "claude-opus-5-5" });
    try {
      reviewScene("inst-haiku-default", {
        runs: [
          { id: "haiku-default", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good", model: HAIKU },
          // A run on a frontier model is reviewed on its own, as it always was.
          { id: "sonnet-own", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good", model: "claude-sonnet-5" },
        ],
      });
      await settledWithin(
        workflows.startReviewBlock("inst-haiku-default", "r", ["haiku-default", "sonnet-own"]),
        30_000,
        "startReviewBlock",
      );
      assert.deepEqual(reviewModels("haiku-default"), ["claude-opus-5-5"]);
      assert.deepEqual(reviewModels("sonnet-own"), ["claude-sonnet-5"]);
      assert.deepEqual(
        workflows.reviewItemsOf("inst-haiku-default", "r").map((i) => [i.origin_run_id, i.status]),
        [
          ["haiku-default", "approved"],
          ["sonnet-own", "approved"],
        ],
      );
    } finally {
      settings.saveSettings({ defaultModel: null });
    }
  });

  it("reviews it on Claude Code's own default when Settings names none", async () => {
    reviewScene("inst-haiku-blank", {
      runs: [{ id: "haiku-blank", prompt: "Do it. APPROVE-ME", branch: "uf/repo-good", model: HAIKU }],
    });
    await settledWithin(
      workflows.startReviewBlock("inst-haiku-blank", "r", ["haiku-blank"]),
      30_000,
      "startReviewBlock",
    );
    assert.deepEqual(reviewModels("haiku-blank"), [null]);
  });

  it("starts no reviewer and marks no task when the default is itself a Haiku", async () => {
    // The stub would reject this brief, and a rejection on Haiku is exactly
    // what used to mark the task needs-frontier and be worded as a frontier
    // model's.
    const settings = await import("./settings");
    settings.saveSettings({ defaultModel: HAIKU });
    try {
      reviewScene("inst-haiku-haiku", {
        runs: [{ id: "haiku-haiku", prompt: "Do it badly.", branch: "uf/repo-bad", model: HAIKU }],
      });
      holdTask("task-haiku-held", "haiku-haiku");
      await settledWithin(
        workflows.startReviewBlock("inst-haiku-haiku", "r", ["haiku-haiku"]),
        30_000,
        "startReviewBlock",
      );

      assert.deepEqual(reviewsOf("haiku-haiku"), [], "a Haiku reviewed a branch the block calls frontier-reviewed");
      const [item] = workflows.reviewItemsOf("inst-haiku-haiku", "r");
      assert.equal(item.status, "set-aside");
      assert.match(item.note ?? "", /could not be reviewed: .*claude-haiku-4-5.*not a frontier model/);
      assert.doesNotMatch(item.note ?? "", /needs-frontier/);

      const task = dbMod
        .db()
        .prepare("SELECT status, claimed_by_run_id, needs_frontier FROM tasks WHERE id='task-haiku-held'")
        .get();
      assert.deepEqual(task, { status: "claimed", claimed_by_run_id: "haiku-haiku", needs_frontier: 0 });
    } finally {
      settings.saveSettings({ defaultModel: null });
    }
  });
});

/* ------------------------------------------------------------------ */
/* A review block that judges by a verify command                      */
/* ------------------------------------------------------------------ */

describe("a review block that judges by a verify command", () => {
  /** A branch whose `check.js` is `body`, checked out in a slot of its own. */
  function branchWithCheck(branch: string, body: string): string {
    git(repoRoot(), "switch", "-q", "-c", branch);
    fs.writeFileSync(path.join(repoRoot(), "check.js"), body);
    git(repoRoot(), "add", "check.js");
    git(repoRoot(), "commit", "-q", "-m", `check for ${branch}`);
    git(repoRoot(), "switch", "-q", "main");
    const slot = path.join(root, MOUNT_DIR, ".uf-worktrees", branch.replace(/\W/g, "-"));
    git(repoRoot(), "worktree", "add", "-q", slot, branch);
    return slot;
  }

  it("approves on exit 0, and sets aside with the tail on a failure, a timeout and no checkout", async () => {
    // One command for every branch, and each branch's own `check.js` deciding
    // how it ends: so a pass and a failure side by side prove the command ran
    // in each run's checkout. Run anywhere else — the operator's tree, which
    // holds no `check.js`, or one slot for all three — they would all end alike.
    const pass = branchWithCheck("uf/cmd-pass", "console.log('all green');\n");
    const fail = branchWithCheck(
      "uf/cmd-fail",
      "console.error('FAIL a.test.ts');\nconsole.error('1 of 3 failed');\nprocess.exitCode = 3;\n",
    );
    const hang = branchWithCheck(
      "uf/cmd-hang",
      "console.log('running the slow suite');\nsetInterval(() => {}, 1000);\n",
    );
    reviewScene("inst-command", {
      verdictSource: { kind: "command", command: `${process.execPath} check.js` },
      runs: [
        { id: "cmd-pass", prompt: "Do it.", branch: "uf/cmd-pass", slot: pass },
        { id: "cmd-fail", prompt: "Do it.", branch: "uf/cmd-fail", slot: fail },
        { id: "cmd-hang", prompt: "Do it.", branch: "uf/cmd-hang", slot: hang },
        { id: "cmd-noslot", prompt: "Do it.", branch: "uf/repo-good" },
      ],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id,
         created_at, updated_at)
       VALUES ('task-cmd-held', 'Held', 'brief', 'claimed', 'normal', 'operator',
         'cmd-fail', 0, 0)`,
    ).run();
    db.prepare(
      "INSERT INTO run_tasks (run_id, task_id, position) VALUES ('cmd-fail', 'task-cmd-held', 0)",
    ).run();

    // A second rather than `VERIFY_TIMEOUT_MS`'s quarter of an hour, through the
    // same `runVerify` and its own timer: replaced on the module object, which
    // `land.ts` calls it through under the test build's CommonJS emit.
    const realRunVerify = landGate.runVerify;
    (landGate as { runVerify: typeof realRunVerify }).runVerify = (cwd, raw, deps = {}) =>
      realRunVerify(cwd, raw, { ...deps, timeoutMs: 1_000 });
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-command", "r", ["cmd-pass", "cmd-fail", "cmd-hang", "cmd-noslot"]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      (landGate as { runVerify: typeof realRunVerify }).runVerify = realRunVerify;
    }

    const items = workflows.reviewItemsOf("inst-command", "r");
    assert.deepEqual(
      items.map((i) => [i.origin_run_id, i.status, i.note, i.review_id, i.committed_nothing]),
      [
        ["cmd-pass", "approved", null, null, 0],
        ["cmd-fail", "set-aside", "its verify command exited 3\nFAIL a.test.ts\n1 of 3 failed", null, 0],
        [
          "cmd-hang",
          "set-aside",
          "its verify command did not finish in time and was killed after 1 second\nrunning the slow suite",
          null,
          0,
        ],
        [
          "cmd-noslot",
          "set-aside",
          // Land's own refusal, without Land's last sentence: "clear the
          // command in Settings" names a setting this command is not.
          "it could not be verified: A verify command is configured, but this run has no " +
            "checkout of its own to run it in, so nothing here can tell whether its branch is good.",
          null,
          0,
        ],
      ],
    );
    for (const id of ["cmd-pass", "cmd-fail", "cmd-hang", "cmd-noslot"]) {
      assert.deepEqual(reviewsOf(id), [], `a reviewer was started for ${id} under a command verdict`);
    }

    const block = db
      .prepare(
        "SELECT status, error, cost_usd FROM workflow_instance_blocks WHERE instance_id='inst-command' AND node_id='r'",
      )
      .get() as { status: string; error: string; cost_usd: number };
    assert.equal(block.status, "emitted");
    // One line a branch: the output is on the branch's own row, not here.
    assert.ok(
      block.error.startsWith(
        "Approved 1 of 4 branch(es); set aside uf/cmd-fail — its verify command exited 3; " +
          "uf/cmd-hang — its verify command did not finish in time and was killed after 1 second; " +
          "uf/repo-good — it could not be verified: ",
      ),
      block.error,
    );
    assert.doesNotMatch(block.error, /FAIL a\.test\.ts|slow suite|Settings/);
    assert.equal(block.cost_usd, 0);

    // `statusVerdict`'s rule: no model judged the work, so nothing is marked,
    // reopened or commented on.
    const task = db
      .prepare("SELECT status, claimed_by_run_id, needs_frontier FROM tasks WHERE id='task-cmd-held'")
      .get() as { status: string; claimed_by_run_id: string | null; needs_frontier: number };
    assert.deepEqual(task, { status: "claimed", claimed_by_run_id: "cmd-fail", needs_frontier: 0 });
  });

  /** A branch carrying `check.js`, with no checkout of its own. */
  function branchOnly(branch: string, body: string): void {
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

  const headOf = (dir: string) => git(dir, "rev-parse", "--abbrev-ref", "HEAD");

  /**
   * Two runs whose checkouts were swapped: a later run took the slot an earlier
   * one finished in, and `allocateSlotPath` did it because that slot was clean.
   * Every run here records the same `worktree_path`, and it stands on the last
   * one's branch.
   */
  it("switches a reused checkout back to the run's branch, checks it there and restores it", async () => {
    const ignoreFile = path.join(repoRoot(), ".git", "info", "exclude");
    fs.appendFileSync(ignoreFile, "deps/\n");
    // The earlier branches' checks read a dependency tree that only the slot
    // has: it is ignored, so it survives the switch, and it is the reason the
    // slot is reused rather than a worktree cut fresh.
    const needsDeps =
      "const fs = require('fs');\n" +
      "if (!fs.existsSync('deps/marker.txt')) { console.error('no dependency tree'); process.exitCode = 4; }\n" +
      "else console.log('early one green');\n";
    branchOnly("uf/swap-early-ok", needsDeps);
    branchOnly("uf/swap-early-red", "console.error('early two broke');\nprocess.exitCode = 5;\n");
    branchOnly("uf/swap-late", "console.error('late one red');\nprocess.exitCode = 7;\n");
    const shared = slotOn("swap-shared", "uf/swap-late");
    fs.mkdirSync(path.join(shared, "deps"));
    fs.writeFileSync(path.join(shared, "deps", "marker.txt"), "installed\n");

    // A slot the later run left uncommitted work in, and one a run is working
    // in: neither may be switched, and neither branch may be called checked.
    branchOnly("uf/swap-dirty", "console.log('would pass');\n");
    branchOnly("uf/swap-dirty-late", "console.log('x');\n");
    const dirty = slotOn("swap-dirty", "uf/swap-dirty-late");
    fs.writeFileSync(path.join(dirty, "scratch.txt"), "mine\n");
    branchOnly("uf/swap-busy", "console.log('would pass');\n");
    branchOnly("uf/swap-busy-late", "console.log('x');\n");
    const occupied = slotOn("swap-occupied", "uf/swap-busy-late");

    reviewScene("inst-swapped", {
      verdictSource: { kind: "command", command: `${process.execPath} check.js` },
      runs: [
        // The slot's current holder is judged first, in place, so the cases
        // after it also prove it was put back.
        { id: "sw-late", prompt: "Do it.", branch: "uf/swap-late", slot: shared },
        { id: "sw-ok", prompt: "Do it.", branch: "uf/swap-early-ok", slot: shared },
        { id: "sw-red", prompt: "Do it.", branch: "uf/swap-early-red", slot: shared },
        { id: "sw-dirty", prompt: "Do it.", branch: "uf/swap-dirty", slot: dirty },
        { id: "sw-occupied", prompt: "Do it.", branch: "uf/swap-busy", slot: occupied },
        { id: "sw-working", prompt: "Do it.", branch: "uf/swap-busy-late", slot: occupied, status: "running" },
      ],
    });

    // What the checkout looked like each time the command started, read from
    // inside `runVerify` so it is the command's tree and not the block's idea.
    const seen: Array<{ branch: string; borrowed: boolean; shareable: boolean }> = [];
    // The two other ways a run could be put into the borrowed checkout while the
    // command is running in it, tried once, on the first branch that borrowed it.
    const meanwhile: Array<{
      reopened: ReturnType<typeof orch.reopenRun>;
      continuation: { id: string; worktree_path: string | null };
    }> = [];
    const realRunVerify = landGate.runVerify;
    (landGate as { runVerify: typeof realRunVerify }).runVerify = (cwd, raw, deps = {}) => {
      const another = orch.holdSlot(cwd);
      another?.();
      const borrowed = orch.isSlotBorrowed(cwd);
      seen.push({ branch: headOf(cwd), borrowed, shareable: another !== null });
      if (borrowed && meanwhile.length === 0) {
        meanwhile.push({
          reopened: orch.reopenRun("sw-late", { maxIterations: 5, maxDurationMinutes: 60 }),
          continuation: orch.createRun({
            folder: "repo",
            mountId: null,
            prompt: "carry on",
            budget: { maxIterations: 1 },
            origin: "form",
            dependsOn: [{ runId: "sw-late", edge: "on-success", continueBranch: true }],
          }),
        });
      }
      return realRunVerify(cwd, raw, deps);
    };
    try {
      await settledWithin(
        workflows.startReviewBlock("inst-swapped", "r", [
          "sw-late",
          "sw-ok",
          "sw-red",
          "sw-dirty",
          "sw-occupied",
        ]),
        30_000,
        "startReviewBlock",
      );
    } finally {
      (landGate as { runVerify: typeof realRunVerify }).runVerify = realRunVerify;
      dbMod.db().prepare("DELETE FROM runs WHERE id='sw-working'").run();
      for (const { continuation } of meanwhile) {
        dbMod.db().prepare("DELETE FROM runs WHERE id=?").run(continuation.id);
      }
    }

    const items = workflows.reviewItemsOf("inst-swapped", "r");
    assert.deepEqual(
      items.map((i) => [i.origin_run_id, i.status, i.note]),
      [
        ["sw-late", "set-aside", "its verify command exited 7\nlate one red"],
        // Approved by `needsDeps`, which passes only in a checkout that kept its
        // dependency tree: the branch was checked in the slot, not in a fresh one.
        ["sw-ok", "approved", null],
        ["sw-red", "set-aside", "its verify command exited 5\nearly two broke"],
        [
          "sw-dirty",
          "set-aside",
          `it could not be verified: A verify command is configured, but ${dirty} no longer holds ` +
            "uf/swap-dirty — a later run has taken that checkout over, so there is nowhere to run " +
            "the check against this work. It was not switched back to uf/swap-dirty for the check, " +
            "because it holds 1 uncommitted path(s) from uf/swap-dirty-late: scratch.txt.",
        ],
        [
          "sw-occupied",
          "set-aside",
          `it could not be verified: A verify command is configured, but ${occupied} no longer holds ` +
            "uf/swap-busy — a later run has taken that checkout over, so there is nowhere to run " +
            "the check against this work. It was not switched back to uf/swap-busy for the check, " +
            "because a run is working in it.",
        ],
      ],
    );

    // The command ran three times, never in the two checkouts it was refused:
    // in place on the slot's holder, then on each early branch with the slot
    // switched to it and borrowed, so no second check could share it.
    assert.deepEqual(seen, [
      { branch: "uf/swap-late", borrowed: false, shareable: true },
      { branch: "uf/swap-early-ok", borrowed: true, shareable: false },
      { branch: "uf/swap-early-red", borrowed: true, shareable: false },
    ]);

    // Neither the run that was the slot's holder, picked up again, nor a run
    // continuing its branch was put into the checkout under the command:
    // `ensureWorktree` would have switched it back to that branch.
    assert.equal(meanwhile.length, 1, "the command never ran in a borrowed checkout, so this proves nothing");
    const [{ reopened, continuation }] = meanwhile;
    assert.equal(reopened.ok, false, "picked up into a checkout a verify command was using");
    assert.match(reopened.ok ? "" : reopened.reason, /verify command on another branch/);
    assert.equal(orch.getRun("sw-late")?.status, "completed");
    assert.notEqual(continuation.worktree_path, shared, "a continuation inherited the borrowed checkout");

    // Put back, clean, and free for the next run to be given.
    assert.equal(headOf(shared), "uf/swap-late");
    assert.equal(git(shared, "status", "--porcelain"), "");
    assert.equal(orch.isSlotBorrowed(shared), false);
    const free = orch.holdSlot(shared);
    assert.ok(free, "the slot is still held after the block");
    free();

    // Neither refused checkout was touched.
    assert.equal(headOf(dirty), "uf/swap-dirty-late");
    assert.equal(fs.readFileSync(path.join(dirty, "scratch.txt"), "utf8"), "mine\n");
    assert.equal(headOf(occupied), "uf/swap-busy-late");
  });

  it("waits for a check already running in the slot, and does not set the branch aside over it", async () => {
    branchOnly("uf/wait-early", "console.log('green');\n");
    branchOnly("uf/wait-late", "console.log('green');\n");
    const shared = slotOn("wait-shared", "uf/wait-late");
    reviewScene("inst-wait", {
      verdictSource: { kind: "command", command: `${process.execPath} check.js` },
      runs: [{ id: "wait-early", prompt: "Do it.", branch: "uf/wait-early", slot: shared }],
    });

    // A land's or a delivery's check, holding the slot as `verifyInSlot` does.
    const release = orch.holdSlot(shared);
    assert.ok(release, "the slot was free to hold");
    const block = settledWithin(
      workflows.startReviewBlock("inst-wait", "r", ["wait-early"]),
      30_000,
      "startReviewBlock",
    );
    await sleep(300);
    assert.deepEqual(
      workflows.reviewItemsOf("inst-wait", "r").map((i) => [i.status, i.note]),
      [["reviewing", null]],
      "the branch was judged while another check held its slot",
    );
    assert.equal(headOf(shared), "uf/wait-late", "the slot was switched under the other check");

    release();
    await block;
    assert.deepEqual(
      workflows.reviewItemsOf("inst-wait", "r").map((i) => [i.status, i.note]),
      [["approved", null]],
    );
    assert.equal(headOf(shared), "uf/wait-late");
  });
});

describe("a review block's fix round and the board", () => {
  // A fix run started with no link to the task, while the rejected run still
  // held it, could neither claim the task nor close it: every fix round ended
  // unable to report its work done, and nothing threw.
  it("hands the task the rejected run held to the fix run, which claims it", async () => {
    reviewScene("inst-board", {
      fixRounds: 1,
      runs: [{ id: "board-origin", prompt: "Do it.", branch: "uf/repo-bad" }],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id,
         completed_by_run_id, closed_at, created_at, updated_at)
       VALUES ('task-board', 'The fix round task', 'brief', 'claimed', 'normal', 'operator',
               'board-origin', NULL, NULL, 0, 0)`,
    ).run();
    db.prepare(
      "INSERT INTO run_tasks (run_id, task_id, position, claim_asked) VALUES ('board-origin', 'task-board', 0, 1)",
    ).run();

    const driving = workflows.startReviewBlock("inst-board", "r", ["board-origin"]);
    const fixOf = () =>
      db.prepare("SELECT id FROM runs WHERE continues_run = 'board-origin'").get() as { id: string } | undefined;
    await until("the fix run to be created", () => fixOf() !== undefined);
    const fix = fixOf()!.id;

    assert.deepEqual(db.prepare("SELECT task_id FROM run_tasks WHERE run_id = ?").all(fix), [
      { task_id: "task-board" },
    ]);
    // The fix run is held in the queue; this is the call its start makes first.
    orch.claimTasksForRun(fix);
    const task = db
      .prepare("SELECT status, claimed_by_run_id AS holder FROM tasks WHERE id = 'task-board'")
      .get() as { status: string; holder: string | null };
    assert.deepEqual(task, { status: "claimed", holder: fix });
    const notes = (
      db.prepare("SELECT body FROM task_comments WHERE task_id = 'task-board'").all() as Array<{ body: string }>
    ).map((n) => n.body);
    assert.match(notes.join("\n"), /sent run board-or's branch back for fix round 1 of 1/);

    workflows.stopInstance("inst-board", { kind: "operator" });
    await settledWithin(driving, 30_000, "startReviewBlock");
  });
});
