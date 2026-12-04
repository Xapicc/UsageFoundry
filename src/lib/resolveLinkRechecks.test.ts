import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
  childProcess,
  type Plant,
  type Scene,
  type Watch,
  root,
  config,
  land,
  git,
  plant,
  isPlanted,
  through,
  resolvers,
  opened,
  scene,
  atRepo,
  atSlot,
  atAux,
  atAuxToOutside,
  theFirstProbeStepIn,
  settled,
  theTipReadAfterTheCheckout,
  watching,
} from "./landResolverRechecksHarness";

/**
 * A link planted at a path a conflict resolution proved before an `await` is not written through: the slot, the repository root and the temporary checkout, before the resolver, before every later write, at boot, and after waiting its turn on the repository.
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

/** The merge `startResolution` opens in the run's own slot. */
const theMergeIn = (slot: string) => (args: string[], cwd: string) =>
  cwd === slot && args.includes("merge") && args.includes("--no-edit");

/** `markerlessRefusal`'s read of the stages git left: the last git before the resolver is spawned. */
const theStagesReadIn = (checkout: string) => (args: string[], cwd: string) =>
  cwd === checkout && args.includes("ls-files") && args.includes("-u") && args.includes("-z");

describe("a conflict resolution re-proves its checkout and repository before the resolver and its commit", () => {
  for (const where of ["slot", "repository root"] as const) {
    const moved =
      where === "slot"
        ? "the checkout this resolution works in, is no longer a directory in the checkout store"
        : "repository at .* is no longer the folder it recorded inside its workspace mount";

    it(`reads and starts nothing after a link at the ${where} planted as the merge ends`, async () => {
      const s = scene(`resolve-merge-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theMergeIn(s.slot) };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], "git ran through the link after the merge");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        new RegExp(`${moved}, so the merge was not rolled back and no git was run through it`),
      );
      assert.equal(row, null, "a resolution was recorded as started");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    });

    it(`starts no resolver after a link at the ${where} planted as the last read before it ends`, async () => {
      const s = scene(`resolve-spawn-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theStagesReadIn(s.slot) };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], "git ran through the link after the last read");
      assert.equal(outcome.ok, false);
      assert.match(outcome.ok ? "" : outcome.reason, new RegExp(`${moved}, so no resolver was started`));
      assert.equal(row, null, "a resolution was recorded as started");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    });

    it(`commits nothing after a link at the ${where} planted while the resolver ran`, async () => {
      const s = scene(`resolve-after-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, inResolver: true };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.deepEqual(resolvers, [s.slot], "the resolver was not spawned in the run's slot");
      assert.ok(isPlanted(p), "the resolver did not plant the link, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the resolver");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed in the link's target");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });
  }
});

describe("a conflict resolution re-proves its checkout and repository before every later write", () => {
  const places = ["slot", "repository root", "temporary checkout"] as const;
  type Place = (typeof places)[number];
  const label = (where: Place) => ({ slot: "slot", "repository root": "root", "temporary checkout": "aux" })[where];
  const plantFor = (where: Place, s: Scene) =>
    where === "slot" ? atSlot(s) : where === "repository root" ? atRepo(s) : atAux(s);
  /** Where the merge is opened: the run's slot, or the checkout made because it is gone. */
  const checkoutOf = (where: Place, s: Scene) => (where === "temporary checkout" ? atAux(s).link : s.slot);

  for (const where of places) {
    it(`commits nothing after a link at the ${where} planted as after's add exits`, async () => {
      const s = scene(`resolve-add-${label(where)}`, {
        conflicting: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          cwd === checkout && args.includes("add") && args.some((arg) => arg.startsWith(":(top,literal)")),
      };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.deepEqual(resolvers, [checkout], "the resolver was not spawned in the checkout expected");
      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the resolution's add");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });

    it(`rolls nothing back through a link at the ${where} planted as the markerless read exits`, async () => {
      const s = scene(`resolve-markerless-${label(where)}`, {
        conflicting: true,
        markerless: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theStagesReadIn(checkout) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned on a markerless conflict");
      assert.deepEqual(through, [], "git ran through the link after the markerless read");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      const reason = outcome.ok ? "" : outcome.reason;
      assert.match(reason, /git left none in 1 file\./);
      assert.match(reason, /so the merge was not rolled back and no git was run through it/);
      assert.match(reason, new RegExp(`look at ${path.basename(checkout)} and at ${s.branch} before landing`));
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  for (const where of places) {
    it(`commits nothing after a link at the ${where} planted as after's unmerged read exits`, async () => {
      const s = scene(`resolve-unmerged-${label(where)}`, {
        conflicting: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          cwd === checkout && args.includes("ls-files") && args.includes("-u") && !args.includes("-z"),
      };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the unmerged read");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });
  }

  it("opens no merge through a link at the slot planted as the tip read before it exits", async () => {
    const s = scene("resolve-tip", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The tip read `startResolution` takes after `resolveCheckout`, whose
    // status read in the slot comes first; `landState` reads the same ref.
    let slotRead = false;
    watch = {
      ...p,
      atExitOf: (args, cwd) => {
        slotRead ||= cwd === s.slot && args.includes("status");
        return slotRead && cwd === s.repo && args.includes(`refs/heads/${s.branch}`);
      },
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the tip read");
    assert.equal(git(p.target, "rev-parse", s.branch), tip);
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/,
    );
  });

  it("aborts nothing through a link at the slot planted as an unresolvable merge's conflict read exits", async () => {
    const s = scene("resolve-unresolvable", { conflicting: true });
    // An untracked file in the slot that `main` now tracks: the merge stops
    // before writing anything and leaves no conflict to resolve.
    fs.writeFileSync(path.join(s.repo, "new.txt"), "main\n");
    git(s.repo, "add", "new.txt");
    git(s.repo, "commit", "-qm", "main adds a file");
    fs.writeFileSync(path.join(s.slot, "new.txt"), "untracked\n");
    const p = atSlot(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.slot && args.includes("--diff-filter=U"),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the conflict read");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /^git could not merge main into uf\/resolve-unresolvable: /);
    assert.match(reason, /so the merge was not rolled back and no git was run through it/);
  });

  it("removes nothing through a link at the temporary checkout planted as the rollback's abort exits", async () => {
    const s = scene("resolve-discard-rollback", { conflicting: true, markerless: true, slotGone: true });
    const p = atAux(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === p.link && args.includes("merge") && args.includes("--abort"),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the abort");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so it was not removed and no git was run through it\. The merge may still be open where it was made/,
    );
  });

  it("removes nothing through a link at the temporary checkout planted once the resolution is committed", async () => {
    const s = scene("resolve-discard-commit", { conflicting: true, slotGone: true });
    const p = atAux(s);
    let committed = false;
    watch = {
      ...p,
      atExitOf: (args, cwd) => {
        committed ||= cwd === p.link && args.includes("commit");
        return committed && cwd === p.link && args.at(-1) === "HEAD";
      },
    };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the commit");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.equal(row?.status, "completed");
  });

  for (const [step, atExitOf] of [
    ["an earlier attempt's checkout is removed", (aux: string) => (args: string[]) => args.includes("remove") && args.includes(aux)],
    ["the registry is pruned", () => (args: string[]) => args.includes("prune")],
  ] as const) {
    it(`makes no checkout after a link at the repository root planted as ${step}`, async () => {
      const s = scene(`resolve-${step.includes("pruned") ? "prune" : "leftover"}`, { conflicting: true, slotGone: true });
      const aux = atAux(s).link;
      // Left behind by an earlier attempt, so `resolveCheckout` removes it first.
      fs.mkdirSync(aux);
      const p = atRepo(s);
      const matches = atExitOf(aux);
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && matches(args) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, []);
      assert.deepEqual(through, [], "git ran through the link");
      assert.equal(fs.existsSync(aux), false, "a checkout was made through the link");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /repository at .* is no longer the folder it recorded inside its workspace mount, so no checkout was made to resolve in\.$/,
      );
    });
  }

  for (const step of ["worktree add", "its checkout"] as const) {
    it(`leaves the checkout locked after a link at the temporary checkout planted as ${step} exits`, async () => {
      const s = scene(`resolve-${step === "worktree add" ? "worktree-add" : "reset"}`, {
        conflicting: true,
        slotGone: true,
      });
      const p = atAux(s);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          step === "worktree add"
            ? cwd === s.repo && args.includes("worktree") && args.includes("add")
            : cwd === p.link && args.includes("reset") && args.includes("--hard"),
      };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, []);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      if (step === "worktree add") {
        assert.deepEqual(fs.readdirSync(p.target), [".git"], "files were checked out through the link");
      }
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /is no longer a directory in the checkout store, so no git was run through it and nothing was started\. Git still holds .* as a locked checkout of uf\//,
      );
      assert.equal(await settled(s.runId), null);
    });
  }

  it("at boot, closes nothing through a link at an interrupted resolution's checkout planted as its merge is read", async () => {
    const s = scene("resolve-boot", { conflicting: true, slotGone: true });
    const p = atAux(s);
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    assert.throws(() => git(p.link, "merge", "-q", "main"), "the merge the boot cleanup closes did not conflict");
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === p.link && args.includes("MERGE_HEAD"),
    };

    await land.abortInterruptedResolutions([s.runId]);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link at boot");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
  });

  it("at boot, aborts nothing through a link planted as the abort's first probe step exits", async () => {
    const s = scene("resolve-boot-probe", { conflicting: true, slotGone: true });
    const p = atAux(s);
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    assert.throws(() => git(p.link, "merge", "-q", "main"), "the merge the boot cleanup closes did not conflict");
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(p.link, (args, cwd) => cwd === p.link && args.includes("MERGE_HEAD")),
    };

    await land.abortInterruptedResolutions([s.runId]);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link at boot");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.match(git(p.target, "status", "--porcelain"), /^UU shared\.txt/m, "the merge in the link's target was aborted");
  });

  it("removes nothing through a link at an earlier attempt's checkout planted as the removal's first probe step exits", async () => {
    const s = scene("resolve-leftover-probe", { conflicting: true, slotGone: true });
    const p = atAuxToOutside(s);
    // Left behind by an earlier attempt and still registered, so `resolveCheckout`
    // removes it first. `--force` makes the repository root the removal's only
    // probe site, so nothing in the probe looks at this checkout again.
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    // `landState`'s last read, which comes ahead of the removal's probe.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("show")) };

    const outcome = await land.resolveConflicts(s.runId);

    // First, because a removal handed the link takes it away too.
    assert.deepEqual(through, [], "git ran through the link");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so what an earlier resolution left there was not removed and nothing was started\.$/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("prunes nothing through a link at the repository root planted as the prune's first probe step exits", async () => {
    const s = scene("resolve-prune-probe", { conflicting: true, slotGone: true });
    const aux = atAux(s).link;
    // Left behind by an earlier attempt, so the removal comes first and the
    // prune's probe follows it.
    fs.mkdirSync(aux);
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === s.repo && args.includes("remove") && args.includes(aux),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /repository at .* is no longer the folder it recorded inside its workspace mount, so no checkout was made to resolve in\.$/,
    );
  });

  it("removes nothing through a link at the temporary checkout planted as the removal's first probe step exits", async () => {
    const s = scene("resolve-discard-probe", { conflicting: true, markerless: true, slotGone: true });
    const p = atAuxToOutside(s);
    // The rollback's abort is the last git before the checkout is discarded,
    // and `--force` leaves the repository root as the removal's only probe site.
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === p.link && args.includes("merge") && args.includes("--abort"),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);

    // First, because a removal handed the link takes it away too.
    assert.deepEqual(through, [], "git ran through the link after the abort");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so it was not removed and no git was run through it\. The merge may still be open where it was made/,
    );
  });
});

describe("a conflict resolution asks before every child git spawns for a write, its probe steps included", () => {
  const noMergeOpened = /the checkout this resolution works in, is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/;
  const notRolledBack = /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/;
  const notCommitted = /so the resolution was not committed and nothing was rolled back through it/;

  it("opens no merge through a link at the slot planted as the merge's first probe step exits", async () => {
    const s = scene("resolve-merge-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theTipReadAfterTheCheckout(s)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, noMergeOpened);
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("aborts nothing through a link at the slot planted as an unresolvable merge's abort's first probe step exits", async () => {
    const s = scene("resolve-unresolvable-probe", { conflicting: true });
    // An untracked file in the slot that `main` now tracks: the merge stops
    // before writing anything and leaves no conflict to resolve.
    fs.writeFileSync(path.join(s.repo, "new.txt"), "main\n");
    git(s.repo, "add", "new.txt");
    git(s.repo, "commit", "-qm", "main adds a file");
    fs.writeFileSync(path.join(s.slot, "new.txt"), "untracked\n");
    const p = atSlot(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => cwd === s.slot && args.includes("--diff-filter=U")),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /^git could not merge main into uf\/resolve-unresolvable-probe: /);
    assert.match(reason, notRolledBack);
  });

  it("rolls nothing back through a link at the slot planted as the rollback's abort's first probe step exits", async () => {
    const s = scene("resolve-rollback-probe", { conflicting: true, markerless: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theStagesReadIn(s.slot)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned on a markerless conflict");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /git left none in 1 file\./);
    assert.match(reason, notRolledBack);
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("stages nothing through a link at the slot planted as after's add's first probe step exits", async () => {
    const s = scene("resolve-add-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The last child before the resolver is spawned, and `after`'s `add` is the next.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theStagesReadIn(s.slot)) };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.deepEqual(resolvers, [s.slot], "the resolver was not spawned in the checkout expected");
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
    assert.equal(git(p.target, "status", "--porcelain"), git(p.aside, "status", "--porcelain"), "the link's target was staged");
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", notCommitted);
  });

  it("commits nothing through a link at the slot planted as after's commit's first probe step exits", async () => {
    const s = scene("resolve-commit-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.slot,
        (args, cwd) => cwd === s.slot && args.includes("ls-files") && args.includes("-u") && !args.includes("-z"),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
    assert.equal(row?.status, "failed");
    const error = row?.error ?? "";
    assert.match(error, notCommitted);
    // The commit never ran, so the sentence is the ask's and not a failed commit's.
    assert.doesNotMatch(error, /could not be committed/);
  });
});

describe("a conflict resolution re-proves what it removes after waiting its turn on the repository", () => {
  const repoLock = require("./repoLock") as typeof import("./repoLock");
  const queue = (globalThis as unknown as { __ufRepoAdminQueue: Map<string, Promise<void>> }).__ufRepoAdminQueue;

  /**
   * Every git child spawned with a cwd or an argument at or under the link or
   * its target once the link stands. The harness's own record compares an
   * argument with the link whole, and `worktree remove --force` is handed the
   * checkout inside the store, below a link at the store.
   */
  function recordUnder(p: Plant): { calls: string[]; restore: () => void } {
    const harnessSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;
    const calls: string[] = [];
    const under = (at: string) =>
      [p.link, p.target].some((root) => at === root || at.startsWith(`${root}${path.sep}`));
    childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
      const args = (rest[0] ?? []) as string[];
      const cwd = String((rest[1] as { cwd?: string } | undefined)?.cwd ?? "");
      if (command === config.GIT_BIN && isPlanted(p) && (under(cwd) || args.some(under))) {
        calls.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
      }
      return harnessSpawn(command, ...rest);
    };
    return { calls, restore: () => void (childProcess.spawn = harnessSpawn) };
  }

  for (const where of ["checkout store", "repository root"] as const) {
    it(`removes nothing through a link at the ${where} planted while the resolution waited`, async () => {
      const s = scene(`resolve-queued-${where === "checkout store" ? "store" : "root"}`, {
        conflicting: true,
        slotGone: true,
      });
      const aux = atAux(s).link;
      // Left behind by an earlier attempt, so `resolveCheckout` removes it first.
      fs.mkdirSync(aux);
      fs.writeFileSync(path.join(aux, "left.txt"), "an earlier attempt's\n");
      const store = path.dirname(aux);
      const p: Plant =
        where === "checkout store"
          ? { link: store, target: `${store}-copy`, aside: `${store}-aside` }
          : atRepo(s);
      watch = p;
      const recorded = recordUnder(p);

      let queued: () => void = () => {};
      const resolutionQueued = new Promise<void>((resolve) => {
        queued = resolve;
      });
      // Held from here, and the link planted from inside the holder once the
      // resolution has queued behind it: the wait itself, not a stand-in.
      const holder = repoLock.withRepoAdmin(s.repo, async () => {
        await resolutionQueued;
        plant(p);
      });
      const holderTail = queue.get(s.repo);
      try {
        const outcome = land.resolveConflicts(s.runId);
        for (let i = 0; i < 1_000 && queue.get(s.repo) === holderTail; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.notEqual(queue.get(s.repo), holderTail, "the resolution never queued behind the holder");
        queued();
        await holder;
        const result = await outcome;

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(resolvers, []);
        assert.deepEqual(through, [], "git ran through the link");
        assert.deepEqual(recorded.calls, [], "git was handed a path through the link");
        const leftover = where === "checkout store" ? path.join(p.target, path.basename(aux)) : aux;
        assert.ok(fs.existsSync(path.join(leftover, "left.txt")), "what the earlier attempt left was removed");
        assert.equal(result.ok, false);
        assert.match(
          result.ok ? "" : result.reason,
          /, so what an earlier resolution left there was not removed and nothing was started\.$/,
        );
      } finally {
        recorded.restore();
        queued();
        // The store is every scene's, so it is put back for the cases after this one.
        if (where === "checkout store" && isPlanted(p)) {
          fs.rmSync(p.link);
          fs.renameSync(p.aside, p.link);
        }
      }
    });
  }
});
