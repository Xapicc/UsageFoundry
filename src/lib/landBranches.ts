/**
 * Every branch this app produced, and the two doors that take one away.
 *
 * Split from `land.ts` on 2026-11-29. `branchInventory` lists what a page may
 * reach — the candidate set, the selection, the probes — and the deletion doors:
 * `deleteBranch` removes only the exact tip it proved against the target, and
 * `purgeClaimedBranch` is the deliberate other door the second claim brackets.
 * It imports the shared reads from `landState.ts` and never from `land.ts`,
 * which it would cycle with; `land.ts` re-exports this half's surface.
 */

import { BranchInOperation, LandOutcome, NO_CLOCK, aheadRangeFor, branchOwner, certificationOf, chainBlocker, chainRuns, checkHoldsSlot, countAhead, countPastSquash, isLandedTip, isUnmerged, landState, loopRefusal, loopStillRepeating, mergeHeadIn, operationOn, parseStatusZ, readIfPresent, repoPathFor, repositoryMoved, short, slotMidOperation, squashBase, worktreeHolding, worktreeListing } from "./landState";
import fs from "node:fs";
import path from "node:path";
import { git, isSlotDirectory, isStoreDirectory } from "./git";
import { withRepoAdmin } from "./repoLock";
import { db } from "./db";
import { certificationReading } from "./localCertification";
import { type CertificationReadingDTO } from "./apiTypes";
import { MAX_WORKTREE_SLOTS, activeRuns, describeFolder, emitRunEvent, forgetSlotVerdict, getRun, refundedCyclesSql, repoSlug, worktreeStore, type RunRow } from "./orchestrator";

/* ------------------------------------------------------------------ */
/* Deleting a landed branch                                            */
/* ------------------------------------------------------------------ */

/**
 * Delete a branch whose commits are all in its target.
 *
 * The one action here with no undo, so it is offered for merged branches only —
 * and "merged" is re-established from git at the moment of the request rather
 * than read from `landed_at`, because `reopenRun` can put commits back on a
 * branch this tool landed weeks ago.
 *
 * Its checkout goes first when one is still registered, because the ref is
 * deleted with `update-ref`, which does not ask whether a checkout is standing
 * on it; a slot holding uncommitted work is left alone rather than forced, and
 * one stopped mid-rebase or mid-bisect on the branch refuses the Delete.
 */
export async function deleteBranch(runId: string): Promise<LandOutcome> {
  const run = getRun(runId);
  if (!run?.worktree_branch || !run.repo_root) {
    return { ok: false, reason: "This run has no branch." };
  }
  const state = await landState(runId);
  if (!state) return { ok: false, reason: "This run has no branch." };
  if (!state.branchExists) return { ok: false, reason: "This branch is already gone." };
  if (["running", "queued", "paused", "waiting-for-stack"].includes(run.status)) {
    return { ok: false, reason: "This run is still active." };
  }
  // Merged is not "finished" once a chain shares the ref: the run behind this
  // one is going to commit to the branch this would delete, and git's ancestry
  // test says nothing about commits that have not been made yet.
  const heir = chainBlocker(run.id, state.chain);
  if (heir) {
    return {
      ok: false,
      reason: `Run ${short(heir.runId)} is ${heir.status} and set to carry this branch on. Deleting it now would take its starting point away.`,
    };
  }
  // Always a person: nothing automatic in this app deletes a branch, and a
  // pass's merge block lands one rather than removing it.
  const repeating = loopStillRepeating(state.chain, null);
  if (repeating) {
    return {
      ok: false,
      reason: loopRefusal(
        repeating,
        "deleting it now would take the next pass's starting point away",
      ),
    };
  }

  const repoRoot = repoPathFor(run.repo_root);
  if (!repoRoot) {
    return { ok: false, reason: "This run's repository is no longer inside a workspace mount." };
  }

  // A squash rewrites the commits, so git's ancestry test can never call this
  // branch merged. The tip recorded at land time is the stronger statement in
  // that case — it says *these exact commits* are the ones that were taken —
  // and it stops being true the moment the branch moves or the target loses
  // the squash, which are precisely when deleting would lose something.
  if (!state.merged && !state.landedUnchanged) {
    return {
      ok: false,
      reason: run.landed_at
        ? `${state.branch} has gained commits since it was landed. Land those too, or delete it by hand.`
        : `${state.branch} has ${state.ahead ?? "uncounted"} commit(s) that are not in ${state.target ?? "any branch"}. Deleting it would be the only unrecoverable thing here.`,
    };
  }

  // Which checkout holds the branch, and which tip is being judged, are read
  // **inside** the claim that removes them, not before: the run loop prunes and
  // adds against this same registry at every isolated run start, so a slot read
  // outside would be a slot another caller has since taken or freed.
  // `repoLock.ts` says what the claim is for.
  const ref = `refs/heads/${state.branch}`;
  const freed = await withRepoAdmin(
    repoRoot,
    async (): Promise<{ ok: true; slot: string | null } | { ok: false; reason: string }> => {
      const read = await git(repoRoot, ["rev-parse", "--verify", ref]);
      if (!read.ok) {
        return {
          ok: false,
          reason: `Could not read ${state.branch} (${read.stderr.split("\n")[0]}), so nothing was deleted.`,
        };
      }
      const tip = read.stdout;
      // The check above, asked again of the exact commit about to be deleted
      // and before anything is removed, so a refusal here changes nothing.
      // Never `git branch -d`'s own check: that asks whether the branch is in
      // HEAD of the operator's checkout, which is not the target whenever they
      // are working on something else, and it refused every merged branch then.
      // The chain's landed tips rather than this run's, as `landState` read
      // them for the check above: a link whose owner squash-landed the branch
      // passes that check, and a per-run compare here refused it as having
      // changed while it was being checked.
      const safe =
        (await isLandedTip(repoRoot, state.target, chainRuns(run), tip)) ||
        (state.target !== null &&
          (
            await git(
              repoRoot,
              ["merge-base", "--is-ancestor", tip, `refs/heads/${state.target}`],
              NO_CLOCK,
            )
          ).ok);
      if (!safe) {
        return {
          ok: false,
          reason: `${state.branch} is no longer in ${state.target ?? "its target"}: one of the two changed while this was being checked. Nothing was deleted.`,
        };
      }

      // Before the holder is removed, so a refusal here changes nothing either.
      const midOperation = await worktreeMidOperation(repoRoot, state.branch);
      if (!midOperation.ok) return { ok: false, reason: `${midOperation.reason} Nothing was deleted.` };
      if (midOperation.found) {
        const { checkout, operation } = midOperation.found;
        return {
          ok: false,
          reason:
            `The checkout at ${checkout} is in the middle of a ${operation} of ${state.branch}, ` +
            `and deleting the branch under it would break the ${operation}'s last step. ` +
            `Finish or abort it there first.`,
        };
      }

      const held = await worktreeHolding(repoRoot, state.branch);
      if (held) {
        const unsafe = heldCheckoutRefusal(held, repoRoot);
        if (unsafe) return { ok: false, reason: unsafe };
        // A directory deleted by hand has no work in it to lose and no status
        // to read — `git status` fails when its cwd is gone, which this used
        // to report as uncommitted work — and the `worktree remove` below
        // drops only its registration.
        if (!nothingAtPath(held)) {
          const status = await git(held, ["status", "--porcelain"]);
          if (!status.ok) {
            return {
              ok: false,
              reason:
                `The status of its checkout at ${held} could not be read ` +
                `(${status.stderr.split("\n")[0]}), so nothing was deleted.`,
            };
          }
          if (status.stdout !== "") {
            return {
              ok: false,
              reason: `Its checkout at ${held} still holds uncommitted work. Clear it first.`,
            };
          }
        }
        // Asked in the turn that starts the removal, for `purgeClaimedBranch`'s
        // reason: a plain `worktree remove` still takes the ignored files with it.
        const underCheck = checkHoldsSlot(
          held,
          state.branch,
          "deleting now would remove the checkout from under the command",
          "Nothing was deleted.",
        );
        if (underCheck) return { ok: false, reason: underCheck };
        // Asked again by `git()` before each child it spawns for the removal,
        // the first of them before anything else, for `sweepCheckouts`'
        // reason: the status read is an await in which the directory read
        // clean can be swapped for a link, and so is each of the probe's own
        // children. The root as well, for `repoRootMovedRefusal`'s reason.
        const swapped = () =>
          heldCheckoutRefusal(held, repoRoot) ??
          repoRootMovedRefusal(repoRoot, "Nothing was deleted.");
        // Load-bearing, not tidiness: `update-ref` below deletes a ref a
        // checkout is standing on without a word, where `git branch` refused.
        // Removing the holder — and git refusing to remove the operator's own
        // checkout — is what stands in for that refusal.
        const removed = await git(repoRoot, ["worktree", "remove", held], {
          stands: () => swapped() === null,
        });
        if (!removed.ok) {
          return {
            ok: false,
            reason: swapped() ?? `Could not remove its checkout: ${removed.stderr.split("\n")[0]}`,
          };
        }
      }

      // After the removal's await, or the registry reads' when no checkout held
      // the branch, and before each of the deletion's probe steps.
      const movedBeforeDelete = () =>
        repoRootMovedRefusal(
          repoRoot,
          held
            ? `Its checkout at ${held} had already been removed, and ${state.branch} was not deleted.`
            : "Nothing was deleted.",
        );
      // Compare-and-delete: refused unless the ref still points at the tip just
      // proved, so a commit made since the proof keeps the branch.
      const del = await git(repoRoot, ["update-ref", "-d", "--no-deref", ref, tip], {
        stands: () => movedBeforeDelete() === null,
      });
      if (!del.ok) {
        return {
          ok: false,
          reason:
            movedBeforeDelete() ??
            `git refused to delete the branch: ${del.stderr.split("\n")[0]}` +
              (held ? ` Its checkout at ${held} had already been removed.` : ""),
        };
      }
      return { ok: true, slot: held };
    },
  );
  if (!freed.ok) return freed;
  const slot = freed.slot;
  const leftover = await dropBranchConfig(repoRoot, state.branch);

  emitRunEvent({
    runId,
    ts: Date.now(),
    kind: "land",
    payload: { branch: state.branch, deleted: true, worktreeRemoved: slot ?? null },
  });

  return {
    ok: true,
    message:
      (slot
        ? `Deleted ${state.branch} and freed its checkout slot.`
        : `Deleted ${state.branch}.`) +
      (leftover ? ` Its tracking configuration was left behind: ${leftover}` : ""),
  };
}

