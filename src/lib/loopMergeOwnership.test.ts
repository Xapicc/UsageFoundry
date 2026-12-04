import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { passMemberId } from "./passIds";
import {
  blockRow,
  commitOnBranch,
  dbMod,
  isInMain,
  land,
  membersOf,
  repoRoot,
  scene,
  settleQueuedRuns,
  workflows,
} from "./loopMergeOwnershipHarness";

/**
 * Who may land a branch a live workflow pass owns.
 *
 * The rule has two halves and they used to be one. While a pass of a loop is
 * live its branches belong to that pass, so a person's Land, Delete, Purge and
 * Resolve are refused — that half is right and is asserted here unchanged. But
 * the pass lands its own work *through the same doors*: the section it repeats
 * ends in a merge block, that block queues the pass's branches, and the queue
 * asks `landState`, `landRun` and `resolveConflicts` exactly as a button does.
 * The refusal could not see who was asking, so it fired against the one
 * mechanism it exists to protect.
 *
 * Measured on a real install: a loop named “Loop until Tasks <10” produced ten
 * branches on its first pass, its merge block was refused on all ten with
 * “Pass 1 … is still running on this branch and lands it at its own merge
 * block … Stop that run of the workflow first”, and the loop then stopped,
 * correctly, on the rule that a pass which did not land everything stops the
 * loop. The operator was told to stop the workflow so that the branch could be
 * landed by the merge block of the workflow they had just been told to stop.
 *
 * Nothing about that was visible any other way. The instance page reported a
 * merge that had failed, which is a real outcome with a plausible sentence;
 * every unit test of `planItem` and `landRefusal` passed, because the answer
 * they check is correct for the asker they were written for; and
 * `loopSection.test.ts` — the one file that drives a pass end to end — settles
 * its members onto branches that sit at their own base, so `branchVerdict`
 * skips them and no pass in it has ever reached the merge queue. **This file's
 * branches carry a commit**, which is the whole of what makes the defect
 * reachable.
 *
 * So the first describe drives a pass for real, through `advanceInstances`,
 * into the queue, into the operator's own checkout, and asserts the commit
 * arrived. The rest pin the boundary: four doors that still refuse a person,
 * and an exemption that is the owning pass alone — not a different loop, and
 * not a later pass of the same one.
 *
 * Its own file, with `DATA_DIR` named before the first import, for
 * `loopSection.test.ts`'s reason: `config.ts` is read at module load, so a file
 * that imported the orchestrator at the top would already be bound to the
 * repository's own `.data`, which on a developer's machine is the real one.
 */
/**
 * Carry the instance until nothing is moving, settling whatever it creates.
 *
 * A merge block is fire and forget and the queue it waits on polls every two
 * seconds, so this has to outlast that — `loopSection.test.ts`'s driver gives
 * the instance 800ms, which is enough for a merge that lands nothing and not
 * for one that lands something.
 */
async function drive(instanceId: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    settleQueuedRuns(instanceId);
    workflows.advanceInstances();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const live = workflows.blocksOf(instanceId).some((b) => b.status === "thinking");
    const queued = membersOf(instanceId).some(
      (m) =>
        (
          dbMod.db().prepare("SELECT status FROM runs WHERE id=?").get(m.runId) as
            | { status: string }
            | undefined
        )?.status === "queued",
    );
    if (!live && !queued) return;
  }
  assert.fail("the instance never stopped moving");
}

/* ------------------------------------------------------------------ */
/* The defect: a pass landing its own work                             */
/* ------------------------------------------------------------------ */

