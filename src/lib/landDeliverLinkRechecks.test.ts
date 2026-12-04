import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
  type Scene,
  type Watch,
  remotes,
  config,
  land,
  orchestrator,
  dbMod,
  settings,
  git,
  plant,
  isPlanted,
  through,
  opened,
  scene,
  atRepo,
  theFirstProbeStepIn,
  plantingCommand,
  landedAt,
  remoteHas,
  secondMergeHeadReadIn,
  configOf,
  watching,
} from "./landResolverRechecksHarness";
import { shortenSleep } from "./timerHarness";

/**
 * A link planted at a path Land or Deliver proved before an `await` is not written through: the operator's checkout, each write after the first, the probe steps before every write, Land's undo, and each caller of `seededOnBranch`.
 *
 * The harness, `landResolverRechecksHarness.ts`, says what the cases plant and
 * how; `node --test` runs a file's cases one after another, so the family is
 * three files rather than one.
 */

let watch: Watch | null = null;
watching.current = () => watch;
beforeEach(() => {
  watch = null;
});

describe("Land and Deliver re-prove the operator's checkout before writing in it", () => {
  it("lands nothing through a link the verify command planted, and runs no git through it", async () => {
    const s = scene("land-verify");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = p;
    settings.saveSettings({ landVerifyCommand: plantingCommand(p) });

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the verify command did not plant the link, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the check");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /is no longer the folder this run recorded .* so nothing was merged\./);
    assert.equal(landedAt(s.runId), null);
  });

  it("refuses a link planted in the read just before the merge", async () => {
    const s = scene("land-last-read");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: secondMergeHeadReadIn(s.repo) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /so nothing was merged\./);
    assert.equal(landedAt(s.runId), null);
  });

  it("pushes nothing through a link the verify command planted, and runs no git through it", async () => {
    const s = scene("deliver-verify");
    const p = atRepo(s);
    watch = p;
    settings.saveSettings({ landVerifyCommand: plantingCommand(p) });

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the verify command did not plant the link, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the check");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(
      delivered.ok ? "" : delivered.reason,
      /is no longer the folder this run recorded .* so nothing was pushed and no pull request was opened\./,
    );
  });

  it("refuses a link planted in the read just before the push", async () => {
    const s = scene("deliver-last-read");
    const p = atRepo(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // `seededOnBranch`'s `log` from `pushAndOpen`: Deliver's is measured from
    // the remote's target, and only this one of the two is handed the SHA.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("log") && args.includes(tip) && args.includes("refs/remotes/origin/main"),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, /so nothing was pushed and no pull request was opened\./);
  });
});

describe("Land and Deliver re-prove the operator's checkout before each write after the first", () => {
  it("commits nothing through a link planted as the squash merge exits", async () => {
    const s = scene("land-squash-commit");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && args.includes("merge") && args.includes("--squash") };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the squash merge");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the squash was committed through the link");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
    assert.equal(landed.ok, false);
    const reason = landed.ok ? "" : landed.reason;
    assert.match(reason, /so the merge was neither committed nor rolled back, and no git was run through it\./);
    assert.ok(reason.includes(`${s.repo} may hold the half-made merge`), reason);
    assert.equal(landedAt(s.runId), null);
  });

  for (const [step, atExitOf] of [
    ["the refused merge", (args: string[]) => args.includes("merge") && args.includes("--no-edit")],
    ["the refused merge's conflict read", (args: string[]) => args.includes("--diff-filter=U")],
  ] as const) {
    it(`rolls nothing back through a link planted as ${step} exits`, async () => {
      const s = scene(`land-unwind-${step.includes("read") ? "read" : "merge"}`);
      // The branch adds a file the operator's checkout ignores, so the status
      // reads clean, `--no-overwrite-ignore` makes git refuse the merge, and
      // `unwind` follows it.
      fs.writeFileSync(path.join(s.slot, "new.txt"), "branch\n");
      git(s.slot, "add", "new.txt");
      git(s.slot, "commit", "-qm", "the run adds a file");
      fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "new.txt\n");
      fs.writeFileSync(path.join(s.repo, "new.txt"), "the operator's\n");
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && atExitOf(args) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside));
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
    });
  }

  it("records no upstream through a link planted as the push exits, and still opens the pull request", async () => {
    const s = scene("deliver-set-upstream");
    const p = atRepo(s);
    const branchBefore = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && args.includes("push") };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the push");
    assert.equal(git(p.target, "rev-parse", s.branch), branchBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the upstream was written through the link");
    assert.ok(remoteHas(s), "the branch was not pushed before the link was planted");
    assert.equal(delivered.ok, true, delivered.ok ? "" : delivered.reason);
    assert.deepEqual(opened, [s.repo.split(path.sep).at(-1)]);
  });
});

