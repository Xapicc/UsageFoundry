import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
  type Plant,
  type Scene,
  type Watch,
  root,
  config,
  land,
  dbMod,
  git,
  isPlanted,
  through,
  resolvers,
  opened,
  scene,
  atRepo,
  atSlot,
  theFirstProbeStepIn,
  landedAt,
  secondMergeHeadReadIn,
  configOf,
  settled,
  theTipReadAfterTheCheckout,
  watching,
} from "./landResolverRechecksHarness";

/**
 * A link planted at a path Land or a conflict resolution proved before an `await` is not written through, measured from a squash a run on the same branch landed earlier.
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

describe("Land and a conflict resolution past a squash re-prove before each write", () => {
  /**
   * `scene`'s run, squash-landed into `main`, and a second link of its chain
   * that commits on the same branch in the same slot, so that landing or
   * resolving it is measured from the squash: `applyMergedTree` and
   * `openMergePastSquash`, which no other scene in this file reaches. With
   * `conflicting`, `main` has changed the line the second link changes.
   */
  async function pastSquash(name: string, opts: { conflicting?: boolean } = {}): Promise<Scene> {
    const s = scene(name);
    const squashed = await land.landRun(s.runId, "squash");
    assert.equal(squashed.ok, true, squashed.ok ? "" : squashed.reason);
    if (opts.conflicting) {
      fs.writeFileSync(path.join(s.repo, "shared.txt"), "main again\n");
      git(s.repo, "commit", "-qam", "main moved on past the squash");
      fs.writeFileSync(path.join(s.slot, "shared.txt"), "the second link's\n");
    } else {
      fs.writeFileSync(path.join(s.slot, "second.txt"), "the second link's\n");
      git(s.slot, "add", "second.txt");
    }
    git(s.slot, "commit", "-qam", "the second link's work");
    const runId = `${s.runId}-b`;
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, work_dir,
                           worktree_path, worktree_branch, worktree_base, worktree_base_branch, continues_run)
         SELECT ?, folder, prompt, status, budget, max_iterations, iterations,
                ?, ?, isolation, repo_root, work_dir,
                worktree_path, worktree_branch, worktree_base, worktree_base_branch, id
           FROM runs WHERE id = ?`,
      )
      .run(runId, Date.now() + 1, Date.now() + 1, s.runId);
    return { ...s, runId };
  }

  for (const [step, atExitOf] of [
    ["`update-ref --no-deref ORIG_HEAD` exits", (args: string[]) => args.includes("update-ref") && args.includes("ORIG_HEAD")],
    ["`merge -s ours` exits", (args: string[]) => args.includes("merge") && args.includes("ours")],
    ["`update-index --refresh` exits", (args: string[]) => args.includes("update-index") && args.includes("--refresh")],
  ] as const) {
    it(`lands nothing past a squash through a link at the operator's checkout planted as ${step}`, async () => {
      const s = await pastSquash(`land-past-squash-${step.split(" ")[0].replace(/\W/g, "")}`);
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && atExitOf(args) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const [step, atExitOf] of [
    [
      "the merge tree is written",
      (s: Scene) => {
        let opened = false;
        return (args: string[], cwd: string) => {
          opened ||= cwd === s.slot && args.includes("merge") && args.includes("ours");
          return opened && cwd === s.repo && args.includes("merge-tree");
        };
      },
    ],
    [
      "`update-index --refresh` exits",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.slot && args.includes("update-index") && args.includes("--refresh"),
    ],
    [
      "`read-tree -m -u` exits",
      (s: Scene) => (args: string[], cwd: string) => cwd === s.slot && args.includes("read-tree"),
    ],
  ] as const) {
    it(`opens no merge past a squash through a link at the slot planted as ${step}`, async () => {
      const s = await pastSquash(`resolve-past-squash-${step.split(" ")[1].replace(/\W/g, "")}`, {
        conflicting: true,
      });
      const p = atSlot(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: atExitOf(s) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  const slugOf = (step: string) => step.replace(/[^a-z]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();

  const theMergeTreeAfterTheMergeIn = (s: Scene, checkout: string) => {
    let opened = false;
    return (args: string[], cwd: string) => {
      opened ||= cwd === checkout && args.includes("merge") && args.includes("ours");
      return opened && cwd === s.repo && args.includes("merge-tree");
    };
  };

  for (const [step, after] of [
    ["`update-ref --no-deref ORIG_HEAD`", (s: Scene) => secondMergeHeadReadIn(s.repo)],
    [
      "`merge -s ours`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("update-ref") && args.includes("ORIG_HEAD"),
    ],
    [
      "`update-index --refresh`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("merge") && args.includes("ours"),
    ],
    [
      "`read-tree -m -u`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("update-index") && args.includes("--refresh"),
    ],
  ] as const) {
    it(`lands nothing past a squash through a link at the operator's checkout planted as ${step}'s first probe step exits`, async () => {
      const s = await pastSquash(`land-past-squash-probe-${slugOf(step)}`);
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, after(s)) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `a probe step ran through the link for ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const [step, after] of [
    ["`update-index --refresh`", (s: Scene) => theMergeTreeAfterTheMergeIn(s, s.slot)],
    [
      "`read-tree -m -u`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.slot && args.includes("update-index") && args.includes("--refresh"),
    ],
  ] as const) {
    it(`opens no merge past a squash through a link at the slot planted as ${step}'s first probe step exits`, async () => {
      const s = await pastSquash(`resolve-past-squash-probe-${slugOf(step)}`, { conflicting: true });
      const p = atSlot(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, after(s)) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], `a probe step ran through the link for ${step}`);
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  it("opens no merge past a squash through a link at the slot planted as the merge's first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-first-merge", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theTipReadAfterTheCheckout(s)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("stages no conflict past a squash through a link at the slot planted as the stages' first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-index-info", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => cwd === s.slot && args.includes("read-tree")),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(git(p.target, "status", "--porcelain"), git(p.aside, "status", "--porcelain"), "the link's target was staged");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("commits a clean merge past a squash through no link at the slot planted as the commit's first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-clean-commit", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The preview this press took reads a conflict. Once the tip is read, `main`
    // takes the change the branch makes, so the merge opened next is clean and
    // `openMergePastSquash` commits it.
    const afterTheTipRead = theTipReadAfterTheCheckout(s);
    let agreed = false;
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => {
        if (!agreed && afterTheTipRead(args, cwd)) {
          agreed = true;
          fs.writeFileSync(path.join(s.repo, "shared.txt"), "the second link's\n");
          git(s.repo, "commit", "-qam", "main makes the branch's change");
        }
        return cwd === s.slot && args.includes("read-tree");
      }),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(agreed, "main was not changed, so the merge was not clean");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the merge was committed in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
    );
  });

  /** `git count-objects -v` in `repo`, which an object written into its store changes. */
  const objectsIn = (repo: string) => git(repo, "count-objects", "-v");

  /** The ids of the loose objects in `repo`'s store. */
  function looseObjects(repo: string): Set<string> {
    const store = path.join(repo, ".git", "objects");
    return new Set(
      fs
        .readdirSync(store)
        .filter((fan) => /^[0-9a-f]{2}$/.test(fan))
        .flatMap((fan) => fs.readdirSync(path.join(store, fan)).map((rest) => `${fan}${rest}`)),
    );
  }

  /**
   * Plant `p` as `planting` says, then take out of the copy's store each loose
   * object of `kinds` the press wrote, and answer `count-objects` in the copy
   * as it then stood. The card's preview, earlier in the same press, writes the
   * very commits and tree the write under test would, within the same second,
   * and git writes nothing for an object its store already holds: left in, a
   * write through the link would leave the count where it was. No ref names
   * them, and a case planted after the merge's commits keeps commits, which
   * the merge-tree reads.
   */
  function plantCounting(
    p: Plant,
    planting: { atExitOf: (args: string[], cwd: string) => boolean; exits?: number },
    kinds: readonly string[],
  ): () => string {
    const before = looseObjects(p.link);
    let atPlant = "";
    watch = {
      ...p,
      ...planting,
      planted: () => {
        for (const id of looseObjects(p.target)) {
          if (before.has(id) || !kinds.includes(git(p.target, "cat-file", "-t", id))) continue;
          fs.rmSync(path.join(p.target, ".git", "objects", id.slice(0, 2), id.slice(2)));
        }
        atPlant = objectsIn(p.target);
      },
    };
    return () => atPlant;
  }

  /**
   * The two commits `overBase` writes over its base for the merge, named by the
   * commits it was handed. The card's preview names the refs instead, so its
   * own `commit-tree`s, earlier in the same press, never match.
   */
  const mergeCommitsOf = (s: Scene, ours: string, theirs: string) => ({
    atExitOf: (args: string[], cwd: string) =>
      cwd === s.repo && args.includes("commit-tree") && [ours, theirs].some((c) => args.includes(`${c}^{tree}`)),
    exits: 2,
  });

  const everyKind = ["commit", "tree", "blob"];

  for (const { step, slug, kinds, planting } of [
    {
      step: "the read of the target before them exits",
      slug: "target-read",
      kinds: everyKind,
      planting: (s: Scene) => {
        let checked = false;
        return {
          atExitOf: (args: string[], cwd: string) => {
            if (cwd !== s.repo) return false;
            // `mergePastSquash`'s `isAncestor`, then its read of the target,
            // which the card's own read of it came before.
            checked ||= args.includes("merge-base") && args[args.length - 2] === "refs/heads/main";
            return checked && args.includes("rev-parse") && args.includes("refs/heads/main");
          },
        };
      },
    },
    {
      step: "the commits the merge-tree reads exit",
      slug: "commits",
      kinds: ["tree", "blob"],
      planting: (s: Scene) => mergeCommitsOf(s, git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", s.branch)),
    },
  ]) {
    it(`writes no merge objects past a squash through a link at the operator's checkout planted as ${step}`, async () => {
      const s = await pastSquash(`land-past-squash-objects-${slug}`);
      // So that the merge comes to a tree no commit holds: with nothing on the
      // target past the squash it comes to the branch's own, already stored,
      // and the merge-tree has nothing to write anywhere.
      fs.writeFileSync(path.join(s.repo, "main.txt"), "the target's own\n");
      git(s.repo, "add", "main.txt");
      git(s.repo, "commit", "-qm", "main moved on past the squash");
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      const atPlant = plantCounting(p, planting(s), kinds);

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(
        through.filter((spawned) => /\b(commit-tree|merge-tree)\b/.test(spawned)),
        [],
        `objects were written through the link after ${step}`,
      );
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(objectsIn(p.target), atPlant(), "the link's target's object store was written");
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /is no longer the folder this run recorded inside its workspace mount — something moved or replaced it while the land was under way — so nothing was merged\.$/,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const { step, slug, kinds, planting } of [
    {
      step: "the read of the merge it opened exits",
      slug: "heads-read",
      kinds: everyKind,
      planting: (s: Scene) => ({
        atExitOf: (args: string[], cwd: string) =>
          cwd === s.slot && args.includes("rev-parse") && args.includes("HEAD") && args.includes("MERGE_HEAD"),
      }),
    },
    {
      step: "the commits the merge-tree reads exit",
      slug: "commits",
      kinds: ["tree", "blob"],
      planting: (s: Scene) => mergeCommitsOf(s, git(s.slot, "rev-parse", "HEAD"), git(s.repo, "rev-parse", "main")),
    },
  ]) {
    it(`writes no merge objects past a squash through a link at the repository root planted as ${step}`, async () => {
      const s = await pastSquash(`resolve-past-squash-objects-${slug}`, { conflicting: true });
      const p = atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      const atPlant = plantCounting(p, planting(s), kinds);

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(
        through.filter((spawned) => /\b(commit-tree|merge-tree)\b/.test(spawned)),
        [],
        `objects were written through the link after ${step}`,
      );
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(objectsIn(p.target), atPlant(), "the link's target's object store was written");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /This run's repository at \S+ is no longer the folder it recorded inside its workspace mount, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }
});