describe("a pass's merge block lands the pass's own branches", () => {
  it("puts the commit into the operator's checkout while the loop is still looping", async () => {
    const instanceId = scene({ maxPasses: 1 });
    await drive(instanceId);

    const member = membersOf(instanceId).find(
      (m) => m.memberId === passMemberId("L", 1, "a"),
    );
    assert.ok(member, "the pass created no run member");

    const merge = blockRow(instanceId, passMemberId("L", 1, "m"));
    // The sentence the operator got. Asserted by name rather than only through
    // the status, because "failed" is a real outcome with a dozen causes and
    // this is the one that must never be among them.
    assert.doesNotMatch(
      merge.error ?? "",
      /is still running on this branch/,
      "the pass's own merge block was refused by the hold its pass owns",
    );
    assert.equal(merge.status, "emitted", merge.error ?? "");
    assert.deepEqual(
      { landed: merge.landed, failed: merge.failed },
      { landed: 1, failed: 0 },
      "the instance page's own count of what this pass landed",
    );

    assert.ok(
      isInMain(`uf/${member.runId}`),
      "the branch never reached main, so nothing was landed",
    );
    const landed = dbMod
      .db()
      .prepare("SELECT landed_at AS at, landed_into AS into_ FROM runs WHERE id=?")
      .get(member.runId) as { at: number | null; into_: string | null };
    assert.ok(landed.at, "the run was never recorded as landed");
    assert.equal(landed.into_, "main");
  });

  it("still reports a pass that genuinely could not land, with the reason it has", async () => {
    // What this run changes is who may land, not what a failure to land means.
    // A dirty checkout is the operator's own tree moving under the merge, and
    // `planItem` halts the repository on it — the pass must still hear so.
    const instanceId = scene({ maxPasses: 1 });
    const dirty = path.join(repoRoot(), "uncommitted.txt");
    fs.writeFileSync(dirty, "half a thought\n");
    try {
      await drive(instanceId);
    } finally {
      fs.rmSync(dirty, { force: true });
    }

    const merge = blockRow(instanceId, passMemberId("L", 1, "m"));
    assert.equal(merge.status, "failed");
    assert.match(merge.error ?? "", /uncommitted changes/);
    assert.doesNotMatch(merge.error ?? "", /is still running on this branch/);
    assert.deepEqual(
      { landed: merge.landed, failed: merge.failed },
      { landed: 0, failed: 1 },
      "and what it did not land, which is the other half the page reports",
    );
  });
});

/* ------------------------------------------------------------------ */
/* The four doors, against a branch a live pass owns                   */
/* ------------------------------------------------------------------ */

/**
 * A live pass with one finished member on a branch of its own, by hand.
 *
 * Written rather than driven, because what these assert is the decision each
 * door makes about a scene, and driving one costs a merge queue per case. The
 * rows are the rows `stepPass` and `startMergeBlock` write, and the describe
 * above is what keeps that claim honest.
 */
function livePass(opts: { branch: string }): {
  instanceId: string;
  runId: string;
} {
  const instanceId = scene({ maxPasses: 3, loopStatus: "looping" });
  const runId = `member-${Math.random().toString(36).slice(2, 10)}`;
  const base = commitOnBranch(opts.branch, `${runId}.txt`);

  const db = dbMod.db();
  db.prepare(
    `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                       created_at, finished_at, isolation, repo_root, worktree_branch,
                       worktree_base, worktree_base_branch)
     VALUES (?, ?, 'a the thing', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, 'main')`,
  ).run(runId, repoRoot(), Date.now(), Date.now(), repoRoot(), opts.branch, base);
  db.prepare(
    `INSERT INTO workflow_instance_runs (instance_id, node_id, node_name, position, run_id, emitted_by)
     VALUES (?, ?, 'A — pass 1', 1, ?, 'L')`,
  ).run(instanceId, passMemberId("L", 1, "a"), runId);
  return { instanceId, runId };
}

/** A merge block of `instanceId` that has queued `batchId`. */
function mergeBlockQueued(
  instanceId: string,
  memberId: string,
  batchId: string,
): void {
  dbMod
    .db()
    .prepare(
      "INSERT INTO workflow_instance_blocks" +
        " (instance_id, node_id, node_name, position, kind, status, merge_batch_id)" +
        " VALUES (?, ?, 'M', 2, 'run', 'thinking', ?)",
    )
    .run(instanceId, memberId, batchId);
}

const HOLD = /Pass 1 of the workflow block “Chip away” is still running on this branch/;
const STOP = /Stop that run of the workflow first\./;

