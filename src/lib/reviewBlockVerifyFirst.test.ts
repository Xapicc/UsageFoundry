import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, before, describe, it } from "node:test";
import {
  base,
  dbMod,
  git,
  MOUNT_DIR,
  repoRoot,
  reviewScene,
  root,
  settledWithin,
  sleep,
  until,
  workflows,
} from "./reviewBlockRunHarness";

/**
 * A review block that runs the repository's verify command before it asks a
 * reviewer. On `reviewBlockRunHarness.ts`, split from `reviewBlockRun.test.ts`
 * so that this suite runs in a process of its own.
 */
/* ------------------------------------------------------------------ */
/* The verify command, run before a frontier review is asked for        */
/* ------------------------------------------------------------------ */

describe("a review block that runs the repository's verify command first", () => {
  let settingsMod: typeof import("./settings");
  const MARKER = () => path.join(root, "check-ran.log");

  before(async () => {
    settingsMod = await import("./settings");
  });
  afterEach(() => {
    settingsMod.saveSettings({ landVerifyCommand: "" });
    fs.rmSync(MARKER(), { force: true });
  });

  /** A branch carrying `files`, checked out in a slot of its own. */
  function branchWithFiles(branch: string, files: Record<string, string>): string {
    git(repoRoot(), "switch", "-q", "-c", branch);
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(repoRoot(), name), body);
      git(repoRoot(), "add", name);
    }
    git(repoRoot(), "commit", "-q", "-m", `files for ${branch}`);
    git(repoRoot(), "switch", "-q", "main");
    const slot = path.join(root, MOUNT_DIR, ".uf-worktrees", branch.replace(/\W/g, "-"));
    git(repoRoot(), "worktree", "add", "-q", slot, branch);
    return slot;
  }

  const failing = "console.error('FAIL a.test.ts');\nprocess.exitCode = 1;\n";
  const passing = "console.log('all green');\n";
  const useCheck = () => settingsMod.saveSettings({ landVerifyCommand: `${process.execPath} check.js` });

  /** Every brief a reviewer has been given so far that carries `token`. */
  function briefsWith(token: string): string[] {
    const log = path.join(root, "prompts.jsonl");
    if (!fs.existsSync(log)) return [];
    return fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as string)
      .filter((prompt) => prompt.includes(token));
  }

  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
  const fixesOf = (runId: string) =>
    dbMod.db().prepare("SELECT id, prompt FROM runs WHERE continues_run = ?").all(runId) as Array<{
      id: string;
      prompt: string;
    }>;
  const itemOf = (instanceId: string, originRunId: string) =>
    workflows.reviewItemsOf(instanceId, "r").find((i) => i.origin_run_id === originRunId)!;

  /**
   * A fix run's end, as the run loop would have written it: the branch carries
   * one more commit made in the checkout, and the run row says it ran.
   */
  function endFix(fixId: string, slot: string, branch: string, checkBody: string): void {
    fs.writeFileSync(path.join(slot, "check.js"), checkBody);
    git(slot, "add", "check.js");
    git(slot, "commit", "-q", "-m", "fix");
    dbMod
      .db()
      .prepare(
        `UPDATE runs SET status='completed', iterations=1, isolation='worktree', worktree_branch=?,
           worktree_base=?, worktree_base_branch='main', repo_root=?, worktree_path=? WHERE id=?`,
      )
      .run(branch, base, repoRoot(), slot, fixId);
  }

  async function stopAndSettle(instanceId: string, driving: Promise<void>): Promise<void> {
    workflows.stopInstance(instanceId, { kind: "operator" });
    await settledWithin(driving, 30_000, "startReviewBlock");
  }

  it("tells the reviewer a check that could not run did not, keeps the result on the item and counts it", async () => {
    useCheck();
    // A run with no checkout of its own: the command has nowhere to run.
    reviewScene("inst-chk-notrun", {
      fixRounds: 1,
      runs: [{ provider: "local", id: "chk-nr", prompt: "Do it. APPROVE-ME NOTRUN-TOKEN", branch: "uf/repo-good" }],
    });
    await settledWithin(workflows.startReviewBlock("inst-chk-notrun", "r", ["chk-nr"]), 30_000, "startReviewBlock");

    const item = itemOf("inst-chk-notrun", "chk-nr");
    assert.equal(item.status, "approved");
    const stored = JSON.parse(item.check_json ?? "null") as { ran: boolean; command: string; reason: string };
    assert.equal(stored.ran, false);
    assert.equal(stored.command, `${process.execPath} check.js`);
    assert.match(stored.reason, /no checkout of its own/);
    const [brief] = briefsWith("NOTRUN-TOKEN");
    assert.match(brief, /could not be run on this branch before you\nwere asked: .*Nothing about its checks is known/);
    const block = dbMod
      .db()
      .prepare("SELECT error FROM workflow_instance_blocks WHERE instance_id='inst-chk-notrun' AND node_id='r'")
      .get() as { error: string };
    assert.match(block.error, /1 of 1 reviewed without a check result\./);
  });

  it("stores no check result when no verify command is configured, and counts the branch as unchecked", async () => {
    reviewScene("inst-chk-none", {
      fixRounds: 1,
      runs: [{ provider: "local", id: "chk-none", prompt: "Do it. APPROVE-ME NONE-TOKEN", branch: "uf/repo-good" }],
    });
    await settledWithin(workflows.startReviewBlock("inst-chk-none", "r", ["chk-none"]), 30_000, "startReviewBlock");

    const item = itemOf("inst-chk-none", "chk-none");
    assert.equal(item.status, "approved");
    assert.equal(item.check_json, null, "a result that is not one was stored");
    const block = dbMod
      .db()
      .prepare("SELECT error FROM workflow_instance_blocks WHERE instance_id='inst-chk-none' AND node_id='r'")
      .get() as { error: string };
    assert.match(block.error, /1 of 1 reviewed without a check result\./);
  });

  it("does not check a Claude branch first: a failing command is no reason to skip its reviewer", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-claude", { "check.js": failing });
    reviewScene("inst-chk-claude", {
      fixRounds: 0,
      runs: [{ id: "chk-claude", prompt: "Do it. APPROVE-ME CLAUDE-TOKEN", branch: "uf/chk-claude", slot }],
    });
    await settledWithin(workflows.startReviewBlock("inst-chk-claude", "r", ["chk-claude"]), 30_000, "startReviewBlock");

    const item = itemOf("inst-chk-claude", "chk-claude");
    assert.equal(item.status, "approved", item.note ?? "");
    assert.equal(item.check_json, null);
    assert.equal(briefsWith("CLAUDE-TOKEN").length, 1, "the reviewer was not asked");
    assert.equal(fs.existsSync(MARKER()), false);
  });

  it("tells the reviewer a passing check passed, and reviews once", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-pass", { "check.js": passing });
    reviewScene("inst-chk-pass", {
      fixRounds: 1,
      runs: [{ provider: "local", id: "chk-pass", prompt: "Do it. APPROVE-ME PASS-TOKEN", branch: "uf/chk-pass", slot }],
    });
    await settledWithin(workflows.startReviewBlock("inst-chk-pass", "r", ["chk-pass"]), 30_000, "startReviewBlock");

    const item = itemOf("inst-chk-pass", "chk-pass");
    assert.equal(item.status, "approved");
    const stored = JSON.parse(item.check_json ?? "null") as { ran: boolean; passed: boolean; headSha: string };
    assert.deepEqual([stored.ran, stored.passed], [true, true]);
    assert.equal(stored.headSha, git(repoRoot(), "rev-parse", "uf/chk-pass"));
    const briefs = briefsWith("PASS-TOKEN");
    assert.equal(briefs.length, 1);
    assert.match(briefs[0], /ran on this branch's tip before you were\nasked, and passed/);
    const block = dbMod
      .db()
      .prepare("SELECT error FROM workflow_instance_blocks WHERE instance_id='inst-chk-pass' AND node_id='r'")
      .get() as { error: string };
    assert.equal(block.error, "Approved all 1 branch(es).");
  });

  it("does not run the command for a block that judges by status or by its own command", async () => {
    // A command that would leave a mark if either block asked it.
    const body = `require("node:fs").appendFileSync(${JSON.stringify(MARKER())}, "ran\\n");\n`;
    useCheck();
    const slotA = branchWithFiles("uf/chk-status", { "check.js": body, "ok.js": "" });
    const slotB = branchWithFiles("uf/chk-own", { "check.js": body, "ok.js": "" });
    reviewScene("inst-chk-status", {
      verdictSource: { kind: "status" },
      runs: [{ provider: "local", id: "chk-st", prompt: "Do it.", branch: "uf/chk-status", slot: slotA }],
    });
    reviewScene("inst-chk-own", {
      verdictSource: { kind: "command", command: `${process.execPath} ok.js` },
      runs: [{ provider: "local", id: "chk-own", prompt: "Do it.", branch: "uf/chk-own", slot: slotB }],
    });
    await settledWithin(workflows.startReviewBlock("inst-chk-status", "r", ["chk-st"]), 30_000, "status block");
    await settledWithin(workflows.startReviewBlock("inst-chk-own", "r", ["chk-own"]), 30_000, "command block");

    assert.equal(fs.existsSync(MARKER()), false, "the repository's verify command ran for a block that does not use it");
    assert.equal(itemOf("inst-chk-status", "chk-st").check_json, null);
    assert.equal(itemOf("inst-chk-own", "chk-own").check_json, null);
    assert.equal(itemOf("inst-chk-own", "chk-own").status, "approved");
  });

  it("sends a failing branch back with the output, not to a reviewer, and sets it aside on a second failure", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-fail", { "check.js": failing });
    reviewScene("inst-chk-fail", {
      fixRounds: 2,
      runs: [{ provider: "local", id: "chk-fail", prompt: "ORIGIN-PROMPT-TEXT do the thing.", branch: "uf/chk-fail", slot }],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id, created_at, updated_at)
       VALUES ('task-chk-fail', 'Held', 'brief', 'claimed', 'normal', 'operator', 'chk-fail', 0, 0)`,
    ).run();
    db.prepare("INSERT INTO run_tasks (run_id, task_id, position) VALUES ('chk-fail', 'task-chk-fail', 0)").run();

    const driving = workflows.startReviewBlock("inst-chk-fail", "r", ["chk-fail"]);
    await until("the check fix run", () => fixesOf("chk-fail").length === 1);
    const [fix] = fixesOf("chk-fail");
    assert.equal(occurrences(fix.prompt, "ORIGIN-PROMPT-TEXT"), 1);
    assert.match(fix.prompt, /verify command failed on this work \(fix round 1 of 2\)/);
    assert.match(fix.prompt, /FAIL a\.test\.ts/);
    const first = itemOf("inst-chk-fail", "chk-fail");
    assert.deepEqual([first.status, first.round, first.check_fixes], ["fixing", 1, 1]);
    assert.match(first.note ?? "", /^check fix round 1 of 2: /);
    // The rejection is a machine row that can never certify, and no model was asked.
    assert.deepEqual(
      db
        .prepare("SELECT checked_by, verdict, cost_usd FROM run_reviews WHERE run_id='chk-fail'")
        .all(),
      [{ checked_by: "command", verdict: "reject", cost_usd: 0 }],
    );
    assert.deepEqual(briefsWith("ORIGIN-PROMPT-TEXT"), []);

    endFix(fix.id, slot, "uf/chk-fail", "console.error('FAIL again');\nprocess.exitCode = 1;\n");
    await settledWithin(driving, 30_000, "startReviewBlock");

    const last = itemOf("inst-chk-fail", "chk-fail");
    assert.equal(last.status, "set-aside");
    assert.match(last.note ?? "", /^its verify command still failed after one fix round\nFAIL again/);
    assert.equal(fixesOf("chk-fail").length + fixesOf(fix.id).length, 1, "no second fix run, and no run past fixRounds");
    assert.deepEqual(briefsWith("ORIGIN-PROMPT-TEXT"), [], "a frontier model was asked about a branch whose check failed");
    const task = db.prepare("SELECT needs_frontier FROM tasks WHERE id='task-chk-fail'").get() as {
      needs_frontier: number;
    };
    assert.equal(task.needs_frontier, 0);
  });

  it("spends the remaining fix round on a frontier rejection after a check fix, and sets aside on the next", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-two", { "check.js": failing });
    reviewScene("inst-chk-two", {
      fixRounds: 2,
      runs: [{ provider: "local", id: "chk-two", prompt: "ORIGIN-TWO do the thing.", branch: "uf/chk-two", slot }],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id, created_at, updated_at)
       VALUES ('task-chk-two', 'Held', 'brief', 'claimed', 'normal', 'operator', 'chk-two', 0, 0)`,
    ).run();
    db.prepare("INSERT INTO run_tasks (run_id, task_id, position) VALUES ('chk-two', 'task-chk-two', 0)").run();

    const driving = workflows.startReviewBlock("inst-chk-two", "r", ["chk-two"]);
    await until("the check fix run", () => fixesOf("chk-two").length === 1);
    const [checkFix] = fixesOf("chk-two");
    endFix(checkFix.id, slot, "uf/chk-two", passing);

    // The check passes now, the reviewer (which rejects this brief) is asked,
    // and its rejection takes the block's second and last round.
    await until("the frontier fix run", () => fixesOf(checkFix.id).length === 1);
    const [reviewFix] = fixesOf(checkFix.id);
    assert.equal(occurrences(reviewFix.prompt, "ORIGIN-TWO"), 1, "the second round's brief nests the first");
    assert.match(reviewFix.prompt, /A frontier review rejected this work \(fix round 2 of 2\)/);
    assert.doesNotMatch(reviewFix.prompt, /verify command failed/);
    const mid = itemOf("inst-chk-two", "chk-two");
    assert.deepEqual([mid.round, mid.check_fixes], [2, 1]);
    assert.ok(
      briefsWith("ORIGIN-TWO").some((brief) => /ran on this branch's tip before you were\nasked, and passed/.test(brief)),
    );

    endFix(reviewFix.id, slot, "uf/chk-two", "console.log('still green');\n");
    await settledWithin(driving, 30_000, "startReviewBlock");

    const last = itemOf("inst-chk-two", "chk-two");
    assert.equal(last.status, "set-aside");
    assert.match(last.note ?? "", /needs-frontier/);
    assert.equal(fixesOf(reviewFix.id).length, 0, "a third fix run was started past fixRounds");
    const task = db.prepare("SELECT needs_frontier FROM tasks WHERE id='task-chk-two'").get() as {
      needs_frontier: number;
    };
    assert.equal(task.needs_frontier, 1);
  });

  it("does not run the command again for a tip it already holds a result for", async () => {
    const body = `require("node:fs").appendFileSync(${JSON.stringify(MARKER())}, "ran\\n");\nprocess.exitCode = 1;\n`;
    useCheck();
    const slot = branchWithFiles("uf/chk-redrive", { "check.js": body });
    reviewScene("inst-chk-redrive", {
      fixRounds: 2,
      runs: [{ provider: "local", id: "chk-rd", prompt: "Do it.", branch: "uf/chk-redrive", slot }],
    });
    // The row a block that was driven before a restart would have left.
    dbMod
      .db()
      .prepare(
        `INSERT INTO workflow_review_items
           (instance_id, block_id, origin_run_id, run_id, position, round, status, updated_at, check_json)
         VALUES ('inst-chk-redrive', 'r', 'chk-rd', 'chk-rd', 0, 0, 'reviewing', 0, ?)`,
      )
      .run(
        JSON.stringify({
          headSha: git(repoRoot(), "rev-parse", "uf/chk-redrive"),
          command: `${process.execPath} check.js`,
          ran: true,
          passed: false,
          ending: "exited 1",
          tail: "STORED-FAILURE-OUTPUT",
          reason: "",
          at: 1,
        }),
      );
    const driving = workflows.startReviewBlock("inst-chk-redrive", "r", ["chk-rd"]);
    await until("the fix run", () => fixesOf("chk-rd").length === 1);
    assert.match(fixesOf("chk-rd")[0].prompt, /STORED-FAILURE-OUTPUT/);
    assert.equal(fs.existsSync(MARKER()), false, "the command ran again on a tip it had a result for");
    await stopAndSettle("inst-chk-redrive", driving);
  });

  it("waits for the fix run of a fixing item on a re-drive instead of setting the branch aside", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-fixing", { "check.js": failing });
    reviewScene("inst-chk-fixing", {
      fixRounds: 2,
      runs: [{ provider: "local", id: "chk-fx", prompt: "Do it.", branch: "uf/chk-fixing", slot }],
    });
    const first = workflows.startReviewBlock("inst-chk-fixing", "r", ["chk-fx"]);
    await until("the check fix run", () => fixesOf("chk-fx").length === 1);
    const [fix] = fixesOf("chk-fx");
    // A restart: the first driver is gone, the item still says `fixing` with
    // `run_id` on the failing run, and the fix run is still going.
    await stopAndSettle("inst-chk-fixing", first);
    const db = dbMod.db();
    db.prepare("UPDATE runs SET status='running' WHERE id=?").run(fix.id);
    db.prepare("UPDATE workflow_instance_blocks SET status='thinking' WHERE instance_id='inst-chk-fixing' AND node_id='r'").run();
    assert.equal(itemOf("inst-chk-fixing", "chk-fx").status, "fixing");

    const driving = workflows.startReviewBlock("inst-chk-fixing", "r", ["chk-fx"]);
    await sleep(100);
    assert.equal(itemOf("inst-chk-fixing", "chk-fx").status, "fixing", "the re-drive judged the old tip while the fix ran");
    endFix(fix.id, slot, "uf/chk-fixing", passing);
    await until("the fix run to be reviewed", () => itemOf("inst-chk-fixing", "chk-fx").run_id === fix.id);
    // Closed through the block's row, as the halt the first driver saw already
    // stopped the instance.
    db.prepare("UPDATE workflow_instance_blocks SET status='halted' WHERE instance_id='inst-chk-fixing' AND node_id='r'").run();
    await settledWithin(driving, 30_000, "startReviewBlock");
    assert.equal(fixesOf("chk-fx").length, 1);
  });

  it("sets the branch aside without needs-frontier when the server restarted while its fix ran", async () => {
    useCheck();
    const slot = branchWithFiles("uf/chk-restart", { "check.js": failing });
    reviewScene("inst-chk-restart", {
      fixRounds: 2,
      runs: [{ provider: "local", id: "chk-rs", prompt: "Do it.", branch: "uf/chk-restart", slot }],
    });
    const db = dbMod.db();
    db.prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, claimed_by_run_id, created_at, updated_at)
       VALUES ('task-restart', 'Held by the branch', 'brief', 'claimed', 'normal', 'operator', 'chk-rs', 0, 0)`,
    ).run();
    db.prepare("INSERT INTO run_tasks (run_id, task_id, position) VALUES ('chk-rs', 'task-restart', 0)").run();
    const first = workflows.startReviewBlock("inst-chk-restart", "r", ["chk-rs"]);
    await until("the check fix run", () => fixesOf("chk-rs").length === 1);
    const [fix] = fixesOf("chk-rs");
    await stopAndSettle("inst-chk-restart", first);
    // What boot writes for a run that was live: failed, flagged, with the cycles it had spent.
    db.prepare("UPDATE runs SET status='failed', restart_closed=1, iterations=1 WHERE id=?").run(fix.id);
    db.prepare("UPDATE workflow_instance_blocks SET status='thinking' WHERE instance_id='inst-chk-restart' AND node_id='r'").run();

    await settledWithin(workflows.startReviewBlock("inst-chk-restart", "r", ["chk-rs"]), 30_000, "startReviewBlock");
    const item = itemOf("inst-chk-restart", "chk-rs");
    assert.equal(item.status, "set-aside");
    assert.equal(item.note, "the server restarted while the fix ran");
    const task = db.prepare("SELECT needs_frontier FROM tasks WHERE id='task-restart'").get() as { needs_frontier: number };
    assert.equal(task.needs_frontier, 0, "a restart barred the local model from the task");
  });

  it("shows the reviewer the slice contract and the files the diff touched outside it", async () => {
    // A command is configured so the item stores a check at all; the branch has
    // no checkout, so the check itself does not run, which is not what this asks.
    useCheck();
    const db = dbMod.db();
    reviewScene("inst-chk-slice", {
      fixRounds: 0,
      runs: [{ provider: "local", id: "chk-slice", prompt: "Do it. APPROVE-ME SLICE-TOKEN", branch: "uf/repo-good" }],
    });
    db.prepare(
      `INSERT INTO workflow_instance_blocks
         (instance_id, node_id, node_name, position, kind, status, emitted_specs)
       VALUES ('inst-chk-slice', 'o', 'Plan', 5, 'orchestrator', 'emitted', ?)`,
    ).run(JSON.stringify([{ id: "s1", files: ["a.txt"], done: "a.txt says two" }]));
    db.prepare(
      "INSERT INTO workflow_instance_runs (instance_id, node_id, node_name, position, run_id) VALUES ('inst-chk-slice', 'o#s1', 'Worker', 1, 'chk-slice')",
    ).run();
    await settledWithin(workflows.startReviewBlock("inst-chk-slice", "r", ["chk-slice"]), 30_000, "startReviewBlock");

    const [brief] = briefsWith("SLICE-TOKEN");
    assert.match(brief, /files: a\.txt\ndone when: a\.txt says two/);
    assert.match(brief, /The diff touched 1 file\(s\); outside the list: "good\.txt"\./);
    assert.equal(itemOf("inst-chk-slice", "chk-slice").outside_files, 1);
    const block = db
      .prepare("SELECT error FROM workflow_instance_blocks WHERE instance_id='inst-chk-slice' AND node_id='r'")
      .get() as { error: string };
    assert.match(block.error, /1 of 1 reviewed touched files outside their slice\./);
  });

  it("counts files outside the slice when no verify command is configured", async () => {
    // The count lives beside the check, not in it: with no command nothing is
    // stored as a check, and the count must survive that.
    settingsMod.saveSettings({ landVerifyCommand: "" });
    const db = dbMod.db();
    reviewScene("inst-chk-nocmd", {
      fixRounds: 0,
      runs: [{ provider: "local", id: "chk-nocmd", prompt: "Do it. APPROVE-ME NOCMD-TOKEN", branch: "uf/repo-good" }],
    });
    db.prepare(
      `INSERT INTO workflow_instance_blocks
         (instance_id, node_id, node_name, position, kind, status, emitted_specs)
       VALUES ('inst-chk-nocmd', 'o', 'Plan', 5, 'orchestrator', 'emitted', ?)`,
    ).run(JSON.stringify([{ id: "s1", files: ["a.txt"], done: "a.txt says two" }]));
    db.prepare(
      "INSERT INTO workflow_instance_runs (instance_id, node_id, node_name, position, run_id) VALUES ('inst-chk-nocmd', 'o#s1', 'Worker', 1, 'chk-nocmd')",
    ).run();
    await settledWithin(workflows.startReviewBlock("inst-chk-nocmd", "r", ["chk-nocmd"]), 30_000, "startReviewBlock");

    const item = itemOf("inst-chk-nocmd", "chk-nocmd");
    assert.equal(item.check_json, null);
    assert.equal(item.outside_files, 1);
    const block = db
      .prepare("SELECT error FROM workflow_instance_blocks WHERE instance_id='inst-chk-nocmd' AND node_id='r'")
      .get() as { error: string };
    assert.match(block.error, /1 of 1 reviewed touched files outside their slice\./);
  });
});