describe("Land and Deliver ask before every child git spawns for a write, its probe steps included", () => {
  it("merges nothing through a link planted as the merge's first probe step exits", async () => {
    const s = scene("land-merge-probe");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, secondMergeHeadReadIn(s.repo)) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /so nothing was merged\.$/);
    assert.equal(landedAt(s.runId), null);
  });

  it("commits nothing through a link planted as the squash commit's first probe step exits", async () => {
    const s = scene("land-commit-probe");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === s.repo && args.includes("merge") && args.includes("--squash"),
      ),
    };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the squash was committed through the link");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(
      landed.ok ? "" : landed.reason,
      /so the merge was neither committed nor rolled back, and no git was run through it\./,
    );
    assert.equal(landedAt(s.runId), null);
  });

  it("pushes nothing through a link planted as the push's first probe step exits", async () => {
    const s = scene("deliver-push-probe");
    const p = atRepo(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) =>
          cwd === s.repo && args.includes("log") && args.includes(tip) && args.includes("refs/remotes/origin/main"),
      ),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(delivered)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, /so nothing was pushed and no pull request was opened\./);
  });

  it("records no upstream through a link planted as the upstream's first probe step exits, and still opens the pull request", async () => {
    const s = scene("deliver-upstream-probe");
    const p = atRepo(s);
    const branchBefore = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("push")),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), branchBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the upstream was written through the link");
    assert.ok(remoteHas(s), "the branch was not pushed before the link was planted");
    assert.equal(delivered.ok, true, delivered.ok ? "" : delivered.reason);
    assert.deepEqual(opened, [s.repo.split(path.sep).at(-1)]);
  });
});

describe("Land's undo asks before every child git spawns for a write, its probe steps included", () => {
  const theUndoSentence = /so the merge was neither committed nor rolled back, and no git was run through it\./;

  /** What the target of a link holds, as the copy of the checkout it is. */
  const stateOf = (repo: string) => ({
    main: git(repo, "rev-parse", "main"),
    status: git(repo, "status", "--porcelain"),
    config: configOf(repo),
  });

  it("aborts nothing through a link planted as the abort's first probe step exits", async () => {
    const s = scene("land-abort-probe");
    // The branch adds a file the operator's checkout ignores, so the status
    // reads clean, `--no-overwrite-ignore` makes git refuse the merge, and
    // `unwind` follows it.
    fs.writeFileSync(path.join(s.slot, "new.txt"), "branch\n");
    git(s.slot, "add", "new.txt");
    git(s.slot, "commit", "-qm", "the run adds a file");
    fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "new.txt\n");
    fs.writeFileSync(path.join(s.repo, "new.txt"), "the operator's\n");
    const p = atRepo(s);
    // `conflictedFiles`' read is the last child before the abort.
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("--diff-filter=U")),
    };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the link's target changed");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("retries the abort through no link planted as the retry's first probe step exits", async () => {
    const s = scene("land-abort-retry-probe");
    // `main` has a commit of its own, so the merge is a real one. Held at the
    // index lock, git writes MERGE_HEAD and stops, and the abort needs the
    // lock too: it is refused, and `unwind` waits and asks again.
    fs.writeFileSync(path.join(s.repo, "main-only.txt"), "main\n");
    git(s.repo, "add", "main-only.txt");
    git(s.repo, "commit", "-qm", "main moves on");
    fs.writeFileSync(path.join(s.repo, ".git", "index.lock"), "");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("--abort")),
    };

    // The link is planted as the retry's first step exits, so the wait before
    // it is a second of nothing.
    const retryWait = shortenSleep({ ms: [1_000, 2_000, 4_000], calledBy: "afterPassingRefusal" });
    let landed: Awaited<ReturnType<typeof land.landRun>>;
    try {
      landed = await land.landRun(s.runId, "merge");
    } finally {
      retryWait.restore();
    }
    assert.ok(retryWait.entered > 0, "the retry wait was never entered, so the retry was not exercised");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the link's target changed");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("resets nothing through a link planted as the reset's first probe step exits", async () => {
    const s = scene("land-reset-probe");
    // Another process holds `main`'s ref: the squash stages the branch's tree,
    // its commit is refused, and `reset --merge` takes the staging back out.
    fs.writeFileSync(path.join(s.repo, ".git", "refs", "heads", "main.lock"), "");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("commit")),
    };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.notEqual(git(p.target, "status", "--porcelain"), "", "the copy holds no squash to be reset");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the squash was reset in the link's target");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("takes a fast-forward back out through no link planted as the undo's first probe step exits", async () => {
    const s = scene("land-undo-ff-probe");
    // Another process holds `main`'s ref: git writes the branch's tree into
    // the checkout, then cannot move `main`, and leaves no merge to abort.
    fs.writeFileSync(path.join(s.repo, ".git", "refs", "heads", "main.lock"), "");
    const p = atRepo(s);
    // The abort finds no merge. After it, `unwind` reads MERGE_HEAD and then
    // `checkoutStateOf` does, which is the last child before the undo.
    const theCheckoutReadAfterTheAbort = () => {
      let aborted = false;
      let reads = 0;
      return (args: string[], cwd: string) => {
        aborted ||= cwd === s.repo && args.includes("--abort");
        return aborted && cwd === s.repo && args.includes("MERGE_HEAD") && ++reads === 2;
      };
    };
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theCheckoutReadAfterTheAbort()) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.notEqual(git(p.target, "status", "--porcelain"), "", "the copy holds no fast-forward to be taken back out");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the fast-forward was taken back out of the link's target");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });
});