describe("a person is still refused every door on a live pass's branch", () => {
  it("refuses Land, and says which pass holds it", async () => {
    const { runId } = livePass({ branch: "uf/person-land" });

    const state = await land.landState(runId);
    assert.ok(state);
    assert.match(state.blocked ?? "", HOLD);
    assert.match(state.blocked ?? "", STOP);
    assert.match(state.blocked ?? "", /what it has done so far rather than all of it/);

    const landed = await land.landRun(runId, "merge");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, HOLD);
    assert.equal(isInMain("uf/person-land"), false, "it landed anyway");
  });

  it("refuses Delete", async () => {
    const { runId } = livePass({ branch: "uf/person-delete" });
    const outcome = await land.deleteBranch(runId);
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, HOLD);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /take the next pass's starting point away/,
    );
  });

  it("refuses Purge, even when it names the branch", async () => {
    const { runId } = livePass({ branch: "uf/person-purge" });
    const outcome = await land.purgeBranch(runId, "uf/person-purge");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, HOLD);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /take the branch out from under the next pass/,
    );
  });

  it("refuses Resolve, which is the door that would have spent money", async () => {
    const { runId } = livePass({ branch: "uf/person-resolve" });
    const outcome = await land.resolveConflicts(runId);
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, HOLD);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /resolution paid for now would be resolving against a moving branch/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* And the exemption is the owning pass alone                          */
/* ------------------------------------------------------------------ */

describe("the exemption reaches the owning pass's merge block and no other", () => {
  it("lets the pass's own merge block through", async () => {
    const { instanceId, runId } = livePass({ branch: "uf/own-pass" });
    mergeBlockQueued(instanceId, passMemberId("L", 1, "m"), "batch-own");

    const state = await land.landState(runId, { batchId: "batch-own" });
    assert.ok(state);
    assert.equal(state.blocked, null, state.blocked ?? "");
  });

  it("refuses a later pass of the same loop", async () => {
    // Pass 2's merge block lands pass 2's branches. Pass 1's are as much none
    // of its business as they are a person's — and by the time pass 2 exists,
    // pass 1 has either landed them or stopped the loop.
    const { instanceId, runId } = livePass({ branch: "uf/later-pass" });
    mergeBlockQueued(instanceId, passMemberId("L", 2, "m"), "batch-later");

    const state = await land.landState(runId, { batchId: "batch-later" });
    assert.ok(state);
    assert.match(state.blocked ?? "", HOLD);
  });

  it("refuses another loop's merge block, in another instance", async () => {
    const { runId } = livePass({ branch: "uf/other-loop" });
    const other = scene({ maxPasses: 1, loopStatus: "looping" });
    mergeBlockQueued(other, passMemberId("L", 1, "m"), "batch-other");

    const state = await land.landState(runId, { batchId: "batch-other" });
    assert.ok(state);
    assert.match(state.blocked ?? "", HOLD);
  });

  it("refuses a batch nothing queued, which is what the operator's Land is", async () => {
    const { runId } = livePass({ branch: "uf/loose-batch" });
    const state = await land.landState(runId, { batchId: "batch-nobody-owns" });
    assert.ok(state);
    assert.match(state.blocked ?? "", HOLD);
  });

  it("lets the owning pass reach the resolution door, and refuses everyone else at it", async () => {
    // The door that spends money, asked of a branch that does not conflict —
    // so the owning pass gets past the hold and is stopped by the honest answer
    // one check later, with no checkout built and no child spawned. What is
    // under test is which of the two answers each caller gets.
    const { instanceId, runId } = livePass({ branch: "uf/resolve-own" });
    mergeBlockQueued(instanceId, passMemberId("L", 1, "m"), "batch-resolve");

    const owner = await land.resolveConflicts(runId, { batchId: "batch-resolve" });
    assert.equal(owner.ok, false);
    assert.doesNotMatch(owner.ok ? "" : owner.reason, HOLD);
    assert.match(
      owner.ok ? "" : owner.reason,
      /does not conflict with main, so there is nothing to resolve/,
    );

    const person = await land.resolveConflicts(runId);
    assert.equal(person.ok, false);
    assert.match(person.ok ? "" : person.reason, HOLD);
  });
});
