import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { passMemberId } from "./passIds";
import {
  blockRow,
  dbMod,
  git,
  isInMain,
  membersOf,
  mergeNode,
  MOUNT_DIR,
  node,
  repoRoot,
  root,
  scene,
  SECTION,
  settleQueuedRuns,
  workflows,
} from "./loopMergeOwnershipHarness";

/**
 * What a block behind a pass's merge block waits for. On
 * `loopMergeOwnershipHarness.ts`, split from `loopMergeOwnership.test.ts` so
 * that this suite runs in a process of its own.
 */
/**
 * A landing section that ends in the folder: a run in a checkout of its own, the
 * merge block that lands it, and a run that works in the folder behind the merge.
 *
 * The tail rule saves this shape on one premise — nothing lands into the folder
 * while the run behind the merge edits it — and the premise is that the merge
 * block's ledger row stays live until its queue batch has landed or failed, so
 * the run behind it is not released early. `startMergeBlock` is fire and forget
 * and the queue polls every two seconds, so it is not obvious from the call
 * site; it is asserted here, against the real queue and the operator's checkout.
 */
describe("a block behind a pass's merge block", () => {
  const tailRun = (memberId: string) => /#t$/.test(memberId);
  let tailSection: typeof SECTION;
  let flatTemplateId: string;

  before(async () => {
    const templates = await import("./templates");
    const settings = await import("./settings");
    const flat = templates.createTemplate({
      name: `In place ${Math.random().toString(36).slice(2)}`,
      prompt: "Work in the folder.",
      mountId: null,
      folder: null,
      isolate: false,
      permissionMode: "acceptEdits",
      agentId: null,
      model: null,
      budget: settings.chatGuards().budget,
    });
    flatTemplateId = flat.id;
    tailSection = tailWorkingIn("repo");
  });

  /** The landing section with its in-folder tail working in `folder` of the mount. */
  function tailWorkingIn(folder: string): typeof SECTION {
    return {
      nodes: [node("a"), mergeNode("m"), node("t", { templateId: flatTemplateId, folder })],
      edges: [
        { from: "L", to: "a", edge: "repeats" },
        { from: "a", to: "m", edge: "on-success" },
        { from: "m", to: "t", edge: "on-success" },
      ],
      body: ["a", "m", "t"],
    };
  }

  /** How long `driveWatching` leaves the instance between two steps, as `drive` does. */
  const STEP_MS = 50;
  /**
   * How often it looks within a step. Shorter than the 20 ms the harness leaves
   * of `awaitBatch`'s poll, and that is the point: a merge block is claimed
   * `thinking` inside `advanceInstances` and cannot settle before its first poll
   * has run out, so the look due this long after the claim finds it in flight
   * however short the land was. Looking once a step, a land shorter than the
   * step went by unseen.
   */
  const LOOK_MS = 5;

  /** `drive`, watching the merge block and the run behind it several times a step. */
  async function driveWatching(instanceId: string, leave?: () => void) {
    const seen = {
      looksThinking: 0,
      earlyTail: 0,
      landedWhenTailAppeared: null as boolean | null,
      mergeWhenTailAppeared: null as string | null,
    };
    const look = () => {
      const merge = workflows
        .blocksOf(instanceId)
        .find((b) => b.nodeId === passMemberId("L", 1, "m"));
      const members = membersOf(instanceId);
      const tail = members.find((m) => m.memberId === passMemberId("L", 1, "t"));
      const head = members.find((m) => m.memberId === passMemberId("L", 1, "a"));
      if (merge?.status === "thinking") seen.looksThinking += 1;
      if (merge && ["waiting", "thinking"].includes(merge.status) && tail) seen.earlyTail += 1;
      if (tail && seen.landedWhenTailAppeared === null) {
        seen.mergeWhenTailAppeared = merge?.status ?? null;
        seen.landedWhenTailAppeared = head ? isInMain(`uf/${head.runId}`) : false;
      }
      return members;
    };
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      settleQueuedRuns(instanceId, tailRun, leave);
      workflows.advanceInstances();
      let members = membersOf(instanceId);
      for (let waited = 0; waited < STEP_MS; waited += LOOK_MS) {
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
        members = look();
      }
      const live = workflows.blocksOf(instanceId).some((b) => b.status === "thinking");
      const queued = members.some(
        (m) =>
          (
            dbMod.db().prepare("SELECT status FROM runs WHERE id=?").get(m.runId) as
              | { status: string }
              | undefined
          )?.status === "queued",
      );
      if (!live && !queued) return { seen, members };
    }
    assert.fail("the instance never stopped moving");
  }

  it("is not created until the branches have landed in the folder", async () => {
    const instanceId = scene({ maxPasses: 1, section: tailSection });
    const { seen, members } = await driveWatching(instanceId);

    assert.ok(
      seen.looksThinking > 0,
      "the merge was never seen in flight, so the ordering below proves nothing",
    );
    assert.equal(seen.earlyTail, 0, "the run behind the merge existed while it was landing");
    assert.equal(seen.mergeWhenTailAppeared, "emitted");
    assert.equal(
      seen.landedWhenTailAppeared,
      true,
      "the run behind the merge was created before the branch reached main",
    );
    assert.ok(members.some((m) => m.memberId === passMemberId("L", 1, "t")));
    assert.equal(blockRow(instanceId, passMemberId("L", 1, "m")).status, "emitted");
  });

  it("is never created when the merge failed, and the failed land leaves the operator's tree as it was", async () => {
    // A dirty checkout is the operator's own edit, which the queue refuses to
    // merge over. The block behind an on-success link is blocked with the loop
    // stopped; the folder is exactly as the operator left it. (What the other
    // failure leaves — a merge `unwind` cannot take back — is why the server
    // refuses an on-finish link out of a merge into this block.)
    const instanceId = scene({ maxPasses: 1, section: tailSection });
    const dirty = path.join(repoRoot(), "uncommitted.txt");
    fs.writeFileSync(dirty, "half a thought\n");
    let status: string;
    try {
      const { members } = await driveWatching(instanceId);
      assert.equal(
        members.some((m) => m.memberId === passMemberId("L", 1, "t")),
        false,
        "the run behind a failed merge was created",
      );
      status = git(repoRoot(), "status", "--porcelain").trim();
    } finally {
      fs.rmSync(dirty, { force: true });
    }

    assert.equal(blockRow(instanceId, passMemberId("L", 1, "m")).status, "failed");
    const tail = blockRow(instanceId, passMemberId("L", 1, "t"));
    assert.equal(tail.status, "blocked");
    assert.match(tail.error ?? "", /did not land everything it was given/);
    assert.equal(status, "?? uncommitted.txt", "the failed land touched the operator's tree");
    const loopRow = blockRow(instanceId, "L");
    assert.equal(loopRow.status, "failed");
    assert.match(loopRow.error ?? "", /did not land everything it produced/);
  });

  // A case that fails part-way leaves what its tail wrote in the operator's
  // tree, and the next case would then be refused a merge for it.
  afterEach(() => {
    git(repoRoot(), "reset", "--hard", "-q");
    git(repoRoot(), "clean", "-fdq");
  });

  /**
   * What the tail leaves behind, for a loop that takes a second pass.
   *
   * Nothing commits an in-folder run's work, so an edit or a new file the tail's
   * agent did not commit is still in the operator's tree when the next pass
   * would open. Its isolated runs branch from the last commit and never see it,
   * and its merge is refused over it — after the runs were created and billed.
   * The loop stops before the pass exists instead.
   */
  const leavings: Array<[string, () => void, RegExp]> = [
    [
      "an edit to a tracked file",
      () => fs.appendFileSync(path.join(repoRoot(), "a.txt"), "tail was here\n"),
      // Quoted as git printed it, leading space and all.
      /\( M a\.txt/,
    ],
    [
      "a file git has not seen",
      () => fs.writeFileSync(path.join(repoRoot(), "tail-note.txt"), "tail was here\n"),
      /\(\?\? tail-note\.txt/,
    ],
  ];

  for (const [what, leave, shown] of leavings) {
    it(`does not open pass 2 over ${what} the tail left, and carries on once it is committed`, async () => {
      const instanceId = scene({ maxPasses: 2, section: tailSection });
      let left = false;
      const { members } = await driveWatching(instanceId, () => {
        if (left) return;
        left = true;
        leave();
      });

      const passTwo = (id: string) => id.startsWith(passMemberId("L", 2, ""));
      assert.deepEqual(
        members.map((m) => m.memberId).filter(passTwo),
        [],
        "pass 2 was billed over a folder its merge would be refused",
      );
      assert.deepEqual(
        workflows.blocksOf(instanceId).map((b) => b.nodeId).filter(passTwo),
        [],
        "pass 2 was opened over a folder its merge would be refused",
      );
      const loopRow = blockRow(instanceId, "L");
      assert.equal(loopRow.status, "failed");
      assert.match(loopRow.error ?? "", /Pass 2 of “Chip away” was not started/);
      assert.match(loopRow.error ?? "", /“T”/, "the sentence does not name the tail");
      assert.match(loopRow.error ?? "", shown);
      assert.match(loopRow.error ?? "", /commit what it changes/);

      // Offered without reading the folder, which the page polls; the press is
      // what reads it, and refuses with the sentence the loop failed on.
      const offered = workflows
        .pickUpsOf(workflows.getInstance(instanceId)!)
        .filter((p) => p.kind === "loop");
      assert.equal(offered.length, 1);
      assert.equal(offered[0].kind === "loop" ? offered[0].refusal : "?", null);
      const refused = workflows.resumeLoop(instanceId, "L");
      assert.equal(refused.ok, false, "the press carried a loop on over a dirty folder");
      assert.equal(refused.ok ? 0 : refused.status, 409);
      assert.equal(refused.ok ? "" : refused.error, loopRow.error);
      assert.equal(blockRow(instanceId, "L").status, "failed", "a refusal wrote nothing");

      git(repoRoot(), "add", "-A");
      git(repoRoot(), "commit", "-q", "-m", "what the tail left");

      const back = workflows
        .pickUpsOf(workflows.getInstance(instanceId)!)
        .filter((p) => p.kind === "loop");
      assert.equal(back[0].kind === "loop" ? back[0].refusal : "?", null);
      assert.deepEqual(workflows.resumeLoop(instanceId, "L"), { ok: true });
      const second = await driveWatching(instanceId, () => {});
      assert.ok(
        second.members.some((m) => passTwo(m.memberId)),
        "pass 2 never opened once the folder was clean",
      );
      assert.equal(blockRow(instanceId, passMemberId("L", 2, "m")).status, "emitted");
      assert.match(blockRow(instanceId, "L").error ?? "", /limit of 2 pass\(es\)/);
    });
  }

  // The pass's cost of a dirty folder is the cost of the folder its merges land
  // into: its branches are cut from that checkout and its merge is refused over
  // it. A tail is not required to work there, and what it leaves anywhere else
  // is neither.
  describe("working in a folder the pass's merges do not land into", () => {
    const elsewhere = () => path.join(root, MOUNT_DIR, "elsewhere");
    const passTwo = (id: string) => id.startsWith(passMemberId("L", 2, ""));

    beforeEach(() => {
      fs.rmSync(elsewhere(), { recursive: true, force: true });
      fs.mkdirSync(elsewhere(), { recursive: true });
    });

    async function takesBothPasses(leave: () => void): Promise<string> {
      const instanceId = scene({ maxPasses: 2, section: tailWorkingIn("elsewhere") });
      const { members } = await driveWatching(instanceId, leave);

      const loopRow = blockRow(instanceId, "L");
      assert.ok(
        members.some((m) => m.memberId === passMemberId("L", 2, "t")),
        `pass 2 never opened: ${loopRow.error}`,
      );
      assert.deepEqual(
        members.map((m) => m.memberId).filter(passTwo).sort(),
        [passMemberId("L", 2, "a"), passMemberId("L", 2, "t")].sort(),
      );
      assert.equal(blockRow(instanceId, passMemberId("L", 2, "m")).status, "emitted");
      assert.equal(loopRow.status, "emitted", loopRow.error ?? "");
      assert.match(loopRow.error ?? "", /limit of 2 pass\(es\)/);
      return instanceId;
    }

    it("opens pass 2 when the tail's folder is not a repository", async () => {
      await takesBothPasses(() =>
        fs.writeFileSync(path.join(elsewhere(), "note.txt"), "tail was here\n"),
      );
      assert.equal(git(repoRoot(), "status", "--porcelain").trim(), "");
    });

    it("opens pass 2 when the tail left an unrelated repository dirty and the merge's own is clean", async () => {
      git(elsewhere(), "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(elsewhere(), "kept.txt"), "kept\n");
      git(elsewhere(), "add", "-A");
      git(elsewhere(), "commit", "-q", "-m", "first");

      await takesBothPasses(() =>
        fs.writeFileSync(path.join(elsewhere(), "unrelated-note.txt"), "tail was here\n"),
      );
      assert.equal(git(repoRoot(), "status", "--porcelain").trim(), "");
      assert.equal(git(elsewhere(), "status", "--porcelain").trim(), "?? unrelated-note.txt");
    });

    it("still stops the loop when the tail works in a subdirectory of the repository and leaves it dirty", async () => {
      // A subdirectory is not another folder: its changes are the repository's,
      // and the merge is refused over them.
      const inside = path.join(repoRoot(), "inside");
      fs.mkdirSync(inside, { recursive: true });
      const instanceId = scene({ maxPasses: 2, section: tailWorkingIn("repo/inside") });
      let left = false;
      const { members } = await driveWatching(instanceId, () => {
        if (left) return;
        left = true;
        fs.writeFileSync(path.join(inside, "note.txt"), "tail was here\n");
      });

      assert.deepEqual(members.map((m) => m.memberId).filter(passTwo), []);
      const loopRow = blockRow(instanceId, "L");
      assert.equal(loopRow.status, "failed");
      assert.match(loopRow.error ?? "", /Pass 2 of “Chip away” was not started/);
      assert.match(loopRow.error ?? "", /“T”/);
      assert.match(loopRow.error ?? "", /\(\?\? inside\//);
    });
  });

  it("takes pass 2 as before when the tail left the folder clean", async () => {
    const instanceId = scene({ maxPasses: 2, section: tailSection });
    const { members } = await driveWatching(instanceId);

    assert.ok(members.some((m) => m.memberId === passMemberId("L", 2, "t")));
    assert.equal(blockRow(instanceId, passMemberId("L", 2, "m")).status, "emitted");
    const loopRow = blockRow(instanceId, "L");
    assert.equal(loopRow.status, "emitted", loopRow.error ?? "");
    assert.match(loopRow.error ?? "", /limit of 2 pass\(es\)/);
  });
});