/**
 * `seededOnBranch` asks the `stands` it is handed before its `log` and before
 * each `ls-tree`, and each of its five callers hands it a proof of its own. The
 * callee's per-`ls-tree` ask is pinned where it is read directly
 * (`slotLinkAfterCycle.test.ts`); what is pinned here is the argument, which a
 * caller left as `() => true` would never show anywhere else. Each case plants
 * a link to a copy, so that anything read through it answers as the real one
 * would, where the caller has awaited since its own proof and the read has not
 * begun, and asserts that the read's own children were never spawned through it
 * and that the caller's own refusal comes back. The handoff's is planted as the
 * `log` exits instead: its caller asks its own proof right before the call, with
 * nothing awaited between, so no window is left ahead of the callee's first ask.
 */
describe("each caller of seededOnBranch hands it a proof that refuses a link", () => {
  /** What a read of the branch's files is made of: `seededOnBranch`'s own children. */
  const seededReadsThrough = () => through.filter((call) => / (log|ls-tree) /.test(call));

  /** `seededRefusal`'s sentence for a read that was refused because the folder was no longer the one recorded. */
  const unreadBecauseMoved = (exit: "landing" | "delivering") =>
    new RegExp(
      `^Could not read which files uf/\\S+ carries, so whether it holds one copied in from your checkout is ` +
        `unknown, and ${exit} it waits until that can be read: .* is no longer the folder this run recorded ` +
        `inside its workspace mount — something moved or replaced it — so no git was run through it$`,
    );

  it("is the Land card poll's, asked after the reads between its proof and its own", async () => {
    const s = scene("stands-card");
    const p = atRepo(s);
    // The last read `landState` makes before `seededOnBranch`, which is where
    // its proof of the checkout was last awaited on.
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.repo && args.includes("rev-parse") && args.includes("refs/heads/main"),
    };

    const state = await land.landState(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    // Not `through` whole: the card's `rev-list` and `merge-base` follow the
    // seeded-file read and read through the link, which this ask was never for.
    assert.deepEqual(seededReadsThrough(), [], "the seeded-file read ran git through the link");
    assert.equal(state?.seeded?.ok, false, `the card read the branch's files through the link: ${JSON.stringify(state?.seeded)}`);
    assert.match(state?.blocked ?? "", unreadBecauseMoved("landing"));
  });

  it("is Land's own, asked of the tip it takes after the check has run", async () => {
    const s = scene("stands-land");
    const p = atRepo(s);
    // The second read of the branch: `landState`'s is the first, and the one
    // after it is `commitToLeave`'s, the last child before `landRun`'s own.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("rev-parse") && args.includes("--verify") && args.includes(`refs/heads/${s.branch}`),
      exits: 2,
    };
    const mainBefore = git(s.repo, "rev-parse", "main");

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, unreadBecauseMoved("landing"));
    assert.equal(landedAt(s.runId), null);
  });

  it("is the Deliver card's, asked once the route has read the Land card", async () => {
    const s = scene("stands-delivery");
    const p = atRepo(s);
    const state = await land.landState(s.runId);
    assert.equal(
      (await land.deliveryState(s.runId, state))?.possible,
      true,
      "the card did not offer Deliver before any link, so this proves nothing",
    );
    // The route awaits between `landState` and `deliveryState`, with nothing
    // there for a git child to be planted from: it is planted between the two.
    watch = p;
    plant(p);

    const delivery = await land.deliveryState(s.runId, state);

    assert.deepEqual(through, [], "git ran through the link");
    assert.equal(delivery.possible, false, "the card offered Deliver off a repository it did not read");
    assert.match(delivery.reason ?? "", unreadBecauseMoved("delivering"));
  });

  it("is Deliver's own, asked of the commit it pushes after the reads before it", async () => {
    const s = scene("stands-deliver");
    const p = atRepo(s);
    // The second read of the branch, as for Land: `commitToLeave`'s, after the
    // second `originPushUrls` and ahead of `pushAndOpen`'s own `log`.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("rev-parse") && args.includes("--verify") && args.includes(`refs/heads/${s.branch}`),
      exits: 2,
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, unreadBecauseMoved("delivering"));
  });

  it("is the handoff card's, asked before the target's tree is listed", async () => {
    const s = scene("stands-handoff");
    // A seeded file on the branch, so that the read lists the target's tree
    // once its `log` has named it. Planted as that `log` exits: the caller's own
    // asks sit right beside the callee's first, with nothing awaited between,
    // so this is the one window the argument alone covers.
    fs.writeFileSync(path.join(s.slot, ".env"), "SECRET=operator\n");
    git(s.slot, "add", ".env");
    git(s.slot, "commit", "-qm", "the run carries .env");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.repo && args.includes("log") && args.includes("--name-only"),
    };

    await orchestrator.emitHandoff(s.runId, orchestrator.getRun(s.runId)!, s.slot);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the log");
    const cards = dbMod
      .db()
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'handoff' ORDER BY id")
      .all(s.runId) as Array<{ payload: string }>;
    assert.equal(cards.length, 1, "the handoff wrote no card");
    const card = JSON.parse(cards[0].payload) as { merge: string | null; mergeBlocked: string | null };
    assert.equal(card.merge, null, "a merge command was offered off a repository that was not read");
    assert.match(card.mergeBlocked ?? "", unreadBecauseMoved("landing"));
  });

  /**
   * The cases above plant ahead of the callee's first ask, bar the handoff's.
   * The callee asks again before its first `ls-tree` and before its second, so a
   * caller whose argument held at the first and not at the later two (a proof
   * that answers once and is then cached) passes all of them, and is caught
   * here. Each case plants as a child of the read itself exits, on a branch that
   * carries `.env`, so that the read has a path to look up in the target's tree.
   *
   * Land's own and Deliver's own read the branch after the card did, and a
   * branch carrying `.env` at the card's read is refused there first; so `.env`
   * reaches the branch between the two, as the Commit button would put it there
   * while the check ran.
   */
  describe("and keeps refusing it once the read has begun", () => {
    type Spawned = (args: string[], cwd: string) => boolean;

    /** The two children of the read a link is planted after: its `log`, and the first of its two `ls-tree`s. */
    const READS = [
      { slug: "log", name: "its log", is: (args: string[]) => args.includes("log") && args.includes("--name-only") },
      { slug: "ls-tree", name: "its first ls-tree", is: (args: string[]) => args.includes("ls-tree") },
    ];
    type Read = (typeof READS)[number];

    /**
     * That child of the read in the operator's checkout, for the exit's own
     * measure: Land and the handoff list `main`, Deliver the remote's copy of it.
     */
    const childOf =
      (s: Scene, read: Read, exit: "land" | "deliver"): Spawned =>
      (args, cwd) =>
        cwd === s.repo && read.is(args) && args.includes(exit === "land" ? "refs/heads/main" : "refs/remotes/origin/main");

    /** What the Land card's Commit button does to a branch: it gains a file seeding copies in. */
    function carryEnv(s: Scene): void {
      fs.writeFileSync(path.join(s.slot, ".env"), "SECRET=operator\n");
      git(s.slot, "add", ".env");
      git(s.slot, "commit", "-qm", "the run carries .env");
    }

    /**
     * `.env` reaches the branch as `arrival` is spawned, and `planting` is asked
     * of every child after it. `arrival` is a child that does not read the
     * branch's files, so that it racing the commit changes nothing the press
     * answers, and it is spawned after the caller's first read and before its
     * second. Nothing before `arrival` can plant: those reads are the first
     * read's, which find no `.env` and so run no `ls-tree`.
     */
    function carryingEnvAt(s: Scene, arrival: Spawned, planting: Spawned): Spawned {
      let arrived = false;
      return (args, cwd) => {
        if (!arrived) {
          arrived = arrival(args, cwd);
          if (arrived) carryEnv(s);
          return false;
        }
        return planting(args, cwd);
      };
    }
    /** `landState`'s count of the commits each side has, the first child after its seeded-file read. */
    const afterTheCardsRead =
      (s: Scene): Spawned =>
      (args, cwd) =>
        cwd === s.repo && args.includes("rev-list");
    /** `pushAndOpen`'s first read of the remote, the first child after `seededForDeliver`'s. */
    const afterTheRoutesRead =
      (s: Scene): Spawned =>
      (args, cwd) =>
        cwd === s.repo && args.includes("remote");

    for (const read of READS) {
      it(`is the Land card poll's, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-card-${read.slug}`);
        carryEnv(s);
        const p = atRepo(s);
        watch = { ...p, atExitOf: childOf(s, read, "land") };

        const state = await land.landState(s.runId);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        // Not `through` whole, for the reason the first case gives.
        assert.deepEqual(seededReadsThrough(), [], "the seeded-file read ran git through the link");
        assert.equal(state?.seeded?.ok, false, `the card read the branch's files through the link: ${JSON.stringify(state?.seeded)}`);
        assert.match(state?.blocked ?? "", unreadBecauseMoved("landing"));
      });

      it(`is Land's own, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-land-${read.slug}`);
        const p = atRepo(s);
        watch = { ...p, atExitOf: carryingEnvAt(s, afterTheCardsRead(s), childOf(s, read, "land")) };
        const mainBefore = git(s.repo, "rev-parse", "main");

        const landed = await land.landRun(s.runId, "merge");

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
        assert.equal(landed.ok, false);
        assert.match(landed.ok ? "" : landed.reason, unreadBecauseMoved("landing"));
        assert.equal(landedAt(s.runId), null);
      });

      it(`is the Deliver card's, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-delivery-${read.slug}`);
        const p = atRepo(s);
        const state = await land.landState(s.runId);
        carryEnv(s);
        // The card refuses the branch for the file itself before any link, in the
        // sentence a read that worked gives: the one the link must not be mistaken for.
        const unlinked = await land.deliveryState(s.runId, state);
        assert.equal(unlinked.possible, false);
        assert.match(unlinked.reason ?? "", /\.env/);
        assert.doesNotMatch(unlinked.reason ?? "", unreadBecauseMoved("delivering"));
        watch = { ...p, atExitOf: childOf(s, read, "deliver") };

        const delivery = await land.deliveryState(s.runId, state);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(delivery.possible, false, "the card offered Deliver off a repository it did not read");
        assert.match(delivery.reason ?? "", unreadBecauseMoved("delivering"));
      });

      it(`is Deliver's own, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-deliver-${read.slug}`);
        const p = atRepo(s);
        watch = { ...p, atExitOf: carryingEnvAt(s, afterTheRoutesRead(s), childOf(s, read, "deliver")) };

        const delivered = await land.deliverRun(s.runId);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
        assert.deepEqual(opened, []);
        assert.equal(delivered.ok, false);
        assert.match(delivered.ok ? "" : delivered.reason, unreadBecauseMoved("delivering"));
      });
    }

    // Its `log` is the first case of the describe above: the handoff's own ask
    // sits beside the callee's first, so only this one is a window.
    it("is the handoff card's, with the link planted as its first ls-tree exits", async () => {
      const s = scene("held-handoff-ls-tree");
      carryEnv(s);
      const p = atRepo(s);
      watch = { ...p, atExitOf: childOf(s, READS[1], "land") };

      await orchestrator.emitHandoff(s.runId, orchestrator.getRun(s.runId)!, s.slot);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the read had begun");
      const cards = dbMod
        .db()
        .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'handoff' ORDER BY id")
        .all(s.runId) as Array<{ payload: string }>;
      assert.equal(cards.length, 1, "the handoff wrote no card");
      const card = JSON.parse(cards[0].payload) as { merge: string | null; mergeBlocked: string | null };
      assert.equal(card.merge, null, "a merge command was offered off a repository that was not read");
      assert.match(card.mergeBlocked ?? "", unreadBecauseMoved("landing"));
    });
  });
});