/**
 * Remove a deleted branch's `[branch "…"]` config section, or say why not.
 *
 * `git branch -d` did this as part of deleting; `update-ref` knows nothing of
 * config. The section is what Deliver's `push --set-upstream` writes, and left
 * behind it is one stale entry in the operator's `.git/config` per delivered
 * branch deleted here, and an upstream silently handed to any branch somebody
 * later makes under that name.
 */
async function dropBranchConfig(repoRoot: string, branch: string): Promise<string | null> {
  const keys = await git(repoRoot, ["config", "--local", "--name-only", "--list"]);
  if (!keys.ok) return keys.stderr.split("\n")[0];
  // A variable name holds no dot, so anything after one more belongs to a
  // different branch whose name merely starts with this one's and a dot.
  const prefix = `branch.${branch}.`;
  const tracked = keys.stdout
    .split("\n")
    .some((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("."));
  if (!tracked) return null;
  // After the deletion's await and the read above, for `repoRootMovedRefusal`'s
  // reason: through a link, this strips the section from the far repository's
  // `.git/config`. The branch is already gone by now, so this is a leftover to
  // report rather than a refusal.
  const moved = repositoryMoved(repoRoot);
  if (moved) return `${moved}, so the section was not removed and no git was run through it.`;
  const removed = await git(repoRoot, [
    "config",
    "--local",
    "--remove-section",
    `branch.${branch}`,
  ]);
  return removed.ok ? null : removed.stderr.split("\n")[0];
}

/**
 * Whether a checkout git's registry names may be read by this app's git: the
 * operator's own, which `repoPathFor` proved inside its mount, or a directory
 * `isSlotDirectory` passes. The registry records a path, and a link planted
 * there, or at the store above it, is followed by every git call made in it.
 */
function registeredCheckoutStands(checkout: string, repoRoot: string): boolean {
  return checkout === repoRoot || isSlotDirectory(checkout);
}

/**
 * Why Delete or Purge may not hand the checkout holding a branch to git, or
 * null when it may.
 *
 * Every hold check ahead of the removal is keyed on the registry's string, so a
 * link at a slot passed them all, and Purge ran `status` at the far end and
 * then `worktree remove --force <link>`, which emptied the directory the link
 * pointed at before failing on the link itself (driven, board task 964bcbca).
 * Refused rather than unlinked, as the sweep skips one: this app never makes a
 * link at a slot, and the person who pressed the button should hear that one
 * is there before anything is removed. Nothing at the path is let through,
 * because there is nothing to delete through, and `worktree remove` then drops
 * only the registration (measured, git 2.39.5) — which is what a slot deleted
 * by hand needs before its branch can go.
 */
function heldCheckoutRefusal(held: string, repoRoot: string): string | null {
  if (registeredCheckoutStands(held, repoRoot)) return null;
  if (nothingAtPath(held)) return null;
  return (
    `The checkout at ${held} is not a directory standing at that path inside a workspace ` +
    "mount (a symbolic link there or above it is not), so this app will not read or remove it. " +
    "Nothing was deleted."
  );
}

/**
 * Why Delete or Purge may not write in the repository root now, or null when
 * it may, with `left` saying what had already been removed.
 *
 * Each proves the root once with `repoPathFor` and then awaits the registry,
 * the holding checkout's status and its removal before the next write, all
 * with the root as cwd. A link planted at the root in any of those awaits had
 * `worktree remove`, `update-ref -d` and `branch -D` run in the far repository,
 * deleting its same-named branch (board task c2688346). So this is asked with
 * nothing awaited before each of those writes, as `git()`'s `stands`, which
 * asks it before each probe step as well (board task 3a361500); the registry
 * string checks in `heldCheckoutRefusal` say nothing about the root itself.
 */
function repoRootMovedRefusal(repoRoot: string, left: string): string | null {
  const moved = repositoryMoved(repoRoot);
  return moved ? `${moved}, so no git was run through it. ${left}` : null;
}

/**
 * Whether an `lstat` says there is nothing at `target`. `ENOENT` only: the
 * errors that are not absence (`ENOTDIR`, `ELOOP`) read as something being
 * there that cannot be looked at, which is not a reading that it is gone.
 */
function nothingAtPath(target: string): boolean {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/**
 * A checkout mid-rebase or mid-bisect on this branch, which `worktreeHolding`
 * cannot see.
 *
 * Both operations detach HEAD, so `worktree list` shows the checkout as
 * detached, and keep the branch's name in a file instead — which is where
 * `git branch -d` looked (`find_shared_symref`) and `update-ref -d` does not.
 * No commit is lost by deleting under one, since the tip was just proved to be
 * in the target, but a rebase's last step is writing the rebased commits back
 * to that ref: `rebase --continue` then fails and leaves the checkout detached
 * on them.
 *
 * Every git directory is read, the repository's own and each
 * `worktrees/<id>`, because this state is per checkout. Absence is the only
 * reading taken as "not in use": a directory that could not be read is a
 * refusal, since a guard that read it as idle would delete on a guess.
 */
async function worktreeMidOperation(
  repoRoot: string,
  branch: string,
): Promise<{ ok: true; found: BranchInOperation | null } | { ok: false; reason: string }> {
  const common = await git(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (!common.ok) {
    return { ok: false, reason: `Could not find its git directory: ${common.stderr.split("\n")[0]}` };
  }
  const commonDir = path.resolve(repoRoot, common.stdout);

  try {
    const gitDirs = [{ dir: commonDir, checkout: repoRoot }];
    const linked = path.join(commonDir, "worktrees");
    for (const id of readIfPresent(() => fs.readdirSync(linked)) ?? []) {
      const dir = path.join(linked, id);
      // `gitdir` points at the checkout's `.git` file. Without it the entry is
      // still a checkout's state, and the refusal names the entry instead.
      const pointer = readIfPresent(() => fs.readFileSync(path.join(dir, "gitdir"), "utf8"));
      gitDirs.push({ dir, checkout: pointer ? path.dirname(pointer.trim()) : dir });
    }

    for (const { dir, checkout } of gitDirs) {
      const operation = operationOn(dir, branch);
      if (operation) return { ok: true, found: { checkout, operation } };
    }
    return { ok: true, found: null };
  } catch (err) {
    return {
      ok: false,
      reason:
        "Could not read whether a checkout is mid-rebase on it: " +
        (err instanceof Error ? err.message : String(err)),
    };
  }
}

/** The body of `purgeBranch`, bracketed by its claim on the checkout. */
export async function purgeClaimedBranch(
  run: RunRow,
  repoRoot: string,
  branch: string,
): Promise<LandOutcome> {
  // Against the target, and against the base commit when the target has been
  // renamed away — which is what the Land card counted for the sheet this press
  // came from. Anything git will not count is null and said to be, never 0.
  const ahead =
    (await countAhead(
      repoRoot,
      aheadRangeFor({ target: run.worktree_base_branch, base: run.worktree_base, branch }),
    )) ??
    (await countAhead(repoRoot, aheadRangeFor({ target: null, base: run.worktree_base, branch })));

  // The registry read and both writes in one claim, for `deleteBranch`'s
  // reason: the run loop prunes and adds against this registry at every
  // isolated run start. The live-holder check is inside it as well — it is the
  // one refusal here that is about a directory somebody else owns, and asking
  // it outside would be asking about the registry as it was.
  const purged = await withRepoAdmin(
    repoRoot,
    async (): Promise<
      { ok: true; slot: string | null; discarded: number | null } | { ok: false; reason: string }
    > => {
      let held = await worktreeHolding(repoRoot, branch);
      // A rebase or bisect detaches HEAD, so `worktree list` names nobody while
      // the run's own slot is part-way through one, and `branch -D` below was
      // refused as checked out at that very slot on every press. Freeing that
      // slot is what this door is for, and removing it ends the operation.
      // Anybody else's checkout is left to git's refusal, and so is a registry
      // that could not be read: git reads the same files before it deletes.
      if (!held) {
        const mid = await worktreeMidOperation(repoRoot, branch);
        if (mid.ok && mid.found?.checkout === run.worktree_path) held = mid.found.checkout;
      }
      let lost: number | null = 0;
      if (held) {
        const holder = activeRuns().find((r) => r.worktree_path === held);
        if (holder) {
          return {
            ok: false,
            reason: `Run ${holder.id.slice(0, 8)} has that checkout. Wait for it to finish.`,
          };
        }
        const unsafe = heldCheckoutRefusal(held, repoRoot);
        if (unsafe) return { ok: false, reason: unsafe };

        const status = await git(held, ["status", "--porcelain", "-z"], { trim: false });
        lost = status.ok ? parseStatusZ(status.stdout).length : null;

        // Asked after the status read, in the turn that starts the removal: a
        // check can take its hold during that await. While a verify command has
        // the slot — or has switched a later run's checkout to this branch — this
        // press owns neither the directory nor what is ignored in it.
        const underCheck = checkHoldsSlot(
          held,
          branch,
          "purging now would delete the checkout from under the command",
          "Nothing was deleted.",
        );
        if (underCheck) return { ok: false, reason: underCheck };
        // Again before each child of the removal, for `deleteBranch`'s reason;
        // here a link swapped in costs the far directory's whole contents, and
        // `--force` makes the root the probe's only site, so nothing but this
        // looks at the slot again before git resolves it (driven, board task
        // 3a361500).
        const swapped = () =>
          heldCheckoutRefusal(held, repoRoot) ??
          repoRootMovedRefusal(repoRoot, "Nothing was deleted.");

        // `--force` is the whole difference from `deleteBranch`, which leaves a
        // checkout with work in it alone. Here that work is what is being purged.
        const removed = await git(repoRoot, ["worktree", "remove", "--force", held], {
          stands: () => swapped() === null,
        });
        if (!removed.ok) {
          return {
            ok: false,
            reason: swapped() ?? `Could not remove its checkout: ${removed.stderr.split("\n")[0]}`,
          };
        }
        // The slot is gone, so whatever admission remembered about it is about
        // a directory that no longer exists — see `forgetSlotVerdict`.
        forgetSlotVerdict(held);
      }

      // After the removal's await, or the registry reads' when no checkout held
      // the branch, and before each of the deletion's probe steps.
      const movedBeforeDelete = () =>
        repoRootMovedRefusal(
          repoRoot,
          held
            ? `Its checkout at ${held} had already been removed, with anything uncommitted ` +
              `in it, and ${branch} was not deleted.`
            : "Nothing was deleted.",
        );
      const del = await git(repoRoot, ["branch", "-D", branch], {
        stands: () => movedBeforeDelete() === null,
      });
      if (!del.ok) {
        return {
          ok: false,
          reason: movedBeforeDelete() ?? `git refused to delete the branch: ${del.stderr.split("\n")[0]}`,
        };
      }
      return { ok: true, slot: held, discarded: lost };
    },
  );
  if (!purged.ok) return purged;
  const slot = purged.slot;
  const discarded = purged.discarded;

  emitRunEvent({
    runId: run.id,
    ts: Date.now(),
    kind: "land",
    payload: {
      branch,
      deleted: true,
      purged: true,
      commits: ahead,
      discarded,
      worktreeRemoved: slot ?? null,
    },
  });

  return { ok: true, message: purgedMessage(branch, ahead, discarded) };
}

/**
 * The sentence a purge answers with. Null is a count git would not give, and
 * it is said as that: this is the only account the operator gets of what was
 * destroyed, and a sentence that left it out read as nothing having gone.
 */
export function purgedMessage(
  branch: string,
  commits: number | null,
  discarded: number | null,
): string {
  const lost = [
    commits ? `${commits} commit${commits === 1 ? "" : "s"}` : null,
    discarded ? `${discarded} uncommitted path${discarded === 1 ? "" : "s"}` : null,
  ].filter(Boolean);

  return [
    `Purged ${branch}.`,
    lost.length ? `${lost.join(" and ")} went with it.` : null,
    commits === null ? "How many commits went with it could not be counted." : null,
    discarded === null ? "What was uncommitted in its checkout could not be read." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/* ------------------------------------------------------------------ */
/* Inventory                                                           */
/* ------------------------------------------------------------------ */

export interface BranchSummary {
  runId: string;
  runStatus: RunRow["status"];
  branch: string;
  target: string | null;
  repoRoot: string;
  repoLabel: string;
  createdAt: number;
  /** See `LandState.ahead`: null is "could not count", never "none". */
  ahead: number | null;
  merged: boolean;
  /** Landed by this tool and unchanged since — how a squash shows as done. */
  landedUnchanged: boolean;
  /**
   * Uncommitted paths in the checkout still holding this branch. Null when no
   * checkout holds it, when its status could not be read, or when the probe cap
   * below was reached — never "clean".
   */
  uncommitted: number | null;
  /**
   * Whether a checkout held this branch when the row was read.
   *
   * It is what separates the two halves of a null `uncommitted`: false is
   * "there was nothing to ask git about", true is "we asked and have no
   * answer" — a probe the cap did not reach, or a `git status` that failed.
   * Without it the page cannot tell a branch with no checkout from a run whose
   * work it could not see, and reads both as a run that wrote nothing.
   */
  heldByCheckout: boolean;
  /**
   * The probe saw a merge in progress in that checkout — the state
   * `commitRefusal` refuses — so the page can withhold Commit rather than have
   * the press find out. False is "not seen": a row nothing probed, or one git
   * could not answer for, which leaves the door to the server's own refusal.
   */
  merging: boolean;
  /**
   * The probe found that checkout part-way through a rebase or bisect of this
   * branch, the other state `commitRefusal` refuses. It counts as holding the
   * branch (`heldByCheckout`) although `worktree list` shows it detached, and
   * is never also `merging`. Null is "not seen", as for `merging`.
   */
  operation: BranchInOperation["operation"] | null;
  exists: boolean;
  active: boolean;
  landedAt: number | null;
  prompt: string;
  /** `BranchSummaryDTO.certification`: `certificationReading` of the gate Land applies. */
  certification: CertificationReadingDTO | null;
}

/** A checkout the allocator will not reuse, and what is in the way. */
export interface DirtySlot {
  /** Directory name inside the store — what the operator has to go and find. */
  name: string;
  /** Uncommitted paths in it, or null when its status could not be read. */
  uncommitted: number | null;
}

/** One repository's checkout slots, so exhaustion is visible before it bites. */
export interface CheckoutStoreSummary {
  repoRoot: string;
  repoLabel: string;
  store: string;
  /** `MAX_WORKTREE_SLOTS`. */
  ceiling: number;
  /** Slots a queued, running or paused run holds. */
  heldByRuns: number;
  /** Existing checkouts nothing holds that cannot be reused, lowest slot first. */
  dirty: DirtySlot[];
  /**
   * Slot numbers still allocatable, or null when the probe cap stopped the walk
   * — "not counted", never a claim that there are none left.
   */
  free: number | null;
}

/** One repository holding branches, and how many of them it holds. */
export interface BranchRepo {
  repoRoot: string;
  repoLabel: string;
  branches: number;
}

export interface BranchInventory {
  branches: BranchSummary[];
  /**
   * Branches matching the filter that this page does not show — across every
   * run this app has recorded, not merely the ones a run-count window reached.
   */
  notShown: number;
  /** Branches matching the filter, in total. */
  total: number;
  /** Where this page starts in that list. */
  offset: number;
  /** How many branches this page was allowed to examine. */
  limit: number;
  /** The repository filter in force, or null for every repository. */
  repo: string | null;
  /** Every repository holding a branch, whatever the filter — for the picker. */
  repos: BranchRepo[];
  /**
   * Slot pressure for the repositories on this page — see `checkoutStores`.
   *
   * Scoped to what was examined rather than to every repository in `repos`, for
   * the reason the branch cap exists at all: each checkout costs a `git status`,
   * and a filter that pays for repositories it is not showing is the cost this
   * page bounds everywhere else.
   */
  checkouts: CheckoutStoreSummary[];
}

/** Branches examined per request. Each costs a `rev-list --count`. */
const MAX_INVENTORY = 60;
/** Checkouts whose status is read per request. Each is another git process. */
const MAX_PENDING_PROBES = 20;
/** Checkout slots whose status is read per request. Each is another git process. */
const MAX_SLOT_PROBES = 48;

/**
 * What each repository's checkout store holds, and how much of it is left.
 *
 * The gap this fills: running out of slots is now a refusal — an isolated run
 * on a repository with none left does not start at all — and until this there
 * was nowhere an operator could see that coming. The number that matters is not
 * the branches on this page but the *slots* behind them, since a slot holding
 * uncommitted work is retired until somebody deals with it (`slotIsDirty`, and
 * the comment above it says why that is right) while nothing reclaims one.
 *
 * Read by directory listing rather than by walking 1…64: a slot number with no
 * directory is free and costs nothing to establish, so the cost is one `git
 * status` per checkout that actually exists, capped like every other probe on
 * this page. The one thing this cannot see is a directory left under this
 * repository's slot name by an older build of this app that named slots the
 * lossy way — `allocateSlotPath` skips such a directory, so `free` is an upper
 * bound there rather than a count. `worktreeSlug` is what made that near
 * impossible; see its own note.
 */
export async function checkoutStores(
  repoRoots: readonly string[],
): Promise<CheckoutStoreSummary[]> {
  const held = new Set(
    activeRuns()
      .map((r) => r.worktree_path)
      .filter((p): p is string => !!p),
  );

  const stores: CheckoutStoreSummary[] = [];
  let probes = 0;

  for (const repoRoot of repoRoots) {
    const store = worktreeStore(repoRoot);
    // A store that is a link, or resolves out of its mount, is not one this app
    // would put a checkout in, and `readdir` and every `status` below would
    // answer for wherever it points. Skipped as an unreadable store is.
    if (!store || !isStoreDirectory(store)) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(store);
    } catch {
      // No store yet, or one that cannot be read. Either way this cannot say
      // anything true about how many slots are left, and a row claiming all of
      // them are free is the sentence a refusal would contradict.
      continue;
    }

    const slug = repoSlug(repoRoot);
    const slotNumber = (name: string): number | null => {
      if (!name.startsWith(`${slug}-`)) return null;
      const tail = name.slice(slug.length + 1);
      if (!/^\d+$/.test(tail)) return null;
      const n = Number(tail);
      return n >= 1 && n <= MAX_WORKTREE_SLOTS ? n : null;
    };

    // The union of what is on disk and what a live run has been given, because
    // the two do not have to agree: a slot is claimed at admission and the
    // checkout is created when the run starts, so a queued run holds a slot
    // number with no directory behind it yet. Counting directories alone would
    // report that number free while the allocator is already skipping it. The
    // run pass runs second so a held slot that also exists reads as held.
    const occupied = new Map<number, "held" | "onDisk">();
    for (const name of entries) {
      const n = slotNumber(name);
      if (n !== null) occupied.set(n, "onDisk");
    }
    for (const heldPath of held) {
      if (path.dirname(heldPath) !== store) continue;
      const n = slotNumber(path.basename(heldPath));
      if (n !== null) occupied.set(n, "held");
    }

    let heldByRuns = 0;
    let capped = false;
    const dirty: DirtySlot[] = [];

    for (const n of [...occupied.keys()].sort((a, b) => a - b)) {
      if (occupied.get(n) === "held") {
        heldByRuns++;
        continue;
      }
      const name = `${slug}-${n}`;
      const slotPath = path.join(store, name);
      // A link, or anything else that is not a directory of its own, is never
      // handed out by `allocateSlotPath` and never given to git here: listed as
      // a slot that could not be read, so `free` does not count it either.
      if (!isSlotDirectory(slotPath)) {
        dirty.push({ name, uncommitted: null });
        continue;
      }
      if (probes >= MAX_SLOT_PROBES) {
        capped = true;
        continue;
      }
      probes++;
      const status = await git(slotPath, ["status", "--porcelain", "-z"], {
        trim: false,
      });
      // Unreadable counts as dirty, exactly as `slotIsDirty` counts it. The
      // allocator will skip this slot, so listing it as free would say the
      // opposite of what the next run on this repository is refused for.
      if (!status.ok) {
        dirty.push({ name, uncommitted: null });
        continue;
      }
      const uncommitted = parseStatusZ(status.stdout).length;
      if (uncommitted > 0) dirty.push({ name, uncommitted });
    }

    stores.push({
      repoRoot,
      repoLabel: describeFolder(repoRoot).relPath || repoRoot,
      store,
      ceiling: MAX_WORKTREE_SLOTS,
      heldByRuns,
      dirty,
      free: capped ? null : MAX_WORKTREE_SLOTS - heldByRuns - dirty.length,
    });
  }

  return stores;
}

/**
 * One branch's runs in chain order, oldest first.
 *
 * Ordered by how far down the `continuesRun` links a run sits, rather than by
 * the order the query handed them over. That order is `created_at DESC`, and a
 * chain is written in a single synchronous pass — `createRun` runs from entry to
 * INSERT with no await, and a workflow instantiates its whole graph that way —
 * so two links routinely share a millisecond and which of them comes back first
 * is then whatever the sort felt like. `nextQueuedIn` needed `batch_id` for the
 * same collision; here no tiebreak would do, because the true order *is* the
 * links. Reading it off them is what stops the wrong link being named the
 * branch's owner, and that failure does not degrade gracefully: the row this
 * page keeps then refuses to land, naming an owner whose row it never listed,
 * and the branch has no route in the UI that reaches it at all.
 *
 * Depth rather than a walk from the head, because it is total. A member whose
 * predecessor is not in the group — purged out from under it, or never on this
 * branch — is depth 0 beside the real first link instead of derailing the walk,
 * and a hand-edited row that made a chain a cycle stops at its own `seen` set
 * and keeps the arrival order this replaced. Equal depths keep that order too,
 * which is why the base is reversed first: for everything the links cannot
 * separate, oldest-first is still the best reading available.
 */
function chainOrder<T extends BranchCandidate>(held: readonly T[]): T[] {
  const byId = new Map(held.map((r) => [r.id, r]));
  const depth = new Map<string, number>();
  for (const run of held) {
    const seen = new Set<string>([run.id]);
    let links = 0;
    for (let up = run; up.continuesRun; ) {
      const prev = byId.get(up.continuesRun);
      if (!prev || seen.has(prev.id)) break;
      seen.add(prev.id);
      links++;
      up = prev;
    }
    depth.set(run.id, links);
  }
  return [...held]
    .reverse()
    .sort((a, b) => depth.get(a.id)! - depth.get(b.id)!);
}

/**
 * One row per branch, not one per run that has held it.
 *
 * A chain of runs extending each other shares a ref, and this page is a list of
 * *branches* — so three links would otherwise be three rows with identical
 * ahead counts, identical merge state, three Land checkboxes and, because the
 * table keys on the branch, three identical React keys. Picking two of them
 * would queue the same branch twice, which is precisely the "once per link"
 * failure `landRefusal` exists to stop.
 *
 * The row kept is `branchOwner`'s, so the page and the Land button agree about
 * which run answers for the branch — see `chainOrder` for where that order
 * comes from, which is not the order the runs arrive in.
 *
 * A `waiting` link is missing from this list entirely (its branch is null until
 * it is released), so a row can look landable while a run is queued up behind
 * it. That is the same approximation `canLand` on the page already makes and
 * says so: the structural question is answered here, and whether it can really
 * be landed is re-derived from git and the full chain by `landRun`.
 */
function oneRunPerBranch<T extends BranchCandidate>(runs: readonly T[]): T[] {
  const byBranch = new Map<string, T[]>();
  for (const run of runs) {
    const key = `${run.repoRoot}\0${run.branch}`;
    const list = byBranch.get(key);
    if (list) list.push(run);
    else byBranch.set(key, [run]);
  }

  const kept: T[] = [];
  for (const held of byBranch.values()) {
    if (held.length === 1) {
      kept.push(held[0]);
      continue;
    }
    const chain = chainOrder(held).map((r) => ({
      runId: r.id,
      status: r.status,
      iterations: r.iterations,
      refundedCycles: r.refundedCycles,
    }));
    const owner = branchOwner(chain);
    kept.push(held.find((r) => r.id === owner) ?? held[0]);
  }
  return kept;
}

/** Everything the selection below reads off a branch-bearing run, and no more. */
export interface BranchCandidate {
  id: string;
  status: RunRow["status"];
  iterations: number;
  /** `refundedCyclesSql` — what `branchOwner` reads beside `iterations`. */
  refundedCycles: number;
  repoRoot: string;
  branch: string;
  /** `runs.continues_run` — the link `chainOrder` reads. Null for a first link. */
  continuesRun: string | null;
}

/** Which slice of the inventory a caller is asking for. */
export interface BranchQuery {
  /** `repo_root` to keep, or null/undefined for every repository. */
  repo?: string | null;
  /** Branches to skip, in the order below. */
  offset?: number;
  /** Branches to examine. Clamped to `MAX_INVENTORY`, whatever is asked for. */
  limit?: number;
  /**
   * Skip the two reads that cost a `git status` apiece — the checkouts' pending
   * work and the slot census — for a caller that only needs each branch's
   * `ahead`, `merged` and `landedUnchanged`. Up to 68 of them a request, and
   * `GET /api/branches` is deliberately not polled for that cost.
   *
   * The probed fields come back as "not asked", which is what the page already
   * reads a row the probe cap did not reach as, and `checkouts` is empty. A
   * caller that drew either would draw a clean checkout and a store with nothing
   * in it, so only `landableBranches` passes it.
   */
  light?: boolean;
}

export interface BranchSelection<T> {
  /** The branches this request pays git for, in the order they are listed. */
  examined: T[];
  total: number;
  offset: number;
  limit: number;
  notShown: number;
  /** Branch counts per repository, over the *unfiltered* set. */
  repos: Array<{ repoRoot: string; branches: number }>;
}

/**
 * Which branches this request examines, and what it must say about the rest.
 *
 * Pure, and separated from the git work below for the reason `selectPromotable`
 * is separated from the spawn: the failure mode is silent. A branch dropped here
 * is work committed on a ref with no route in the UI that reaches it — nothing
 * throws, nothing is red, and the count that ought to say so is computed from
 * the same truncated list. So `total` is counted over every candidate handed in
 * and `notShown` is derived from it rather than from the page.
 *
 * `runs` must be newest-first, as the query that feeds it orders them. The
 * collapse to one row per branch happens *before* the slice, so a page holds
 * `limit` branches rather than `limit` runs, and a chain of five links does not
 * consume five rows of somebody's page.
 *
 * `repos` is deliberately computed over the unfiltered set: it is what the
 * picker is drawn from, and a filter that removes the other repositories from
 * the list you would use to change it is a filter you cannot get out of.
 */
export function selectBranchCandidates<T extends BranchCandidate>(
  runs: readonly T[],
  query: BranchQuery = {},
): BranchSelection<T> {
  const all = oneRunPerBranch(runs);

  const counts = new Map<string, number>();
  for (const run of all) counts.set(run.repoRoot, (counts.get(run.repoRoot) ?? 0) + 1);

  const matching = query.repo ? all.filter((r) => r.repoRoot === query.repo) : all;

  // A limit that is missing, zero, negative or unreadable is the default page
  // rather than the smallest legal one: these arrive off a query string, and a
  // one-row page is a far worse answer to a typo than the ordinary one.
  const asked = Math.floor(Number(query.limit));
  const limit =
    Number.isFinite(asked) && asked > 0
      ? Math.min(MAX_INVENTORY, asked)
      : MAX_INVENTORY;
  // Clamped rather than refused: an offset past the end is what pressing Next
  // on a page that shrank under you produces, and an empty page with an honest
  // total is a better answer than a 400.
  const offset = Math.min(
    Math.max(0, Math.floor(Number(query.offset) || 0)),
    Math.max(0, matching.length - 1),
  );
  const examined = matching.slice(offset, offset + limit);

  return {
    examined,
    total: matching.length,
    offset,
    limit,
    notShown: matching.length - examined.length,
    repos: [...counts].map(([repoRoot, branches]) => ({ repoRoot, branches })),
  };
}

/**
 * Every branch-bearing run this app has recorded, newest first.
 *
 * A query of its own rather than `listRuns(400)` and a filter, because the
 * question is "which branches exist" and answering it from the newest N *runs*
 * silently stops answering it: at twenty-five concurrent runs the 400 newest are
 * about five hours of work, after which a branch is not merely off the page but
 * uncounted, so nothing on the page can say it is there. Only the columns the
 * selection reads are fetched — the full rows for the handful actually examined
 * are read back afterwards, so a machine with fifty thousand runs on it does not
 * load fifty thousand prompts to list sixty branches.
 *
 * `rowid DESC` breaks a shared millisecond, which a fan-out's one synchronous
 * pass produces: `idx_runs_created` returns a tie oldest-written first, so a
 * held-clock batch listed its branches in the reverse of "newest first".
 */
function branchBearingRuns(): Array<BranchCandidate & { createdAt: number }> {
  return db()
    .prepare(
      `SELECT id, status, iterations, ${refundedCyclesSql()} AS refundedCycles,
              repo_root AS repoRoot,
              worktree_branch AS branch, continues_run AS continuesRun,
              created_at AS createdAt
         FROM runs
        WHERE isolation = 'worktree'
          AND worktree_branch IS NOT NULL
          AND repo_root IS NOT NULL
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all() as Array<BranchCandidate & { createdAt: number }>;
}

/** A collected branch row, as far as the probe decision needs to see it. */
export interface ProbeCandidate {
  /**
   * The checkout worth asking about this branch — the one still holding it, or
   * the run's own slot when it is detached and may be stopped mid-operation — or
   * null when there is none.
   */
  slot: string | null;
}

/**
 * Which collected rows are worth a `git status`, by index into the list.
 *
 * Decided in one synchronous pass before any probe is dispatched, because the
 * probes below run concurrently and a `probes < MAX_PENDING_PROBES` test spread
 * across awaits no longer caps anything: every turn scheduled together reads
 * the counter before any of them has incremented it, so the cap is exceeded by
 * however many happened to start at once, and *which* rows got a probe becomes
 * a function of how the event loop interleaved them — two identical requests
 * answering with `uncommitted` on different branches, with nothing anywhere
 * saying so. Deciding here keeps the cap exact and keeps the answer the one the
 * serial loop gave: the first `limit` rows, in page order, with a checkout to
 * ask — one still holding the branch, or the run's own slot where it is
 * detached, which is what a stopped rebase looks like. Rows without one are
 * skipped without spending cap, since there is nothing to ask git about.
 */
export function selectProbeTargets(
  rows: readonly ProbeCandidate[],
  limit: number,
): number[] {
  const picked: number[] = [];
  for (let i = 0; i < rows.length && picked.length < limit; i++) {
    if (rows[i].slot) picked.push(i);
  }
  return picked;
}

/**
 * Read-only git children one pool of this page keeps in flight.
 *
 * The page runs two — the commit counts and the status probes are independent
 * of each other — so at most sixteen `git` processes exist at once, against a
 * page whose ceilings are sixty counts and twenty probes. The bound is about
 * the container rather than about correctness: this app is also running agents,
 * and forking every probe at once to save a wave is not a trade worth making.
 */
const BRANCH_GIT_CONCURRENCY = 8;

/**
 * Run `fn` over `items` with at most `limit` in flight, results in input order.
 *
 * Deliberately the same worker pool `transcripts.ts` runs its scan through,
 * copied rather than imported because that one is private to its module, and
 * exported for `projects.ts`, whose inventory is bounded the same way. A pool
 * rather than chunked `Promise.all` batches for the same reason it gives: a
 * batch runs at the speed of its slowest member and leaves the other slots
 * idle, and a `git status` costs whatever the checkout it lands on is worth —
 * 140 ms against a 15,082-entry worktree, a few against a small one.
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return out;
}

/**
 * One branch's row with its two per-branch git reads still outstanding.
 *
 * Collected across every repository before either is run, so both can be
 * resolved concurrently: neither depends on the other, on any other branch's
 * answer, or on anything the collecting loop writes.
 */
interface PendingBranch extends ProbeCandidate {
  summary: Omit<
    BranchSummary,
    "ahead" | "uncommitted" | "heldByCheckout" | "merging" | "operation" | "landedUnchanged"
  >;
  /**
   * Whether `worktree list` shows `slot` holding the branch. False is a detached
   * slot that is only asked: it counts as holding the branch if the probe finds
   * it mid-operation on it.
   */
  held: boolean;
  repoRoot: string;
  /** See `aheadRangeFor`; null when there is nothing to count. */
  aheadRange: string | null;
  /** What `isLandedTip` is asked about this row; null when the branch is gone. */
  landed: { tip: string | undefined; chain: RunRow[] } | null;
}

/**
 * Every branch this app has produced, with enough state to decide about it.
 *
 * Grouped by repository so the two set-shaped questions — which refs still
 * exist, and which are merged into a given target — are one `for-each-ref` each
 * rather than one git call per branch. The per-branch commit count is not
 * set-shaped and stays one call, which is what the cap above bounds. That cap is
 * on the *page*, not on what exists: `query` is what moves which sixty branches
 * are paid for, and the counts beside them describe the whole set.
 */
export async function branchInventory(
  query: BranchQuery = {},
): Promise<BranchInventory> {
  const selection = selectBranchCandidates(branchBearingRuns(), query);

  const rows =
    selection.examined.length === 0
      ? []
      : (db()
          .prepare(
            `SELECT * FROM runs WHERE id IN (${selection.examined
              .map(() => "?")
              .join(",")})`,
          )
          .all(...selection.examined.map((r) => r.id)) as RunRow[]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const examined = selection.examined
    .map((r) => byId.get(r.id))
    .filter((r): r is RunRow => r !== undefined);
  const active = new Set(activeRuns().map((r) => r.id));

  const byRepo = new Map<string, RunRow[]>();
  for (const run of examined) {
    const list = byRepo.get(run.repo_root!) ?? [];
    list.push(run);
    byRepo.set(run.repo_root!, list);
  }

  const pending: PendingBranch[] = [];
  const roots: string[] = [];

  for (const [rawRoot, runs] of byRepo) {
    const repoRoot = repoPathFor(rawRoot);
    if (!repoRoot) continue;
    roots.push(repoRoot);

    // One call for the whole repository. Only a branch some checkout still
    // holds can have uncommitted work of its own to report — or a run's own
    // slot that is detached, which a rebase or bisect leaves it as.
    const { held: heldBy, detached } = await worktreeListing(repoRoot);

    // Name and tip together: the tip is what identifies a squash-landed branch,
    // and asking for it here costs nothing over asking for the name alone.
    const tips = new Map<string, string>();
    for (const line of (
      await git(repoRoot, [
        "for-each-ref",
        "--format=%(refname:short) %(objectname)",
        "refs/heads/uf/",
      ])
    ).stdout.split("\n")) {
      const sp = line.lastIndexOf(" ");
      if (sp > 0) tips.set(line.slice(0, sp), line.slice(sp + 1));
    }

    // One membership query per distinct target, not per branch.
    const mergedByTarget = new Map<string, Set<string>>();
    for (const run of runs) {
      const target = run.worktree_base_branch;
      if (!target || mergedByTarget.has(target)) continue;
      const res = await git(repoRoot, [
        "for-each-ref",
        "--merged",
        target,
        "--format=%(refname:short)",
        "refs/heads/uf/",
      ]);
      mergedByTarget.set(
        target,
        new Set(res.ok ? res.stdout.split("\n").filter(Boolean) : []),
      );
    }

    for (const run of runs) {
      const branch = run.worktree_branch!;
      const target = run.worktree_base_branch;
      const exists = tips.has(branch);
      const merged = exists && !!target && (mergedByTarget.get(target)?.has(branch) ?? false);

      const holder = (exists ? heldBy.get(branch) : undefined) ?? null;
      // Compared as `purgeClaimedBranch` compares it: git's own record of the
      // checkout against the path this run was given, both from `worktree add`.
      const stopped =
        exists && !holder && run.worktree_path && detached.has(run.worktree_path)
          ? run.worktree_path
          : null;
      // Asked before any git is run there, for `heldCheckoutRefusal`'s reason:
      // through a link this row's uncommitted count, merge and operation were
      // the far end's. A link reads as no checkout to ask, which is what a row
      // whose probe was never run already says.
      const checkout = holder ?? stopped;
      const slot = checkout && registeredCheckoutStands(checkout, repoRoot) ? checkout : null;

      pending.push({
        repoRoot,
        aheadRange: exists
          ? aheadRangeFor({ target, base: run.worktree_base, branch })
          : null,
        slot,
        held: holder !== null,
        landed: exists ? { tip: tips.get(branch), chain: chainRuns(run) } : null,
        summary: {
          runId: run.id,
          runStatus: run.status,
          branch,
          target,
          repoRoot,
          repoLabel: describeFolder(repoRoot).relPath || repoRoot,
          createdAt: run.created_at,
          merged,
          exists,
          active: active.has(run.id),
          landedAt: run.landed_at,
          prompt: run.prompt,
          // The gate Land applies, read the way Land reads it: off this run's
          // own latest review and the tip read above. One query per row and no
          // git, so it costs nothing `MAX_INVENTORY` does not already bound.
          certification: certificationReading(certificationOf(run, tips.get(branch) ?? "")),
        },
      });
    }
  }

  // Both per-branch reads are resolved here rather than one per turn of the
  // loop above, because serially they *were* the request: a `git status`
  // against a 15,082-entry checkout measures 140 ms, and eight of them made up
  // 1.12 s of a 1.13 s `GET /api/branches` — each probe holding up the next
  // branch's turn for no reason, since neither read decides anything the other
  // one or the loop needs. `MAX_PENDING_PROBES` still bounds how many probes
  // run at all; `selectProbeTargets` is where it is applied, and its own note
  // says why that has to happen before the first one is dispatched.
  const probeTargets = query.light ? [] : selectProbeTargets(pending, MAX_PENDING_PROBES);
  const [aheads, landed, probed] = await Promise.all([
    // One call per row whatever it answers — `MAX_INVENTORY` bounds these — so
    // a target renamed away is a null here. The Land card, with one branch to
    // pay for, counts that case against the base instead.
    // Past the newest squash still in the target where there is one, for
    // `squashBase`'s reason; that and `isLandedTip` below ask git nothing about
    // a row whose chain recorded no squash.
    mapWithLimit(pending, BRANCH_GIT_CONCURRENCY, async (p) => {
      const target = p.summary.target;
      const squashedAt = p.landed
        ? await squashBase(p.repoRoot, target, p.landed.chain, p.landed.tip, {})
        : null;
      return squashedAt && target
        ? countPastSquash(p.repoRoot, squashedAt, target, p.summary.branch, {})
        : countAhead(p.repoRoot, p.aheadRange);
    }),
    mapWithLimit(pending, BRANCH_GIT_CONCURRENCY, async (p) =>
      p.landed
        ? isLandedTip(p.repoRoot, p.summary.target, p.landed.chain, p.landed.tip, {})
        : false,
    ),
    mapWithLimit(probeTargets, BRANCH_GIT_CONCURRENCY, async (i) => {
      // Non-null: `selectProbeTargets` picks only rows with a slot to ask.
      const slot = pending[i].slot!;
      const { held, summary } = pending[i];
      // A detached slot is this row's only if it is part-way through a rebase or
      // bisect of the branch. A plain detached HEAD, or a git directory that
      // could not be read, holds nothing and answers nothing, as before; the
      // cap was spent on it, which is what keeps this bounded.
      let operation: BranchInOperation["operation"] | null = null;
      if (!held) {
        const mid = await slotMidOperation(slot, summary.branch);
        if (!mid.ok || !mid.operation) return null;
        operation = mid.operation;
      }
      const [status, mergeHead] = await Promise.all([
        git(slot, ["status", "--porcelain", "-z"], { trim: false }),
        mergeHeadIn(slot),
      ]);
      const files = status.ok ? parseStatusZ(status.stdout) : null;
      return {
        uncommitted: files ? files.length : null,
        // Either sign alone, as `commitRefusal` reads them: a merge whose paths
        // were all staged has `MERGE_HEAD` and no unmerged path. Not under a
        // rebase, whose stop leaves unmerged paths that are not a merge.
        merging:
          operation === null &&
          (mergeHead === true || (files ?? []).some((f) => isUnmerged(f.code))),
        operation,
      };
    }),
  ]);

  const probedByRow = new Map<
    number,
    { uncommitted: number | null; merging: boolean; operation: BranchInOperation["operation"] | null }
  >();
  probeTargets.forEach((row, i) => {
    const answer = probed[i];
    if (answer) probedByRow.set(row, answer);
  });

  const branches: BranchSummary[] = pending.map((p, i) => ({
    ...p.summary,
    ahead: aheads[i],
    landedUnchanged: landed[i],
    // A row nothing probed stays null, which the page reads as "not asked" —
    // the same answer a failed probe gives, and never a claim of clean.
    uncommitted: probedByRow.get(i)?.uncommitted ?? null,
    // A detached slot counts once the probe found it mid-operation on the
    // branch, which is what git itself refuses to delete the branch under.
    heldByCheckout: p.held || probedByRow.get(i)?.operation != null,
    merging: probedByRow.get(i)?.merging ?? false,
    operation: probedByRow.get(i)?.operation ?? null,
  }));

  // Back into the order the selection listed them in, rather than re-sorted by
  // the kept run's own `created_at`. The two differ for a chain — the row kept
  // is the chain's *owner*, which can be an older link than the one that fixed
  // the group's place in the list — and the page order has to be the order the
  // slice was taken in, or which branches land on which page depends on which
  // link happens to own each of them.
  const order = new Map(selection.examined.map((r, i) => [r.id, i]));
  branches.sort((a, b) => (order.get(a.runId) ?? 0) - (order.get(b.runId) ?? 0));

  return {
    branches,
    notShown: selection.notShown,
    total: selection.total,
    offset: selection.offset,
    limit: selection.limit,
    repo: query.repo ?? null,
    repos: selection.repos
      .map(({ repoRoot, branches: n }) => {
        const resolved = repoPathFor(repoRoot) ?? repoRoot;
        return {
          repoRoot,
          repoLabel: describeFolder(resolved).relPath || resolved,
          branches: n,
        };
      })
      .sort((a, b) => a.repoLabel.localeCompare(b.repoLabel)),
    checkouts: query.light ? [] : await checkoutStores(roots),
  };
}
