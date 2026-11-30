/**
 * Bringing an isolated run's branch home.
 *
 * CLAUDE.md said "an isolated run works on a branch, and the tool never
 * merges", and this is the deliberate replacement for that rule rather than a
 * repeal of it. What the rule protected still holds, and every one of those
 * protections is enforced here rather than described in a caveat:
 *
 *   - **A merge into a dirty tree can lose work.** The operator's checkout must
 *     be clean, and "could not tell" counts as dirty — the same rule
 *     `emitHandoff` uses to decide whether to print a merge command at all.
 *     An ignored file is work too, and no status lists one, so the merge
 *     itself refuses to overwrite it (`--no-overwrite-ignore`, `untrackedAt`).
 *   - **The tool must not write into the operator's checkout by surprise.**
 *     Nothing here touches it until the operator presses land. Finding out
 *     *whether* a merge would work touches nothing at all: `merge-tree` does a
 *     three-way merge in memory and writes only unreferenced objects.
 *   - **A conflict is never resolved in the operator's checkout.** A merge that
 *     fails there is aborted immediately and the conflicting files reported.
 *     Claude can be asked to resolve one, but it does so in an *isolated*
 *     checkout, merging the target into the run's branch — the opposite
 *     direction — so a resolution that goes badly costs a branch nobody has
 *     landed yet. See `resolveConflicts`.
 *   - **An active run's branch is not landable.** A `running` or `paused` run is
 *     still committing to it, and the base it merges cleanly against now is not
 *     the base it will have in ten minutes.
 *
 * Branch names are never accepted from the wire. Every entry point takes a run
 * id and reads the branch off the row, which is the only place it was ever
 * written — by this app, as `uf/<slot>-<id8>`.
 */

import fs from "node:fs";
import { runVerify, verifyCommandFor, type VerifyOutcome } from "./landGate";
import { runTrailers, trailerFlags, trailerParagraph, type Trailer } from "./runTrailers";
import { openPullRequest, planDelivery, type DeliveryRequest } from "./delivery";
import path from "node:path";
import {
  addWorktree,
  BLANKED_MERGE_DRIVER_NOTE,
  git,
  type GitResult,
  headBranchOf,
  isSlotDirectory,
  isStoreDirectory,
} from "./git";
import { withRepoAdmin } from "./repoLock";
import { checkoutWriter, claimCheckout, releaseCheckout } from "./checkoutClaim";
import { db } from "./db";
import { passMemberOf, passNumberOf } from "./passIds";
import { commitDiff, type DiffFile } from "./diff";
import { githubTokenFor, WORKSPACE_MOUNTS } from "./config";
import { getSettings, newWorkPaused } from "./settings";
import {
  certificationReading,
  certificationRefusal,
  NOT_REQUIRED,
  type CertificationState,
} from "./localCertification";
import { localRunsOnBranch } from "./localProvider";
import { OPERATION_ENDED_BY } from "./landView";
import { isQueueableBranch, type CertificationReadingDTO } from "./apiTypes";
import {
  assistRefusal,
  assistRunning,
  latestAssist,
  reviewPaths,
  startAssist,
  type ReviewRow,
} from "./review";
import {
  MAX_WORKTREE_SLOTS,
  TERMINAL_STATUSES,
  activeRuns,
  auxWorktreePath,
  borrowSlot,
  conflictKey,
  copyGlobsFor,
  describeFolder,
  emitRunEvent,
  forgetSlotVerdict,
  getRun,
  githubEnv,
  holdSlot,
  isShuttingDown,
  isSlotBorrowed,
  matchesCopyGlobs,
  overlaps,
  ranWorkCycle,
  refundedCyclesOf,
  refundedCyclesSql,
  repoSlug,
  resolveWorkspaceFolder,
  runsOnBranch,
  slotHolder,
  trackLand,
  workDirOf,
  worktreeStore,
  type RunRow,
} from "./orchestrator";
import { NO_CLOCK, type CheckoutState, type PendingChange, type ChainMember, type LandState, repoPathFor, checkoutMovedRefusal, checkoutMoved, askingBeforeEachChild, checkoutMovedSentence, blankedDriverLine, parseMergeTree, aheadRangeFor, countAhead, checkoutStateOf, landState, certificationOf, type SeededRead, seedGlobsOf, verifyCommandOf, seededOnBranch, seededRefusal, branchChain, isLandedTip, isAncestor, squashBase, countPastSquash, chainRuns, writeMergeTree, overBase, short, branchOwner, chainBlocker, type LandAsker, loopStillRepeating, loopRefusal, EXIT_WORDS, type VerifyAsker, verifyRefusalEnd, unsettledBranchRefusal, alreadyOnTargetRefusal, landRefusal, checkoutRefusal, type LandOutcome, untrackedInTheWay, untrackedAt, taskSubject, gitFailureLine, DIRT_NAMED, resolutionHolds, resolutionRowRunning, repositoryMoved, repositoryMovedSentence, parseStatusZ, isUnmerged, mergeHeadIn, slotState, verifyTreeVerdict, verifyTreeIn, type TakenOverSlot, takenOverBy, HELD_WHY, checkHoldsSlot, unswitchedReason, switchBlocker, inTheWayLine, worktreeListing, worktreeHolding, type BranchInOperation, BRANCH_IN_OPERATION, operationOn, slotMidOperation, readIfPresent, DELIVER_REMOTE } from "./landState";

export type LandStrategy = "merge" | "squash";

/**
 * Folders with a land in flight.
 *
 * A merge is a multi-step, non-atomic write into a directory, and two of them
 * interleaved is the same failure the run loop's folder claim exists to
 * prevent. `globalThis` for the reason every other long-lived map here uses it:
 * module state resets on a dev hot reload.
 */
const landing = ((globalThis as unknown as { __ufLanding?: Set<string> })
  .__ufLanding ??= new Set<string>());

/** What a land or a delivery is told when `landing` already holds its folder. */
const LANDING_HELD = "Another branch is being landed into this folder.";

/** `branchOwner` from a fresh read of this run's chain, for `enqueue`. */
export function branchOwnerOf(run: RunRow): string | null {
  return branchOwner(branchChain(run));
}

/** Why a land will not merge into a folder a run is working in. */
function folderBusyRefusal(runId: string): string {
  return `Run ${runId.slice(0, 8)} is working in this folder. Landing while it writes would merge into a moving tree.`;
}

/**
 * The active run working in `folder`, or in anything above or below it.
 *
 * `conflictKey`/`overlaps` is the same comparison the folder claim uses, so
 * "the same folder" means the same thing here as it does there.
 *
 * Except for a run working in a checkout of its own. `folder` is always the
 * operator's checkout, and a slot overlaps that only when the checkout is a
 * repository at the mount root, whose store is inside it. The slot is a
 * separate working tree that nothing done here writes (the repository ignores
 * it, which is what let it be isolated), so a run there is not working in this
 * folder. Counted, it held every land, delivery and push of that repository for
 * as long as any isolated run anywhere in the mount was active.
 */
function runWorkingIn(folder: string): RunRow | undefined {
  const key = conflictKey(folder);
  return activeRuns().find(
    (r) => !worksInOwnCheckout(r) && overlaps(key, conflictKey(workDirOf(r))),
  );
}

function worksInOwnCheckout(run: RunRow): boolean {
  return run.worktree_path !== null && workDirOf(run) === run.worktree_path;
}

/**
 * Whether `folder` is held by something other than the branch in hand: a land
 * or a delivery already in it, or a run working in it.
 *
 * What the merge queue waits on after `landRun` answers `heldCheckout`. Both
 * clear by themselves and neither is about the branch, so a worker that
 * recorded them as the branch's failure failed every row in the repository
 * against the one hold. Synchronous and free of git, because it is asked
 * once a second for as long as the hold lasts.
 */
export function checkoutHeld(folder: string): boolean {
  return landing.has(folder) || runWorkingIn(folder) !== undefined;
}

/**
 * `checkoutHeld`'s two holders, kept apart so a refusal can name the one it
 * met. For `projects.ts`, whose push of the operator's branch refuses on
 * either.
 *
 * `landing` is compared by overlap rather than by `has`, because the push's
 * folder is a repository root and a land's is the run's own `folder`, which
 * may be a directory inside one — the same checkout either way.
 */
export function checkoutHolder(folder: string): { landing: boolean; runId: string | null } {
  const key = conflictKey(folder);
  return {
    landing: [...landing].some((held) => overlaps(key, conflictKey(held))),
    runId: runWorkingIn(folder)?.id ?? null,
  };
}

/**
 * Take `landing` for `folder`, or null when something already holds it.
 *
 * The same claim `landRun` and `deliverRun` take, and for a push of the
 * operator's own branch rather than beside one: the merge queue already waits
 * on it (`checkoutHeld`), and a second lock would be a second thing for every
 * door to remember to ask.
 */
export function claimLanding(folder: string): (() => void) | null {
  if (checkoutHolder(folder).landing) return null;
  landing.add(folder);
  return () => {
    landing.delete(folder);
  };
}

/**
 * Why the merge must not happen after all, from a read taken immediately
 * before it, or null when it may.
 *
 * `landRefusal` answers from a read taken before the operator's verify
 * command, which may run for `VERIFY_TIMEOUT_MS` — fifteen minutes in which a
 * person waiting on a spinner goes back to the checkout the merge writes into.
 * A proof that old let a squash meet an edit made in the meantime, and let a
 * `git switch` made in the meantime receive the run's work under a
 * `landed_into` that names the branch it did not go to. So everything
 * `landRefusal` requires of the checkout, and the overlap check `landRun`
 * takes beside it, is required again here from a fresh read — with nothing
 * awaited between that read and the merge.
 */
export function landRecheck(s: {
  target: string;
  checkout: CheckoutState;
  /** An active run working in, above or below the folder, read in the merge's turn. */
  busyRunId: string | null;
}): string | null {
  if (s.busyRunId) return folderBusyRefusal(s.busyRunId);
  return checkoutRefusal(s.checkout, s.target);
}

/**
 * What `landRun` says once the process is going down, before anything moves.
 *
 * True at both places it is returned from: before either, nothing has
 * written to the operator's checkout. `landState` and the `rev-parse` only
 * read it, and the operator's check runs in the run's own checkout.
 */
const LAND_SHUTDOWN_REFUSAL =
  "The server is shutting down, so nothing was merged and your checkout is untouched. " +
  "Try again once it has restarted.";

/**
 * Merge the run's branch into its target, in the operator's own checkout.
 *
 * The one write this app makes outside `.uf-worktrees`. Every check is taken
 * again here from a fresh read rather than trusted from whatever the page was
 * showing — the page may have been open for an hour, and the checkout is
 * somewhere a person also works.
 */
export async function landRun(
  runId: string,
  strategy: LandStrategy = getSettings().landStrategy,
  /** Who is asking. See `LandAsker`; `null` is the operator's own button. */
  asker: LandAsker | null = null,
): Promise<LandOutcome> {
  const run = getRun(runId);
  if (!run) return { ok: false, reason: "No such run." };

  const state = await landState(runId, asker);
  if (!state) return { ok: false, reason: "This run has no branch to land." };
  if (state.blocked) return { ok: false, reason: state.blocked };

  const folder = state.checkout!.path;
  const target = state.target!;
  const branch = state.branch;

  // A run working in this folder — or in anything above or below it — makes the
  // tree move under the merge.
  const busy = runWorkingIn(folder);
  if (busy) return { ok: false, reason: folderBusyRefusal(busy.id), heldCheckout: folder };

  // Read after `landState`, the last `await` before the registration, so a
  // land this lets through is one the shutdown will find and wait for. Refused
  // here rather than only at the merge so the operator's check is not started
  // in a process that is exiting: nothing tracks that child.
  if (isShuttingDown()) return { ok: false, reason: LAND_SHUTDOWN_REFUSAL };

  if (landing.has(folder)) return { ok: false, reason: LANDING_HELD, heldCheckout: folder };
  landing.add(folder);
  const untrack = trackLand();

  try {
    // THE OPERATOR'S OWN CHECK, BEFORE ANYTHING MOVES.
    //
    // Everything above this line is about the checkout — clean, on target,
    // nobody working in it. None of it is about the work. `landVerifyCommand`
    // is the one place an operator can say "not unless this passes", and it
    // has to run before the merge rather than after: a failing check on an
    // already-merged branch is a report, and what was asked for is a refusal.
    //
    // Off by default, and an unset command is not a check that passed. On the
    // branch, not the target, because the question is whether THIS work is
    // good — so it runs in the run's own checkout, which `verifyRunBranch`
    // resolves and refuses rather than substituting the operator's tree for.
    // Resolving it at all is gated on the command being set, so an install that
    // never configures one does not pay a `git status` per land.
    //
    // A run's checkout that a later run reused is switched back to this branch
    // for the command and restored before this returns, so the merge below
    // never sees the switch: it reads the operator's checkout, not the slot,
    // and everything that decides it is asked again from a fresh read.
    const verifyCommand = verifyCommandOf(run);
    let verified: string | undefined;
    if (verifyCommand.trim()) {
      const verify = await verifyRunBranch(run, verifyCommand, "land");
      if (!verify.passed) return { ok: false, reason: verify.reason };
      verified = verify.commit;
    }

    // Before the first git in the folder after the command, which may have run
    // for `VERIFY_TIMEOUT_MS`: a link planted in it is otherwise read through
    // by everything below. `mergeIntoCheckout` asks again beside the write.
    const moved = checkoutMovedRefusal(run, folder, "land");
    if (moved) return { ok: false, reason: moved };

    // The commit every check below is asked of, and the one the merge takes.
    // Read before the merge: after a squash there is nothing in the target's
    // history that points back at these commits, and this is what makes them
    // identifiable afterwards.
    //
    // The merge is handed this SHA and never the branch's name. Several git
    // children are awaited between this read and the merge's spawn, and the
    // card's Commit button, a second tab or a continuation can move the branch
    // in that time: a merge by name then took a commit that no check had seen,
    // a forced `.env` among them, while `landed_tip` recorded this one.
    const leaving = await commitToLeave(folder, branch, verified, "merged");
    if (!leaving.ok) return { ok: false, reason: leaving.reason };
    const tip = leaving.sha;

    // Asked again of the tip the merge takes, because `landState`'s answer was
    // read before the check, and the card's Commit button can put a seeded
    // file on the branch while it runs.
    const seeded = seededRefusal(
      await seededOnBranch(folder, tip, target, run.worktree_base, seedGlobsOf(run), "land", () =>
        !checkoutMoved(run, folder),
      ),
      { branch, target, exit: "land" },
    );
    if (seeded) return { ok: false, reason: seeded };

    // Another git process in the checkout — an editor's or a shell prompt's
    // `git status` on the host, reacting to the files the last land wrote —
    // refuses a merge for as long as it holds the index lock, which is
    // milliseconds. Each attempt re-proves everything from a fresh read, so
    // the one rule about retrying here, that nothing awaits between the last
    // read of the checkout and the merge's spawn, holds for every attempt.
    const job = { run, runId, folder, target, branch, tip, strategy, asker };
    let attempt = await mergeIntoCheckout(job);
    let tries = 1;
    while (!attempt.ok && attempt.passing && tries < PASSING_ATTEMPTS) {
      await afterPassingRefusal(tries);
      attempt = await mergeIntoCheckout(job);
      tries++;
    }
    if (!attempt.ok) {
      const { passing: _passing, ...refused } = attempt;
      return tries > 1 ? { ...refused, reason: `${refused.reason} (Tried ${tries} times.)` } : refused;
    }
    const squashCommit = attempt.squashCommit;

    const now = Date.now();
    db().transaction(() => {
      db()
        .prepare(
          "UPDATE runs SET landed_at=?, landed_into=?, landed_strategy=?, landed_tip=?, landed_commit=? WHERE id=?",
        )
        .run(now, target, strategy, tip, squashCommit, runId);
      // The row keeps only this land, and a reopened run lands again: see
      // `squashesOnChain` for what forgetting an earlier squash put back.
      if (squashCommit) {
        db()
          .prepare(
            "INSERT OR IGNORE INTO run_squashes (run_id, landed_tip, landed_commit, landed_at) VALUES (?, ?, ?, ?)",
          )
          .run(runId, tip, squashCommit, now);
      }
    })();

    emitRunEvent({
      runId,
      ts: now,
      kind: "land",
      payload: { branch, target, strategy, folder },
    });

    return {
      ok: true,
      message:
        strategy === "squash"
          ? `Squashed ${branch} into ${target} as one commit.`
          : `Merged ${branch} into ${target}.`,
    };
  } finally {
    landing.delete(folder);
    untrack();
  }
}

/** One attempt at the write into the operator's checkout, and what it left. */
type MergeAttempt =
  | { ok: true; squashCommit: string | null }
  | {
      ok: false;
      reason: string;
      conflicts?: string[];
      heldCheckout?: string;
      /** `passingRefusal`'s kind, over a checkout proved as it was. */
      passing: boolean;
    };

/**
 * From the last read of the checkout through the merge and, for a squash, its
 * commit: everything `landRun` re-proves immediately before it writes, so that
 * a second attempt asks all of it again rather than trusting the first's.
 */
async function mergeIntoCheckout(job: {
  run: RunRow;
  runId: string;
  folder: string;
  target: string;
  branch: string;
  tip: string;
  strategy: LandStrategy;
  asker: LandAsker | null;
}): Promise<MergeAttempt> {
  const { run, runId, folder, target, branch, tip, strategy, asker } = job;
  // Which run the commit this land makes belongs to (`runTrailers.ts`). The
  // merge commit holds no work a model wrote, so it carries no `Model`; a
  // squash is the run's whole diff as one commit and does. A fast-forward
  // makes no commit, and the commits it brings carry their own.
  const mergeTrailers = runTrailers(run, { withModel: false });
  // Worked out before the recheck below, because nothing may await between
  // that read and the first write into the checkout — and worked out in the
  // object store alone, so a conflict here refuses with the checkout never
  // touched. Null for every branch no squash on its chain still holds back.
  const pastSquash = await mergePastSquash(folder, target, branch, tip, chainRuns(run), () =>
    !checkoutMoved(run, folder),
  );
  if (pastSquash && !pastSquash.ok) {
    return { ok: false, reason: pastSquash.reason, conflicts: pastSquash.conflicts, passing: false };
  }

  // Re-proved here rather than trusted from `landState`, which was read
  // before the operator's check and may be fifteen minutes old — see
  // `landRecheck`. The status read is the last `await` before the merge, so
  // the overlap check below and the merge's spawn share one turn.
  const checkout = await checkoutStateOf(folder);
  // First, because a status read through a link describes the link's target.
  const moved = checkoutMovedRefusal(run, folder, "land");
  if (moved) return { ok: false, reason: moved, passing: false };
  const busyRunId = runWorkingIn(folder)?.id ?? null;
  const refusal = landRecheck({ target, checkout, busyRunId });
  // `landRecheck` names a working run ahead of the checkout, so with one
  // present the refusal is that run's hold rather than the checkout's state.
  if (refusal) {
    return {
      ok: false,
      reason: refusal,
      ...(busyRunId ? { heldCheckout: folder } : {}),
      passing: false,
    };
  }

  // The run half of `landState`'s verdict, asked again for `deliverRun`'s
  // reason: the check may have run for `VERIFY_TIMEOUT_MS`, long enough for
  // the run to be reopened or a continuation to be started on this branch.
  // One that has not committed yet leaves the tip where the check saw it, so
  // `verifyInSlot` passes it, and this run is no longer the one that lands
  // the branch. Synchronous from the reads to the merge's spawn.
  const current = getRun(runId);
  if (!current) return { ok: false, reason: "No such run.", passing: false };
  const chain = branchChain(current);
  const unsettled = unsettledBranchRefusal(
    {
      runId,
      runStatus: current.status,
      chain,
      loopBlock: loopStillRepeating(chain, asker),
    },
    "land",
  );
  if (unsettled) return { ok: false, reason: unsettled, passing: false };

  // Again where nothing awaits before the spawn, `spawnAssist`'s reason: the
  // operator's check and the `rev-parse` both await after the read above,
  // and a merge begun during the grace is one the exit can cut off part-way.
  // One begun before it is waited on.
  if (isShuttingDown()) return { ok: false, reason: LAND_SHUTDOWN_REFUSAL, passing: false };

  // `read-tree -u` overwrites an ignored file and has no flag that stops it,
  // so the land past a squash asks the disk itself — synchronously, so that
  // nothing awaits between the answer and the write.
  const inTheWay = pastSquash ? untrackedAt(folder, pastSquash.added) : [];
  if (inTheWay.length > 0) {
    return { ok: false, reason: overwriteRefusal(branch, inTheWay), passing: false };
  }

  // Every write after the first follows an awaited one, so each asks this
  // again: the commit, `applyMergedTree`'s later steps, and `unwind`'s undo.
  const hasMoved = () => checkoutMoved(run, folder);
  // `git()` asks it again before each child it spawns for a write, the probe's
  // included: the status read above is not the last await a link can be planted
  // in, because each probe step is one too, and the steps after the plant ran
  // in the link's target (board task `ad20f0a0`).
  const stands = () => !hasMoved();
  // The merge answers for itself: one the ask refused never ran, which the
  // sentence for a merge that did and left something behind would not say.
  const merging = askingBeforeEachChild(() => checkoutMovedRefusal(run, folder, "land"));
  // No clock on the merge itself, which is the whole of `NO_CLOCK`'s reason:
  // a merge killed part-way through reads here exactly like git refusing one,
  // so a repository large enough to take a while was told its work could not
  // be merged and had it rolled back.
  //
  // `--no-overwrite-ignore` because git's default replaces a file the checkout
  // ignores wherever the branch tracks that path — a config file an agent
  // committed with `git add -f`, one the seeding list does not name, since
  // one it names was refused above — and `git status` never lists one, so the
  // checkout read clean and the operator's own file was gone, never having
  // been in git, under a card that said it landed.
  const merge = pastSquash
    ? await applyMergedTree(folder, strategy, branch, target, pastSquash, hasMoved)
    : strategy === "squash"
      ? await git(folder, ["merge", "--squash", "--no-overwrite-ignore", tip], { ...NO_CLOCK, stands: merging.stands })
      : await git(
          folder,
          [
            "merge",
            "--no-edit",
            "--no-overwrite-ignore",
            "-m",
            mergeSubject(branch, target),
            "-m",
            trailerParagraph(mergeTrailers),
            tip,
          ],
          { ...NO_CLOCK, stands: merging.stands },
        );

  const movedAfterMerge = (): MergeAttempt => ({
    ok: false,
    reason: checkoutMovedSentence(folder, "merged"),
    passing: false,
  });
  if (!merge.ok) {
    const notMerged = merging.refusal();
    if (notMerged) return { ok: false, reason: notMerged, passing: false };
    // Before the conflict read too, so that a refusal runs no git at all.
    if (hasMoved()) return movedAfterMerge();
    const unmerged = await conflictedFiles(folder);
    const unwound = await unwind(folder, strategy, unmerged.length > 0, hasMoved);
    if (unwound === "moved") return movedAfterMerge();
    return { ok: false, ...refusedMerge(branch, merge.stderr, unmerged, unwound) };
  }

  let squashCommit: string | null = null;
  if (strategy === "squash" || pastSquash) {
    if (hasMoved()) return movedAfterMerge();
    // `--squash` stages the change and stops, and so does a merge applied
    // past a squash. Without this the operator is left holding a staged merge
    // that the app claims to have landed.
    const commit = await git(
      folder,
      strategy === "squash"
        ? [
            "commit",
            "-m",
            taskSubject(run),
            "-m",
            `Squashed from ${branch} (UsageFoundry run ${run.id}).`,
            ...trailerFlags(runTrailers(run, { withModel: true })),
          ]
        : ["commit", "--no-edit", ...trailerFlags(mergeTrailers)],
      { ...NO_CLOCK, stands },
    );
    // A commit the ask refused falls into `unwind` like any other failure, and
    // `unwind` asks again before it writes and answers "moved".
    if (!commit.ok) {
      const unwound = await unwind(folder, strategy, true, hasMoved);
      if (unwound === "moved") return movedAfterMerge();
      const why = commit.stderr.split("\n")[0] || "unknown error";
      const what = strategy === "squash" ? "squash" : "merge";
      if (unwound !== "restored") {
        return {
          ok: false,
          reason: `The ${what} could not be committed and could not be rolled back, so it is still staged in your checkout — look at git status there before anything else: ${why}`,
          passing: false,
        };
      }
      // The same cause as a merge refused at the lock, so the same sentence:
      // which git step met the other process is not the operator's business,
      // and only `lockRefusal` says a lock left by a crashed git is theirs to
      // remove. Asked once the tree is proved restored, `mergeRefusal`'s rule.
      const lock = heldLock(commit.stderr);
      return {
        ok: false,
        reason: lock
          ? lockRefusal(lock)
          : `The ${what} could not be committed and was rolled back: ${why}`,
        passing: passingRefusal(commit.stderr),
      };
    }
  }
  if (strategy === "squash") {
    // What `isLandedTip` asks the target for. Unreadable leaves it null, which
    // reads as not landed: a branch kept that could have gone, never the
    // other way round.
    const head = await git(folder, ["rev-parse", "HEAD"], NO_CLOCK);
    squashCommit = head.ok ? head.stdout : null;
  }
  return { ok: true, squashCommit };
}

/**
 * The commit an exit acts on: the one the verify command ran against when there
 * was a command, since `verifyHeldSlot` proved the branch still named it, and
 * the branch as it stands now when there was none.
 *
 * A read made after the command is a second look at a ref that can move, and
 * the proof is from the instant before it: the milliseconds between them, and
 * the switch back `verifyOnSwitchedSlot` makes in between, are a window in which
 * a commit the command never ran on becomes the one that leaves. Taking the
 * proof's own SHA closes it, and a commit that arrives later stays on the branch
 * for the next press. Both exits ask it; `then` words the refusal for each.
 */
async function commitToLeave(
  folder: string,
  branch: string,
  verified: string | undefined,
  then: "merged" | "pushed",
): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
  if (verified) return { ok: true, sha: verified };
  const read = await git(folder, ["rev-parse", "--verify", `refs/heads/${branch}`], NO_CLOCK);
  if (!read.ok || !read.stdout) {
    return {
      ok: false,
      reason: `Could not read where ${branch} points, so nothing was ${then}: ${gitFailureLine(read.stderr) || "unknown error"}`,
    };
  }
  return { ok: true, sha: read.stdout };
}

/**
 * The subject `git merge <branch>` writes, for a merge handed the branch's SHA:
 * given a bare commit git says "Merge commit '<sha>'", and the target's history
 * would stop naming the branch. Git leaves out "into <target>" for main and
 * master alone.
 */
function mergeSubject(branch: string, target: string): string {
  const into = target === "main" || target === "master" ? "" : ` into ${target}`;
  return `Merge branch '${branch}'${into}`;
}

/**
 * A merge `mergePastSquash` worked out: the target it read, the commit it
 * measured the branch at, the tree it came to, and the paths that tree has
 * which the target does not.
 */
interface MergedTree {
  ok: true;
  ours: string;
  /** What the tree was worked out from, and so what the merge must record. */
  theirs: string;
  tree: string;
  added: string[];
}

/**
 * What landing `branch` comes to when it has to be measured from where its
 * chain was last squashed into `target` (`squashBase`), or null when git's own
 * merge measures it correctly — which includes a branch that already has the
 * target in it, a fast-forward or a merge git bases past the squash by itself.
 *
 * `stands` is `checkoutMoved`'s answer, handed to `overBase` and
 * `writeMergeTree`: they write objects in `folder`, after the reads here and
 * all of `landRun`'s since its last proof, and ahead of `mergeIntoCheckout`'s.
 */
async function mergePastSquash(
  folder: string,
  target: string,
  branch: string,
  tip: string,
  chain: readonly RunRow[],
  stands: () => boolean,
): Promise<MergedTree | { ok: false; reason: string; conflicts?: string[] } | null> {
  const squashedAt = await squashBase(folder, target, chain, tip);
  if (!squashedAt) return null;
  if (await isAncestor(folder, `refs/heads/${target}`, tip, NO_CLOCK)) return null;

  const ours = await git(folder, ["rev-parse", "--verify", `refs/heads/${target}`], NO_CLOCK);
  if (!ours.ok) {
    return {
      ok: false,
      reason: `Could not read where ${target} stands, so nothing was merged: ${gitFailureLine(ours.stderr) || "unknown error"}`,
    };
  }
  const pair = await overBase(folder, squashedAt, ours.stdout, tip, stands);
  const merged =
    pair && pair !== "moved" ? await writeMergeTree(folder, pair.ours, pair.theirs, stands) : pair;
  if (merged === "moved") return { ok: false, reason: checkoutMovedSentence(folder, "land") };
  if (merged?.preview.outcome === "conflict") {
    const conflicts = merged.preview.files.map((f) => f.path);
    return {
      ok: false,
      reason: `Merging into ${target} conflicts, so nothing was merged — your checkout is untouched. Conflicting: ${conflicts.join(", ")}`,
      conflicts,
    };
  }
  if (merged?.preview.outcome !== "clean" || !merged.tree) {
    return {
      ok: false,
      reason:
        merged?.preview.outcome === "unknown"
          ? merged.preview.reason
          : `git could not merge ${branch} from where it was last squashed into ${target}, so nothing was merged.`,
    };
  }
  // Plumbing, so no diff driver and no rename detection: a renamed file's new
  // path is a path the checkout may already hold a file at.
  const added = await git(
    folder,
    ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=A", ours.stdout, merged.tree],
    { ...NO_CLOCK, trim: false },
  );
  if (!added.ok) {
    return {
      ok: false,
      reason: `Could not read which files landing ${branch} adds to ${target}, so nothing was merged: ${gitFailureLine(added.stderr) || "unknown error"}`,
    };
  }
  return {
    ok: true,
    ours: ours.stdout,
    theirs: tip,
    tree: merged.tree,
    added: added.stdout.split("\0").filter((p) => p !== ""),
  };
}

/**
 * Put `merged`'s tree into the operator's checkout, staged and uncommitted,
 * the state `merge --squash` leaves — and for a merge, with `MERGE_HEAD` naming
 * the commit the tree was worked out from (`merged.theirs`, never the branch's
 * name, which can have moved since), so the commit that follows has it as its
 * second parent and history says merged exactly what the tree holds.
 *
 * `-s ours` records the merge and takes nothing from it, so the content is the
 * tree worked out past the squash and nothing git's own merge-base would add.
 * The two-tree `read-tree` moves the index from the target as it was read to
 * that tree: a commit the operator made to the target since is carried forward,
 * and one that touches a path the merge changes is refused with nothing
 * written, as `git checkout` refuses to overwrite a change. The refresh first
 * because `read-tree -u` trusts the index's stat data, and a stale entry is a
 * refusal of a clean checkout.
 *
 * `ORIG_HEAD` is written by hand, first, because `read-tree` and `commit` never
 * write it and `git merge` does: a squash past a squash left it naming the
 * target before some earlier land, so `reset --hard ORIG_HEAD` — git's own
 * undo, and the only one there is — rewound that land, every commit since and
 * this one. `--no-deref` as `git merge` writes it, so no ref it names moves.
 *
 * Each step after the first follows an awaited one, so `hasMoved` is asked
 * before it, and a refusal returns as a failed step with no more git run; the
 * caller asks again and says so. Each write is also `git()`'s `stands`, which
 * asks it again before every child the write spawns, the probe's included
 * (board task `ad20f0a0`).
 */
async function applyMergedTree(
  folder: string,
  strategy: LandStrategy,
  branch: string,
  target: string,
  merged: MergedTree,
  hasMoved: () => boolean,
): Promise<GitResult> {
  const refused: GitResult = {
    ok: false,
    stdout: "",
    stderr: checkoutMovedSentence(folder, "merged"),
    code: null,
  };
  const stands = () => !hasMoved();
  const origHead = await git(folder, ["update-ref", "--no-deref", "ORIG_HEAD", "HEAD"], { ...NO_CLOCK, stands });
  if (!origHead.ok) return origHead;
  if (strategy !== "squash") {
    if (hasMoved()) return refused;
    const record = await git(
      folder,
      [
        "merge",
        "-s",
        "ours",
        "--no-ff",
        "--no-commit",
        "-m",
        mergeSubject(branch, target),
        merged.theirs,
      ],
      { ...NO_CLOCK, stands },
    );
    if (!record.ok) return record;
  }
  if (hasMoved()) return refused;
  await git(folder, ["update-index", "-q", "--refresh"], { ...NO_CLOCK, stands });
  if (hasMoved()) return refused;
  return git(folder, ["read-tree", "-m", "-u", merged.ours, merged.tree], { ...NO_CLOCK, stands });
}

/**
 * Why a merge git refused did not land, once `unwind` has said what it left.
 *
 * A merge driver this app blanked is the reason whatever `conflicts` holds. On
 * git 2.56.0 it fails `merge` and `merge --squash` with exit 1, the file listed
 * unmerged and, for `merge`, MERGE_HEAD written, where 2.39.5 exits 2 over a
 * clean checkout, so the newer git's refusal read "The merge conflicted" in a
 * file that merges cleanly under its driver and never said this app refused to
 * run it (board task 716f904b, captured through `git()`). git's own line
 * carrying the sentence is the reason on both, and a checkout the unwind could
 * not restore gets the warning it needs from the branches below.
 *
 * Exported for its test, `gitFailureLine`'s precedent.
 */
export function mergeRefusal(
  branch: string,
  stderr: string,
  unmerged: readonly string[],
  unwound: Unwound,
): string {
  const blanked = blankedDriverLine(stderr);
  const why = blanked ?? (stderr.split("\n")[0] || "unknown error");
  const conflicts = blanked ? [] : unmerged;
  if (unwound !== "restored") {
    if (conflicts.length > 0) {
      return `The merge conflicted and could not be rolled back, so your checkout is part-way through it — look at git status there before anything else. Conflicting: ${conflicts.join(", ")}`;
    }
    // Not "look at git status" over a merge still in progress: what is left is
    // a MERGE_HEAD over an untouched tree, which status reports as a merge
    // ready to conclude, and committing it records a merge of work the tree lacks.
    if (unwound === "mid-merge") {
      return `git refused the merge and it could not be rolled back, so your checkout may still be mid-merge — run git merge --abort there before committing anything: ${why}`;
    }
    // And not "merge --abort" over a tree git wrote without a MERGE_HEAD: there
    // is no merge for it to abort, and the branch's changes stay where they are.
    return `git wrote ${branch} into your checkout and then refused the merge, and it could not be taken back out, so your checkout holds that work uncommitted — look at git status there before committing anything: ${why}`;
  }
  if (conflicts.length > 0) {
    return `The merge conflicted and was rolled back — your checkout is untouched. Conflicting: ${conflicts.join(", ")}`;
  }
  const inTheWay = untrackedInTheWay(stderr);
  if (inTheWay.length > 0) return overwriteRefusal(branch, inTheWay);
  const lock = heldLock(stderr);
  if (lock) return lockRefusal(lock);
  return `git refused the merge, and your checkout is as it was: ${why}`;
}

/**
 * What a refused merge answers with, from the files git left unmerged and what
 * `unwind` made of the checkout.
 *
 * `unmerged` is the raw list, and it is read twice with different meanings:
 * `passing` asks whether git left anything at all, which a blanked driver on
 * git 2.54 and later does (the file it failed, listed unmerged), and
 * `conflicts` is what the 400 body of `POST /api/runs/[id]/land` names as
 * conflicting, which a file that merges cleanly under a driver this app would
 * not run is not. `mergeRefusal` already says so in the reason; a `conflicts`
 * that still listed the file contradicted it, on 2.56.0 only (board task
 * `31d91115`). `unwind` is handed the raw list too, in `landRun`, because it
 * must still see the MERGE_HEAD and unmerged paths the blank left.
 *
 * Exported for its test, `mergeRefusal`'s precedent.
 */
export function refusedMerge(
  branch: string,
  stderr: string,
  unmerged: readonly string[],
  unwound: Unwound,
): { reason: string; conflicts: string[]; passing: boolean } {
  return {
    reason: mergeRefusal(branch, stderr, unmerged, unwound),
    conflicts: blankedDriverLine(stderr) ? [] : [...unmerged],
    // Only over a checkout proved as it was: anything else is the
    // operator's to look at before a second merge lands on top of it.
    passing: unmerged.length === 0 && unwound === "restored" && passingRefusal(stderr),
  };
}

/**
 * The lock file git names when it refused because another git process held
 * it — the checkout's `index.lock`, or the target's own ref lock — or null for
 * any other refusal.
 *
 * Only the message that says so. A merge that is not a fast-forward reports
 * the same contention as "Unable to write index.", which a full disk or a
 * read-only `.git` also print, so that one keeps the plain refusal rather than
 * telling the operator to wait out a process that is not there. A held ref
 * lock refuses a fast-forward only after it has written the tree, and a squash
 * at its commit after staging it, so "nothing was merged" is true of either
 * only because `mergeRefusal` and `landRun`'s refused commit ask this once
 * `unwind` has proved the checkout restored.
 */
function heldLock(stderr: string): string | null {
  return /Unable to create '(.+\.lock)': File exists\./.exec(stderr)?.[1] ?? null;
}

/**
 * Whether git refused for a moment rather than for good: another process held
 * a lock in the checkout. "Unable to write index." is a true merge meeting the
 * index lock (2.39.5 writes MERGE_HEAD first, measured), and "stash failed" is
 * the `stash create` every true merge runs before it touches anything. A full
 * disk prints the first too, and is asked `PASSING_ATTEMPTS` times for nothing.
 *
 * The three, plus the lock by name, were 35 of the 72 failed merge-queue rows
 * on the install by 2026-10-26, every one of them since 2026-09-12, and none
 * of them about the branch.
 *
 * Exported for `land.test.ts`.
 */
export function passingRefusal(stderr: string): boolean {
  return (
    heldLock(stderr) !== null ||
    /^error: Unable to write index\.$/m.test(stderr) ||
    /^fatal: stash failed$/m.test(stderr)
  );
}

/**
 * How many times a land, or the abort that takes one back, meets another git
 * process before it says so. Four: the first and three more. What holds the
 * lock is a `git status` that takes milliseconds, but one the last attempt's
 * own writes set off, so the waits double rather than repeat.
 */
const PASSING_ATTEMPTS = 4;
const PASSING_RETRY_MS = 1_000;

/** The wait after the `tries`-th attempt: one, two, then four seconds. */
function afterPassingRefusal(tries: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PASSING_RETRY_MS * 2 ** (tries - 1)));
}

/**
 * Why a land that met another git process in the checkout did not happen.
 *
 * The lock is the operator's to remove and never this app's: a live one belongs
 * to a git that is writing the index or the branch, and taking it from under
 * that process is how either is corrupted. By the time a person reads this,
 * `landRun` has already tried `PASSING_ATTEMPTS` times, each from a fresh read
 * of the checkout.
 */
function lockRefusal(lock: string): string {
  return (
    `Another git process was using your checkout during the merge, so nothing was merged ` +
    `and your checkout is as it was. Land again and it should go through. If this keeps happening ` +
    `with no git running, ${lock} was left behind by one that crashed: remove it yourself, then land again.`
  );
}

/**
 * Why a land over files the operator's checkout holds but git does not track is
 * refused. Such a file was never in git, so nothing could have restored it.
 */
function overwriteRefusal(branch: string, paths: readonly string[]): string {
  const one = paths.length === 1;
  const them = one ? "it" : "them";
  const rest = paths.length - DIRT_NAMED;
  return (
    `${branch} tracks ${paths.slice(0, DIRT_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}, ` +
    `which your checkout holds as ${one ? "a file" : "files"} git does not track — ignored, most likely ` +
    `— so landing would have overwritten ${them} with no copy kept anywhere, and nothing was merged. ` +
    `Move ${them} aside and land again if the branch is meant to carry ${them}.`
  );
}

/**
 * Paths git left conflicted, read before the merge is unwound.
 *
 * `-z` for `parseNumstat`'s reason, and it matters more here than it does
 * there: the default format C-quotes any path holding a non-ASCII byte, and
 * every consumer of this list uses what it returns as a real path — the
 * resolution prompt names it, `run_reviews.resolved_paths` keeps it for
 * `resolutionChange`'s pathspec, the `after` handler joins it onto the checkout
 * and reads it, and `git add` stages it. So `café.txt` arriving as
 * `"caf\303\251.txt"` did not mangle a name in a report, it made the branch
 * unresolvable: the read failed, an unreadable file counts as unresolved, and
 * the whole merge was rolled back after the resolution had been paid for.
 *
 * `trim: false` for `parseStatusZ`'s reason — a leading space is part of a
 * filename — so the empty record after the final NUL is dropped here instead.
 * It has to be: `:(top,literal)` with an empty path matches the entire tree.
 *
 * Exported for `conflictedPaths.test.ts` and for nothing else, `logLifecycle`'s
 * precedent: what has to be pinned is the argv as much as the parse.
 */
export async function conflictedFiles(folder: string): Promise<string[]> {
  const res = await git(folder, ["diff", "--name-only", "--diff-filter=U", "-z"], {
    ...NO_CLOCK,
    trim: false,
  });
  return res.ok ? res.stdout.split("\0").filter((p) => p !== "") : [];
}

/**
 * What `unwind` left of a land in the checkout: nothing; a merge git still has
 * in progress, which `merge --abort` is the way out of; or the land's changes
 * with no merge for an abort to work from.
 */
export type Unwound = "restored" | "mid-merge" | "changed";

/**
 * Put the checkout back the way it was found, and say what it left.
 *
 * `wrote` is whether git left anything of this land in the checkout: conflicts
 * after a failed merge, or a staged squash its commit then refused. A
 * fast-forward refused at its last step also wrote, and git leaves nothing
 * that says so — see `undoFastForward`.
 *
 * `merge --abort` is the right undo for a real merge. A `--squash` never writes
 * MERGE_HEAD, so for one there is nothing to abort — any MERGE_HEAD in this
 * checkout is the operator's — and two things replace it:
 *
 *  - **A squash git refused writes nothing**, so it gets no undo at all. This
 *    used to fall through to `reset --hard HEAD`, and git refuses a squash
 *    precisely *because* the checkout holds changes it would overwrite: the
 *    undo destroyed every uncommitted edit in the operator's tree, related to
 *    the branch or not, and the card said "rolled back".
 *  - **One that did write is undone with `reset --merge`**, never `--hard`. It
 *    discards what the squash staged and conflicted and keeps an unstaged edit
 *    it did not touch, and where the two are tangled in one file it refuses
 *    rather than choosing — which is reported, not papered over. `--hard`
 *    was only ever safe on a tree proved clean immediately before, and the
 *    squash's commit runs the operator's hooks, which can take minutes.
 *
 * `hasMoved` is asked before every write, each of which follows an awaited git
 * in the folder: through a link planted at it, each of these undos discards
 * the target's own staged or merged state. `"moved"` is the answer when it
 * says yes, with no more git run, and the land's half-made merge left where
 * it was made. Each write hands it to `git()` as `stands`, which asks it again
 * before every child the write spawns, the probe's included: the steps after
 * a link planted as one of them exited ran in the link's target first (board
 * task `6f87ef6a`).
 *
 * Exported for `landUnwind.test.ts`, `conflictedFiles`' precedent: what has to
 * be pinned is what git does to a real checkout.
 */
export async function unwind(
  folder: string,
  strategy: LandStrategy,
  wrote: boolean,
  hasMoved: () => boolean,
): Promise<Unwound | "moved"> {
  const undoing = refusingWhenMoved(hasMoved);
  // Least of all these: a rollback killed part-way through leaves the
  // operator's own checkout mid-merge.
  if (strategy !== "squash") {
    // Asked again while it meets the lock that refused the merge: given up
    // after one, a land left the checkout mid-merge, and the next row in the
    // queue walked into it.
    let abort = await git(folder, ["merge", "--abort"], { ...NO_CLOCK, stands: undoing.stands });
    if (undoing.refusal()) return "moved";
    for (let tries = 1; !abort.ok && passingRefusal(abort.stderr) && tries < PASSING_ATTEMPTS; tries++) {
      await afterPassingRefusal(tries);
      abort = await git(folder, ["merge", "--abort"], { ...NO_CLOCK, stands: undoing.stands });
      if (undoing.refusal()) return "moved";
    }
    if (abort.ok) return "restored";
    if (wrote) return (await resetDespiteRef(folder)) ? "restored" : "mid-merge";
    // Usually there was nothing to abort: a merge git refused up front writes
    // no MERGE_HEAD. One that is not a fast-forward and could not take
    // `index.lock` writes MERGE_HEAD and nothing else, and the abort needs the
    // lock that is still held — so this said "restored" over a checkout left
    // mid-merge. Asked, then, and anything but git's "no such ref" counts as a
    // merge still in progress, `checkoutStateOf`'s rule.
    const probe = await git(folder, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], NO_CLOCK);
    if (probe.code !== 1) return "mid-merge";
    return undoFastForward(folder, hasMoved);
  }
  if (!wrote) return "restored";
  const reset = await git(folder, ["reset", "--merge"], { ...NO_CLOCK, stands: undoing.stands });
  if (undoing.refusal()) return "moved";
  if (reset.ok) return "restored";
  return (await resetDespiteRef(folder)) ? "restored" : "changed";
}

/**
 * `hasMoved` as `git()`'s `stands` for one of `unwind`'s writes, remembering
 * whether it was the ask that stopped the call: a write it refused ran
 * nothing, which `"moved"` says, and one git ran and failed is read as git's.
 */
function refusingWhenMoved(hasMoved: () => boolean) {
  return askingBeforeEachChild(() => (hasMoved() ? "moved" : null));
}

/**
 * Whether a `reset --merge` that exited nonzero — `merge --abort` runs one —
 * put the checkout back all the same.
 *
 * It restores the index and the tree, clears MERGE_HEAD and moves HEAD last, so
 * a commit refused because another process holds the target's ref lock leaves
 * an undo that does everything but that and exits 1, and `unwind` said the
 * land was still staged over an empty status. A reset that refused before
 * writing leaves what the land staged, conflicted or MERGE_HEAD where it was,
 * so the index matching HEAD with no MERGE_HEAD is the test. Not a clean
 * status: the commit runs the operator's hooks, and an unstaged edit made
 * meanwhile is theirs and `reset --merge` keeps it. Measured with git 2.39.5.
 */
async function resetDespiteRef(folder: string): Promise<boolean> {
  const merging = await git(folder, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], NO_CLOCK);
  if (merging.code !== 1) return false;
  // Exits 1 for an unmerged path as for a staged one, and 128 when unreadable.
  return (await git(folder, ["diff", "--cached", "--quiet", "HEAD"], NO_CLOCK)).code === 0;
}

/**
 * Take a fast-forward git wrote and then could not record back out of the
 * checkout, and say whether it is clean again. True at once for a merge that
 * wrote nothing.
 *
 * A fast-forward writes the branch's tree into the index and the working tree
 * first and moves the target last, so one refused at that last step — another
 * process holding the target's ref lock — leaves the whole branch staged, HEAD
 * where it was and no MERGE_HEAD, and `unwind` said "restored" over it.
 * `landRecheck` proved the checkout clean in the merge's own turn, so whatever
 * a status lists now is the land's.
 *
 * `read-tree -m -u HEAD` is `reset --merge`'s undo — it keeps an edit it does
 * not touch and refuses where one is tangled with what it would put back —
 * without the ref update. `reset --merge` moves HEAD, so it needs the very lock
 * that refused the merge, and exits 1 having already put the tree back, which
 * `git()`'s `ok` cannot tell from a reset that refused. Measured with git 2.39.5.
 */
async function undoFastForward(
  folder: string,
  hasMoved: () => boolean,
): Promise<"restored" | "changed" | "moved"> {
  if (!(await checkoutStateOf(folder)).dirty) return "restored";
  const undoing = refusingWhenMoved(hasMoved);
  const undo = await git(folder, ["read-tree", "-m", "-u", "HEAD"], { ...NO_CLOCK, stands: undoing.stands });
  if (undoing.refusal()) return "moved";
  return undo.ok && !(await checkoutStateOf(folder)).dirty ? "restored" : "changed";
}

/* ------------------------------------------------------------------ */
/* Resolving a conflict, with help                                     */
/* ------------------------------------------------------------------ */

/**
 * Conflict markers git leaves in a file it could not merge.
 *
 * Only the two labelled markers, never the bare `=======` line: that is an
 * ordinary markdown heading underline, and treating it as evidence of a
 * conflict would refuse a perfectly resolved file.
 */
export function hasConflictMarkers(text: string): boolean {
  return /^(<<<<<<< |>>>>>>> )/m.test(text);
}

/** Which of the conflicted files the agent left with markers still in them. */
export function unresolvedFiles(
  files: ReadonlyArray<{ path: string; text: string | null }>,
): string[] {
  // A file that cannot be read is unresolved: refusing to commit is the
  // recoverable mistake, committing half a merge is not.
  return files.filter((f) => f.text === null || hasConflictMarkers(f.text)).map((f) => f.path);
}

/** Where the resolution happens: never the operator's checkout. */
interface ResolveCheckout {
  path: string;
  /** True when this call created it, so this call removes it. */
  temporary: boolean;
}

/**
 * A checkout of the run's branch to merge into, outside the operator's tree.
 *
 * The run's own slot when it still holds that branch — nothing to create,
 * nothing to delete, and no alternative either, since git will not hand the
 * same branch to a second worktree. Otherwise a dedicated one, because a slot
 * is reused by later runs and taking one that another run is about to adopt is
 * the collision the whole worktree scheme exists to avoid.
 *
 * Exported for the test that two runs resolving at once are handed two
 * directories. Nothing else calls it.
 */
export async function resolveCheckout(
  repoRoot: string,
  run: RunRow,
  branch: string,
): Promise<ResolveCheckout> {
  const own = run.worktree_path;
  // A link there is not the run's checkout, whatever `HEAD` reads through it:
  // one to another checkout of this branch passed the comparison below, and the
  // link was returned as where to open the merge and spawn the agent (driven,
  // board task 9e0badc3). Read as gone, so a checkout of its own is asked for.
  if (own && isSlotDirectory(own)) {
    const head = await git(own, ["rev-parse", "--abbrev-ref", "HEAD"], NO_CLOCK);
    if (head.ok && head.stdout === branch) {
      // git gives a branch to one worktree at a time, so once the slot holds
      // this one the `worktree add` below cannot succeed whatever else is true
      // — falling through on a dirty slot was a guaranteed failure wearing a
      // fallback's clothes, and it reported itself as `Preparing worktree`.
      // The choice here is reuse or refuse, never a second checkout.
      //
      // A verify command running in the slot is the same case: the merge would
      // open in the tree it is checking, and the check would then pass on it.
      const underCheck = checkHoldsSlot(
        own,
        branch,
        "a resolution would open its merge in the tree the command is checking",
        "Nothing was started.",
      );
      if (underCheck) throw new Error(underCheck);
      // `-z` and `trim: false` for `parseStatusZ`'s reason: trimmed, an unstaged
      // first record loses the space that is part of its status and its path
      // loses a character, in the sentence the operator acts on.
      const [status, merging] = await Promise.all([
        git(own, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false }),
        mergeHeadIn(own),
      ]);
      if (!status.ok || merging === null) {
        throw new Error(
          `${branch} is checked out in ${path.basename(own)}, whose state could not be read: ` +
            `${gitFailureLine(status.stderr) || "unknown error"}`,
        );
      }
      const files = parseStatusZ(status.stdout);
      // Its own sentence rather than the dirt below, which tells the operator to
      // commit: committing this is exactly how a resolution's markers reach the
      // branch, and then the target. `resolveConflicts` holds its claim here, so
      // no resolution of this run is live, and this is one that was cut off.
      if (merging || files.some((file) => isUnmerged(file.code))) {
        throw new Error(
          `${branch} is checked out in ${path.basename(own)}, which is in the middle of a ` +
            "merge. That is what a conflict resolution leaves when it is cut off before it " +
            "can finish or roll back. Do not commit it: run `git merge --abort` in that " +
            "checkout, then resolve again.",
        );
      }
      // Tracked work only, and the distinction decides whether a resolution may
      // run in the run's own checkout. An untracked file cannot reach the merge
      // commit: the resolution stages the conflicted paths by name and commits
      // the index, so it is carried through untouched, and where the merge would
      // clobber one git refuses by name and that refusal is already reported. A
      // tracked modification is the run's own uncommitted work, and a staged one
      // would be folded into the merge commit by `commit --no-edit`. Slots
      // collect untracked files from outside this app — a sandbox's read-only
      // shell-init shims, an editor directory — so treating the two alike made
      // resolution permanently impossible for the run that got some. The input
      // has no `--ignored`, so `??` is the only untracked marker.
      const dirt = files.filter((file) => file.code !== "??").map((file) => file.path);
      if (dirt.length > 0) {
        const rest = dirt.length - DIRT_NAMED;
        throw new Error(
          `${branch} is checked out in ${path.basename(own)}, which has uncommitted changes to ` +
            `${dirt.slice(0, DIRT_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}. ` +
            "Commit or discard them there and resolve again — merging on top of them would fold " +
            "them into the merge commit.",
        );
      }
      return { path: own, temporary: false };
    }
    // A rebase or bisect of the branch detaches the slot, and git keeps the
    // branch for it all the same, so the `worktree add` below is refused as
    // already checked out — at the checkout that read as holding nothing.
    if (head.ok && head.stdout === "HEAD") {
      const mid = await slotMidOperation(own, branch);
      if (mid.ok && mid.operation) {
        throw new Error(
          `${path.basename(own)} is part-way through a ${mid.operation} of ${branch}, and git ` +
            "will not check the branch out anywhere else until that ends. Run " +
            `\`${OPERATION_ENDED_BY[mid.operation]}\` there, or finish it, then resolve again.`,
        );
      }
    }
  }

  // Named for the run, not for the repository. The store is shared by every run
  // in it and a resolution holds its checkout for as long as its agent runs, so
  // one `<slug>-resolve` for the whole repository meant the removal below
  // deleting a live resolution's working tree out from under a billed child —
  // and that resolution's `after` handler then aborting the merge it found in
  // its place, which belonged to the run that had taken the directory over.
  // Throws unless the store is a real directory inside the mount.
  const slot = auxWorktreePath(repoRoot, `resolve-${short(run.id)}`);
  // The registry half, bracketed. `prune` is repository-wide, and the run loop
  // prunes the same registry at the start of every isolated run — see
  // `repoLock.ts`. The `worktree add` below stays outside it: it is a full
  // checkout and a big repository legitimately takes minutes.
  await withRepoAdmin(repoRoot, async () => {
    const leaf = fs.lstatSync(slot, { throwIfNoEntry: false });
    if (leaf?.isSymbolicLink()) {
      // Never made by this app, and never handed to git: `worktree remove
      // --force` resolves a link to the checkout it points at and deletes that,
      // uncommitted work and all (measured, git 2.39.5, board task d90a042d),
      // and `worktree add` follows one to a directory and checks out there.
      // `rmSync` unlinks the link and leaves its target alone.
      fs.rmSync(slot);
    } else if (leaf) {
      // Left behind by an earlier attempt that could not clean up. Removing it
      // is safe because the path is this run's alone and `resolveConflicts`
      // admits one resolution per run, so nothing live can be standing in it.
      // Proved again first: the queue wait came after the store was, and a
      // link at the store sends `worktree remove --force` to what it names.
      // `git()` asks it again before each child it spawns for the removal, the
      // probe's included: `--force` leaves the slot out of the probe's sites, so
      // a link planted at it while the root was probed was handed to git, which
      // emptied the directory the link named (measured on Purge's, board task
      // `3a361500`).
      const removing = askingBeforeEachChild(() => {
        const moved = resolutionPathMoved(repoRoot, slot);
        return moved && `${moved}, so what an earlier resolution left there was not removed and nothing was started.`;
      });
      // A removal that failed is otherwise not read: the `rmSync` below clears
      // what git left.
      await git(repoRoot, ["worktree", "remove", "--force", slot], { ...NO_CLOCK, stands: removing.stands });
      const refused = removing.refusal();
      if (refused) throw new Error(refused);
      fs.rmSync(slot, { recursive: true, force: true });
    }
    const movedBeforePrune = repositoryMoved(repoRoot);
    if (movedBeforePrune) throw new Error(`${movedBeforePrune}, so no checkout was made to resolve in.`);
    // A refused prune is followed by `movedBeforeAdd`, which throws the same
    // sentence, so its result is not read here.
    await git(repoRoot, ["worktree", "prune"], { ...NO_CLOCK, stands: () => repositoryMoved(repoRoot) === null });
  });

  // `prune` awaited, and `worktree add` follows a link at the store, or at the
  // leaf when it names an empty directory, and checks out there. The checkout
  // itself is asked about inside `addWorktree`, once it exists.
  const movedBeforeAdd = repositoryMoved(repoRoot);
  if (movedBeforeAdd) throw new Error(`${movedBeforeAdd}, so no checkout was made to resolve in.`);
  if (!isStoreDirectory(path.dirname(slot)) || fs.lstatSync(slot, { throwIfNoEntry: false })) {
    throw new Error(
      `Something now stands at ${slot}, or its checkout store is no longer a directory inside the ` +
        "workspace mount, so no checkout was made there and nothing was started.",
    );
  }
  // A full checkout, and one that is being made in order to merge. The half
  // hour it used to be given was the same guess as the merge's two minutes.
  const add = await addWorktree(repoRoot, slot, branch, {
    ...NO_CLOCK,
    movedRefusal: () => resolutionMovedRefusal(repoRoot, { path: slot, temporary: true }, branch, "checkout"),
  });
  if (!add.ok) {
    throw new Error(
      `Could not create a checkout to resolve in: ${gitFailureLine(add.stderr) || "unknown error"}`,
    );
  }
  return { path: slot, temporary: true };
}

/**
 * Remove a checkout this resolution made, or say why it was left: null once it
 * is removed, and for the run's own slot, which is never removed here.
 *
 * Every caller has awaited git since the checkout was proved, and `worktree
 * remove --force <link>` deletes the checkout the link points at, uncommitted
 * work and all (measured, git 2.39.5, board task `d90a042d`), so both paths
 * are asked again first.
 */
async function discardCheckout(
  repoRoot: string,
  checkout: ResolveCheckout,
): Promise<string | null> {
  if (!checkout.temporary) return null;
  // `git()` asks it again before each child it spawns for the removal, the
  // probe's included: `--force` leaves the checkout out of the probe's sites, so
  // a link planted at it while the root was probed was handed to git, which
  // emptied the directory the link named (measured on Purge's, board task
  // `3a361500`).
  const removing = askingBeforeEachChild(() => {
    const moved = resolutionPathMoved(repoRoot, checkout.path);
    return moved && `${moved}, so it was not removed and no git was run through it.`;
  });
  // A removal that failed is not read: the checkout is taken to be gone.
  await git(repoRoot, ["worktree", "remove", "--force", checkout.path], { ...NO_CLOCK, stands: removing.stands });
  return removing.refusal();
}

/** What undoing a resolution's merge left true, as the sentence a row carries. */
interface Rollback {
  /** The branch is where the resolution found it and no merge is left open. */
  clean: boolean;
  sentence: string;
}

/**
 * Undo a resolution's merge, and say what is true afterwards.
 *
 * "Rolled back; the branch is unchanged" used to follow a `merge --abort` whose
 * result nobody read. The case that proved it false: a Commit pressed on the
 * Land card while the agent worked committed the open merge, markers and all,
 * so the abort had nothing left to abort and failed, and the row reported an
 * untouched branch whose target had just become its ancestor. The claim is
 * therefore checked against the branch tip taken before the merge, and against
 * the checkout, rather than inferred from having tried.
 */
async function rollBackResolution(
  repoRoot: string,
  checkout: ResolveCheckout,
  branch: string,
  tipBefore: string,
): Promise<Rollback> {
  // Every caller has awaited git since the checkout was proved, so `git()`
  // asks again before each child it spawns for the abort, the probe's included.
  const aborting = askingBeforeEachChild(() => resolutionMovedRefusal(repoRoot, checkout, branch, "rollback"));
  const abort = await git(checkout.path, ["merge", "--abort"], { ...NO_CLOCK, stands: aborting.stands });
  const moved = aborting.refusal();
  if (moved) return { clean: false, sentence: moved };
  const kept = await discardCheckout(repoRoot, checkout);
  if (kept) return { clean: false, sentence: `${kept} ${mergeMayBeOpen(checkout, branch)}` };

  const tip = await git(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`], NO_CLOCK);
  if (!tip.ok) {
    return {
      clean: false,
      sentence:
        `Whether ${branch} is as the resolution found it could not be read ` +
        `(${gitFailureLine(tip.stderr) || "unknown error"}). Check it before landing.`,
    };
  }
  if (tip.stdout !== tipBefore) {
    return {
      clean: false,
      sentence:
        `Nothing was rolled back: ${branch} moved from ${tipBefore.slice(0, 8)} to ` +
        `${tip.stdout.slice(0, 8)} while the merge was open, so something committed in ` +
        "that checkout. Check what is on the branch before landing it.",
    };
  }
  // A temporary checkout is gone with its merge, so only a slot can still be
  // holding one.
  const stillOpen = fs.existsSync(checkout.path) && (await mergeHeadIn(checkout.path)) !== false;
  if (!abort.ok && stillOpen) {
    return {
      clean: false,
      sentence:
        `${branch} is unchanged, but its merge could not be rolled back ` +
        `(${gitFailureLine(abort.stderr) || "unknown error"}), so ` +
        `${path.basename(checkout.path)} is still in the middle of it. Run ` +
        "`git merge --abort` there.",
    };
  }
  return { clean: true, sentence: `The merge was rolled back; ${branch} is unchanged.` };
}

/**
 * Why the merge queue started no resolution while new work is held. One
 * sentence for its two doors, the queue's own before the checkout and this
 * module's before the spawn, so a row reads the same whichever refused it.
 */
export const HELD_RESOLUTION_REFUSAL =
  "New work is held across this install, so no model is started to resolve a " +
  "conflict until the hold is lifted.";

/**
 * Why a resolution's merge that git failed is no work for a resolver, or null
 * when it left conflicts to resolve.
 *
 * Nothing unmerged is a refusal, and so is a merge driver this app blanked,
 * whatever git left unmerged: on git 2.56.0 the blank leaves the file it was
 * merging listed as a conflict (`mergeRefusal`'s reason), and reading that
 * as work would start a resolver, which is paid, on a file that merges
 * cleanly under the driver this app will not run (board task 716f904b).
 *
 * Exported for its test.
 */
export function unresolvableMerge(
  target: string,
  branch: string,
  stderr: string,
  conflicted: readonly string[],
): string | null {
  const blanked = blankedDriverLine(stderr);
  if (!blanked && conflicted.length > 0) return null;
  return `git could not merge ${target} into ${branch}: ${blanked ?? (stderr.split("\n")[0] || "unknown error")}`;
}

/**
 * Merge the target *into* the run's branch, and have Claude resolve what git
 * could not.
 *
 * The direction is the whole design. Merging the operator's branch into the
 * run's branch happens in an isolated checkout, so a resolution that goes badly
 * costs a branch nobody has landed yet and touches nothing the operator owns.
 * When it goes well the branch contains the target, and landing it becomes a
 * fast-forward — which the ordinary landing path then performs under all of its
 * usual checks. There is no path here that writes into the operator's checkout.
 *
 * The agent resolves *text* and nothing else: it is not asked to commit, and
 * `acceptEdits` does not let it run git. This app checks that no marker
 * survived and then makes the commit itself. An agent that reports success
 * having left `<<<<<<<` in a file is the exact failure this ordering prevents.
 * That check judges only a file git wrote markers into, so a conflict it left
 * none in — binary, modify/delete, rename/delete — is refused before the spawn.
 */
export async function resolveConflicts(
  runId: string,
  /**
   * Who is asking. See `LandAsker`. This is the door that spends money, so the
   * owning pass's merge block — which may have been queued with
   * `mergeAutoResolve` set, and that tick *is* the authorisation — pays for its
   * own conflict; everyone else is still refused.
   */
  asker: LandAsker | null = null,
): Promise<LandOutcome> {
  const run = getRun(runId);
  if (!run) return { ok: false, reason: "No such run." };

  // `assistRunning` is the durable guard and stays the one that answers for a
  // resolution already under way, but it reads a row `startAssist` has not
  // inserted yet: two callers for one run — the merge queue draining it while
  // the operator presses the button — both pass it, and the second's checkout
  // setup then deletes the first's. So the checkout is claimed from here, and
  // held only as far as the row, never for the life of the child, so a spawn
  // that fails cannot lock a run out of resolving. The claim is the branch's,
  // so the two callers may be on different links of one chain.
  const holder = claimCheckout(run, "resolution");
  if (holder === "resolution") {
    return { ok: false, reason: "A resolution for this branch is already being started." };
  }
  if (holder === "commit") {
    return {
      ok: false,
      reason:
        "A commit is being made in this run's checkout right now, and a merge opened " +
        "under it could put the conflict markers into that commit. Resolve again once " +
        "the commit has finished.",
    };
  }
  if (holder === "purge") {
    return {
      ok: false,
      reason:
        "This run's branch is being purged right now, together with the checkout a " +
        "resolution would open its merge in. Nothing was started.",
    };
  }
  try {
    return await startResolution(run, asker);
  } finally {
    releaseCheckout(run);
  }
}

/**
 * Which of a resolution's two proved paths no longer stands where it was
 * proved, as the clause a refusal opens with, or null when both do.
 *
 * `startResolution` proves the repository root, and `resolveCheckout` the
 * checkout, and from there every git a resolution runs awaits the one before
 * it; `after` runs minutes later, once the resolver has exited. Whatever can
 * write the mount root or the store can put a link at either in that time, and
 * the resolver was then spawned with `acceptEdits` in the link's target and its
 * commit made there. So this is asked, synchronously, before each git that
 * writes in either path. The second ask covers the run's own slot and the
 * temporary `<slug>-resolve-<id8>` alike, since both are in the store.
 */
function resolutionPathMoved(repoRoot: string, checkoutPath: string): string | null {
  const movedRoot = repositoryMoved(repoRoot);
  if (movedRoot) return movedRoot;
  if (!isSlotDirectory(checkoutPath)) {
    return `${path.basename(checkoutPath)}, the checkout this resolution works in, is no longer a directory in the checkout store`;
  }
  return null;
}

/** Where a resolution stopped when `resolutionPathMoved` answered. */
type ResolutionStop = "checkout" | "merge" | "spawn" | "commit" | "rollback";

const RESOLUTION_STOPPED: Record<ResolutionStop, string> = {
  checkout: "no git was run through it and nothing was started",
  merge: "no merge was opened in it and no git was run through it",
  spawn: "no resolver was started and nothing was rolled back through it",
  commit: "the resolution was not committed and nothing was rolled back through it",
  rollback: "the merge was not rolled back and no git was run through it",
};

/** What a refusal after the merge leaves the operator to look at. */
function mergeMayBeOpen(checkout: ResolveCheckout, branch: string): string {
  return (
    "The merge may still be open where it was made: " +
    `look at ${path.basename(checkout.path)} and at ${branch} before landing.`
  );
}

/**
 * Why a resolution may not run its next git in its checkout or its repository,
 * or hand the checkout to the resolver, or null when it may. Asked where
 * nothing awaits before the call.
 *
 * Nothing is rolled back on a refusal, because `merge --abort` and `worktree
 * remove --force` through a link act on whatever it points at; the sentence
 * says what may be left instead.
 */
function resolutionMovedRefusal(
  repoRoot: string,
  checkout: ResolveCheckout,
  branch: string,
  at: ResolutionStop,
): string | null {
  const moved = resolutionPathMoved(repoRoot, checkout.path);
  if (!moved) return null;
  const left =
    at === "merge"
      ? ""
      : at === "checkout"
        ? ` Git still holds ${path.basename(checkout.path)} as a locked checkout of ${branch}: look at what ` +
          "stands there, then run `git worktree unlock` on it and `git worktree prune` in the repository."
        : ` ${mergeMayBeOpen(checkout, branch)}`;
  return `${moved}, so ${RESOLUTION_STOPPED[at]}.${left}`;
}

/** The body of `resolveConflicts`, bracketed by its claim. */
async function startResolution(
  run: RunRow,
  asker: LandAsker | null,
): Promise<LandOutcome> {
  const runId = run.id;
  if (resolutionRowRunning(run)) {
    return { ok: false, reason: "A resolution for this branch is already running." };
  }

  const state = await landState(runId, asker);
  if (!state) return { ok: false, reason: "This run has no branch." };
  if (!state.branchExists || !state.target) {
    return { ok: false, reason: state.blocked ?? "There is nothing to resolve." };
  }
  if (["running", "queued", "paused", "waiting-for-stack"].includes(run.status)) {
    return {
      ok: false,
      reason: "This run is still active — it can commit again, and would be resolving against a moving branch.",
    };
  }
  // Same sentence from the other end of a chain: the branch is shared, so a run
  // further along it moves this one's branch just as surely as this run would.
  // Refused before the spawn rather than after, because a resolution is billed.
  const sibling = chainBlocker(run.id, state.chain);
  if (sibling) {
    return {
      ok: false,
      reason: `Run ${short(sibling.runId)} is ${sibling.status} on this same branch, so a resolution paid for now would be resolving against a moving branch.`,
    };
  }
  // And the pass that still owns this branch. Same sentence, and it matters
  // most here of the four: this door is the one that spends money — which cuts
  // both ways, because a merge block queued with `mergeAutoResolve` has been
  // authorised to pay for its own conflict and used to be refused the right to.
  const repeating = loopStillRepeating(state.chain, asker);
  if (repeating) {
    return {
      ok: false,
      reason: loopRefusal(
        repeating,
        "a resolution paid for now would be resolving against a moving branch",
      ),
    };
  }
  // Whatever the preview says, before it: a branch whose work is already in its
  // target has nothing to land, so a resolution bought for it is paid for
  // nothing — and its commit moves the tip off the one that landed, after
  // which the branch reads as unlanded and offers its stale side for landing.
  const onTarget = alreadyOnTargetRefusal({ ...state, target: state.target });
  if (onTarget) return { ok: false, reason: onTarget };
  if (state.preview.outcome !== "conflict") {
    return {
      ok: false,
      reason:
        state.preview.outcome === "unknown"
          ? state.preview.reason
          : `${state.branch} does not conflict with ${state.target}, so there is nothing to resolve.`,
    };
  }
  // Before the spawn, because a resolution is billed and `landRun` refuses the
  // branch it leaves on the file it still carries.
  if (state.resolveBlocked) return { ok: false, reason: state.resolveBlocked };
  // And the verify gate, for a batch only: its authorisation is to resolve a
  // conflict that is why the land is refused, while a person pressing Resolve
  // can commit what the gate names afterwards. `planItem` refuses the same for
  // a queued row before it gets here; this is for a state a poll newer than its.
  if (asker && state.resolveGateRefusal) {
    return { ok: false, reason: state.resolveGateRefusal };
  }

  const refusal = await assistRefusal();
  if (refusal) return { ok: false, reason: refusal };

  const repoRoot = repoPathFor(run.repo_root!);
  if (!repoRoot) {
    return { ok: false, reason: "This run's repository is no longer inside a workspace mount." };
  }

  const target = state.target;
  const branch = state.branch;
  let checkout: ResolveCheckout;
  try {
    checkout = await resolveCheckout(repoRoot, run, branch);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  // What every rollback below is checked against. Without it "unchanged" is a
  // guess, and refusing here costs nothing: no merge has been made yet.
  const tipBefore = await git(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`], NO_CLOCK);
  if (!tipBefore.ok) {
    const kept = await discardCheckout(repoRoot, checkout);
    return {
      ok: false,
      reason:
        `Could not read where ${branch} stands: ${gitFailureLine(tipBefore.stderr) || "unknown error"}` +
        (kept ? ` ${kept}` : ""),
    };
  }

  // From where the chain was last squashed into the target, when it was: the
  // base the card's preview took, and so the conflicts it listed and no others.
  const squashedAt = await squashBase(repoRoot, target, chainRuns(run), tipBefore.stdout);
  // The merge commits of a resolution belong to the run whose branch they are
  // on, and carry no `Model`: the resolver's model is not the run's, and a
  // clean merge was written by no model. `-m` restates the subject git would
  // have written, because a message given to `merge` is the whole of it.
  const resolutionTrailers = runTrailers(run, { withModel: false });
  // Asked before the merge's first child, with nothing awaited since the checkout
  // was proved, and again before each child after it, the probe's included: a
  // link planted as one probe step exited had the steps after it run in the
  // link's target (board task `6f87ef6a`). A merge the ask refused opened
  // nothing, which the sentence for one that did would not say.
  const opening = askingBeforeEachChild(() => resolutionMovedRefusal(repoRoot, checkout, branch, "merge"));
  const merge = squashedAt
    ? await openMergePastSquash(repoRoot, checkout.path, squashedAt, target, branch, resolutionTrailers, opening.stands)
    : await git(
        checkout.path,
        [
          "merge",
          "--no-edit",
          "-m",
          mergeSubject(target, branch),
          "-m",
          trailerParagraph(resolutionTrailers),
          target,
        ],
        { ...NO_CLOCK, stands: opening.stands },
      );
  const notOpened = opening.refusal();
  if (notOpened) return { ok: false, reason: notOpened };
  if (merge.ok) {
    // The preview was stale — the branches agree after all. The merge commit is
    // real and useful: landing is now a fast-forward.
    const kept = await discardCheckout(repoRoot, checkout);
    return {
      ok: true,
      message:
        `${target} merged into ${branch} with no conflicts, so nothing needed resolving.` +
        (kept ? ` ${kept}` : ""),
    };
  }

  // Before the conflict reads as well as the writes after them: the merge
  // awaited, and a refusal inside `openMergePastSquash` lands here too, so that
  // no git at all runs through what it refused.
  const movedAfterMerge = resolutionMovedRefusal(repoRoot, checkout, branch, "rollback");
  if (movedAfterMerge) return { ok: false, reason: movedAfterMerge };
  const conflicted = await conflictedFiles(checkout.path);
  const unresolvable = unresolvableMerge(target, branch, merge.stderr, conflicted);
  if (unresolvable) {
    // `git()` asks it before each child it spawns for the abort, the probe's included.
    const aborting = askingBeforeEachChild(() => resolutionMovedRefusal(repoRoot, checkout, branch, "rollback"));
    await git(checkout.path, ["merge", "--abort"], { ...NO_CLOCK, stands: aborting.stands });
    const moved = aborting.refusal();
    if (moved) return { ok: false, reason: `${unresolvable} ${moved}` };
    const kept = await discardCheckout(repoRoot, checkout);
    return { ok: false, reason: kept ? `${unresolvable} ${kept}` : unresolvable };
  }

  // Before the spawn, because `after` takes a file with no marker left in it as
  // resolved, and that proves something only about a file git wrote markers
  // into. A binary clash or a modify/delete leaves one side's version whole, the
  // resolver can neither write the other's bytes nor delete a file, and the
  // check passed on an untouched file: the merge was committed, recorded
  // `completed`, and Land then undid the target's own change on the target.
  const markerless = await markerlessRefusal(
    checkout.path,
    conflicted,
    branch,
    target,
    `${merge.stdout}\n${merge.stderr}`,
  );
  if (markerless) {
    const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
    return { ok: false, reason: `${markerless} ${rollback.sentence}` };
  }

  // The merge queue asked before every await above, and a hold pressed during
  // them is not in that answer. After the last of them, so nothing is spawned
  // into a held install. A button press passes no asker and is not held, a
  // chat turn's reason: the person is there.
  if (asker && newWorkPaused()) {
    const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
    return { ok: false, reason: `${HELD_RESOLUTION_REFUSAL} ${rollback.sentence}` };
  }

  // Only where a toolchain can exist. `resolveCheckout` reuses the run's own
  // worktree when that tree is still standing on the branch, and otherwise
  // cuts a fresh one that has no dependency tree in it — where a check fails for
  // a reason that is not the merge, and an agent reading a missing-module error
  // as its own bad resolution will "fix" code that was right. The argv grants
  // the resolver this list and none of the stacks' commands, empty or not
  // (`assistAllowedTools`), so a resolver the prompt tells it may run none gets
  // none.
  const verifyTools = checkout.temporary ? [] : getSettings().resolveAllowedTools;

  // Last, so nothing awaits between this and the spawn: the merge and the
  // conflict reads above came after both were proved.
  const movedBeforeSpawn = resolutionMovedRefusal(repoRoot, checkout, branch, "spawn");
  if (movedBeforeSpawn) return { ok: false, reason: movedBeforeSpawn };

  const outcome = startAssist({
    run,
    kind: "resolve",
    cwd: checkout.path,
    // It edits files in an isolated checkout and does nothing else. It is not
    // given `bypassPermissions`, and it is not asked to run git — the commit is
    // made below, after the result has been checked.
    permissionMode: "acceptEdits",
    allowedTools: verifyTools,
    prompt: resolvePrompt(branch, target, conflicted, verifyTools, squashedAt),
    counts: { files: conflicted.length, shown: conflicted.length, truncated: false },
    // Recorded now rather than derived later: the throwaway checkout is gone
    // minutes from here, and these paths are what makes the resolution's own
    // change readable afterwards instead of the whole merge.
    paths: conflicted,
    // The only bound on what this child spends: it gets no clock on its
    // duration (the landing path's rule), and its silence deadline ends only a
    // child that has stopped printing, so the queue's auto-resolve, with
    // nobody present, would otherwise spend until it chose to exit. Read
    // at the spawn rather than when the batch was queued, the read guard's rule.
    maxBudgetUSD: getSettings().resolutionBudgetUSD,
    after: async (result) => {
      // Before any read or git, on every outcome: the resolver ran for
      // minutes, and the rollback below runs git in both paths too.
      const moved = resolutionMovedRefusal(repoRoot, checkout, branch, "commit");
      if (moved) return { status: "failed" as const, error: moved };

      // The spawn itself failed — a crash, a timeout, a refusal. Roll back and
      // keep its own error: reporting "markers are still in f.txt" would be
      // true and useless, because the agent never ran.
      if (result.status === "failed") {
        const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
        if (rollback.clean) return;
        return {
          status: "failed" as const,
          error: `${result.error ?? "The resolution failed."} ${rollback.sentence}`,
        };
      }

      const left = unresolvedFiles(
        conflicted.map((p) => ({ path: p, text: readIfPossible(path.join(checkout.path, p)) })),
      );
      if (left.length > 0) {
        const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
        return {
          status: "failed" as const,
          error: `Conflict markers are still in ${left.join(", ")}. ${rollback.sentence}`,
        };
      }

      const staged = await git(
        checkout.path,
        ["add", "--", ...conflicted.map((p) => `:(top,literal)${p}`)],
        {
          ...NO_CLOCK,
          stands: () => resolutionMovedRefusal(repoRoot, checkout, branch, "commit") === null,
        },
      );
      // The ask at the top came before `add` with nothing awaited between, and
      // `git()` asks it again before each child `add` spawns. This one is for
      // the reads below it, and it also answers for an `add` that was refused:
      // the same sentence, and the same path still moved.
      const movedAfterAdd = resolutionMovedRefusal(repoRoot, checkout, branch, "commit");
      if (movedAfterAdd) return { status: "failed" as const, error: movedAfterAdd };
      const unmerged = await git(checkout.path, ["ls-files", "-u"], NO_CLOCK);
      if (!staged.ok || !unmerged.ok || unmerged.stdout !== "") {
        const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
        return {
          status: "failed" as const,
          error: `The resolution could not be staged. ${rollback.sentence}`,
        };
      }

      // The message is restated, not taken from MERGE_MSG: a conflicted merge
      // leaves that with `# Conflicts:` comment lines after the `-m` paragraph
      // that already carries the trailers, so `--trailer` on top of it wrote
      // them twice, the second block not being last in the message.
      //
      // Asked before the commit's first child, with nothing awaited since the
      // reads above, and again before each child after it, the probe's included.
      // A commit the ask refused made none, so it is not rolled back through the
      // checkout it refused.
      const committing = askingBeforeEachChild(() => resolutionMovedRefusal(repoRoot, checkout, branch, "commit"));
      const commit = await git(
        checkout.path,
        [
          "commit",
          "-m",
          mergeSubject(target, branch),
          "-m",
          trailerParagraph(resolutionTrailers),
        ],
        { ...NO_CLOCK, stands: committing.stands },
      );
      const movedBeforeCommit = committing.refusal();
      if (movedBeforeCommit) return { status: "failed" as const, error: movedBeforeCommit };
      if (!commit.ok) {
        const rollback = await rollBackResolution(repoRoot, checkout, branch, tipBefore.stdout);
        return {
          status: "failed" as const,
          error: `The merge could not be committed (${commit.stderr.split("\n")[0] || "unknown error"}). ${rollback.sentence}`,
        };
      }

      // Read before the checkout goes: this is the only handle on what the
      // resolution decided. Its prose survives in the row either way, but prose
      // is what the agent says it did, not what it did.
      const head = await git(checkout.path, ["rev-parse", "HEAD"], NO_CLOCK);

      // The resolution is committed either way, so a checkout left standing is
      // reported rather than failing the row.
      const kept = await discardCheckout(repoRoot, checkout);
      if (kept) console.warn(`[usagefoundry] Run ${short(runId)}'s conflict resolution: ${kept}`);
      emitRunEvent({
        runId,
        ts: Date.now(),
        kind: "land",
        payload: { branch, target, resolved: conflicted },
      });
      return {
        status: "completed" as const,
        resolvedCommit: head.ok ? head.stdout : undefined,
      };
    },
  });

  return outcome.ok
    ? {
        ok: true,
        message: `Resolving ${conflicted.length} conflicting file(s) in an isolated checkout. Your own checkout is not involved.`,
        assistId: outcome.id,
      }
    : { ok: false, reason: outcome.reason };
}

/**
 * Open the merge of `target` into the branch checked out at `checkoutPath` as a
 * conflicted `git merge` leaves it, but measured from `squashedAt` — the base
 * the card's preview and `landRun` take — rather than from git's merge-base.
 *
 * A squash leaves no ancestry, so the plain `git merge` this replaces merged
 * from the chain's base: a target that had since edited the squashed lines
 * conflicted in files the card never listed, and a resolver keeping the
 * branch's side of one made the target an ancestor of a branch undoing the
 * target's edit, which Land then fast-forwarded under a success message.
 *
 * `merge -s ours --no-commit` records the merge and takes nothing, so the
 * commit `after` makes has the target as its second parent and landing is a
 * fast-forward, as after any resolution. The content is `merge-tree`'s over
 * `overBase`, worked out from the two commits that record names rather than
 * from the refs, so a target moving meanwhile cannot make the parents and the
 * content disagree. `read-tree` writes it, and `update-index --index-info`
 * puts the conflicted paths' stages back, from records `merge-tree` writes in
 * the format that reads; from there `conflictedFiles`, `markerlessRefusal`,
 * `after` and `merge --abort` each meet the state a `git merge` would leave.
 *
 * `ok` is `git merge`'s: true only once a clean merge has been committed.
 *
 * `standsForMerge` is the caller's proof of the checkout for the first write,
 * which `git()` asks before every child it spawns for the merge. The caller
 * reads what it refused with, so that a merge that never opened is not told as
 * one that did; every write after it is asked here, and refused as a failed
 * step the caller asks about again.
 */
async function openMergePastSquash(
  repoRoot: string,
  checkoutPath: string,
  squashedAt: string,
  target: string,
  branch: string,
  trailers: readonly Trailer[],
  standsForMerge: () => boolean,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // `--no-ff`, or a branch the target already contains would be moved onto it.
  const record = await git(
    checkoutPath,
    ["merge", "-s", "ours", "--no-ff", "--no-commit", target],
    { ...NO_CLOCK, stands: standsForMerge },
  );
  if (!record.ok) return record;
  const failed = (stderr: string) => ({ ok: false, stdout: "", stderr });

  const heads = await git(checkoutPath, ["rev-parse", "HEAD", "MERGE_HEAD"], NO_CLOCK);
  const [ours, theirs] = heads.ok ? heads.stdout.split("\n") : [];
  if (!ours || !theirs) {
    return failed(`the merge just opened could not be read: ${gitFailureLine(heads.stderr) || "unknown error"}`);
  }
  // `overBase` and `merge-tree` write objects in the repository root after
  // the merge and the read above, which the caller's last proof came before.
  const rootStands = () => repositoryMoved(repoRoot) === null;
  const pair = await overBase(repoRoot, squashedAt, ours, theirs, rootStands);
  const merged =
    pair && pair !== "moved" ? await writeMergeTree(repoRoot, pair.ours, pair.theirs, rootStands) : pair;
  if (merged === "moved") return failed(repositoryMovedSentence(repoRoot));
  if (!merged || !merged.tree || merged.preview.outcome === "unknown") {
    return failed(
      merged?.preview.outcome === "unknown"
        ? merged.preview.reason
        : `the merge from where it was last squashed into ${target} could not be set up.`,
    );
  }

  // Each write from here follows an awaited git, so each asks again first; the
  // caller asks once more on the failure a refusal returns, and stops there.
  //
  // Each is also `git()`'s `stands`, asked before each child it spawns for the
  // write, the probe's included: the checkout's location is a probe site, but a
  // link planted as one probe step exited had the steps after it run in the
  // link's target first.
  const stands = () => resolutionPathMoved(repoRoot, checkoutPath) === null;
  const movedBeforeRefresh = resolutionPathMoved(repoRoot, checkoutPath);
  if (movedBeforeRefresh) return failed(movedBeforeRefresh);
  // `read-tree -u` trusts the index's stat data, `applyMergedTree`'s reason.
  // A refused refresh is followed by the ask below, which says so.
  await git(checkoutPath, ["update-index", "-q", "--refresh"], { ...NO_CLOCK, stands });
  const movedBeforeRead = resolutionPathMoved(repoRoot, checkoutPath);
  if (movedBeforeRead) return failed(movedBeforeRead);
  // A refused read-tree comes back as a failed step, and the caller asks again.
  const written = await git(checkoutPath, ["read-tree", "-m", "-u", ours, merged.tree], { ...NO_CLOCK, stands });
  if (!written.ok) return written;
  const movedAfterRead = resolutionPathMoved(repoRoot, checkoutPath);
  if (movedAfterRead) return failed(movedAfterRead);
  if (merged.preview.outcome !== "conflict") {
    // Restated for the reason `resolveConflicts`' commit is: MERGE_MSG is git's.
    return git(
      checkoutPath,
      ["commit", "-m", mergeSubject(target, branch), "-m", trailerParagraph(trailers)],
      { ...NO_CLOCK, stands },
    );
  }

  const staged = await git(checkoutPath, ["update-index", "-z", "--index-info"], {
    ...NO_CLOCK,
    input: conflictStages(merged.output),
    stands,
  });
  if (!staged.ok) return staged;
  // Git's own sentences about each path, one to a line, for `markerlessRefusal`.
  return { ok: false, stdout: merged.output.split("\0").join("\n"), stderr: "" };
}

/**
 * `update-index -z --index-info` input marking each path `merge-tree` reported
 * conflicted as unmerged: its stage-0 entry removed first, as `update-index`
 * requires, then its stage records as `merge-tree` wrote them — the same
 * `<mode> <oid> <stage>\t<path>` shape. A path left out here would be staged
 * with its markers in it and committed by `after` unread.
 */
function conflictStages(mergeTreeOutput: string): string {
  const fields = mergeTreeOutput.split("\0");
  const removals = new Map<string, string>();
  const stages: string[] = [];
  // Field 0 is the tree; the stage records run to the first empty field.
  for (let i = 1; i < fields.length && fields[i] !== ""; i++) {
    const tab = fields[i].indexOf("\t");
    if (tab === -1) continue;
    const oid = fields[i].slice(0, tab).split(" ")[1] ?? "";
    removals.set(fields[i].slice(tab + 1), `0 ${"0".repeat(oid.length)}`);
    stages.push(fields[i]);
  }
  const removed = [...removals].map(([file, entry]) => `${entry}\t${file}`);
  return [...removed, ...stages].map((record) => `${record}\0`).join("");
}

/**
 * Close the merges resolutions left open when a restart cut them off, as each
 * one's `after` would have.
 *
 * `after` is the only thing that finishes or rolls back a resolution's merge,
 * and it dies with the process: `reconcileReviewsOnBoot` and
 * `reconcileMergeQueueOnBoot` only rewrite rows. So the run's own slot stayed
 * mid-merge with the conflicted files still marked, the Land card offered
 * Commit on them, and Commit followed by Land put the markers on the target.
 * Handed the runs those two reconcilers caught resolving, the way
 * `closeStrandedValidations` is handed what the first one failed.
 *
 * Only the two checkouts a resolution of the run can have used, never the
 * operator's: its own slot, while that is still a directory in this
 * repository's store holding the run's branch, and its `resolve-<id8>`
 * checkout, which is removed as `discardCheckout` would have removed it. Nothing
 * is live at boot, so nothing is aborted under a working agent.
 */
export async function abortInterruptedResolutions(runIds: readonly string[]): Promise<void> {
  await Promise.all([...new Set(runIds)].map(abortInterruptedResolution));
}

async function abortInterruptedResolution(runId: string): Promise<void> {
  const run = getRun(runId);
  if (run?.isolation !== "worktree" || !run.repo_root || !run.worktree_branch) return;
  const repoRoot = repoPathFor(run.repo_root);
  const store = repoRoot ? worktreeStore(repoRoot) : null;
  if (!repoRoot || !store) {
    console.warn(
      `[usagefoundry] Run ${short(run.id)}'s repository is no longer inside a workspace ` +
        "mount, so the merge a conflict resolution left open in its checkout was not rolled back.",
    );
    return;
  }

  const checkouts: ResolveCheckout[] = [];
  const own = run.worktree_path;
  if (own && path.dirname(own) === store && isSlotDirectory(own)) {
    const head = await git(own, ["rev-parse", "--abbrev-ref", "HEAD"], NO_CLOCK);
    if (head.ok && head.stdout === run.worktree_branch) {
      checkouts.push({ path: own, temporary: false });
    }
  }
  let aux: string | null = null;
  try {
    aux = auxWorktreePath(repoRoot, `resolve-${short(run.id)}`);
  } catch {
    // The store is not a real directory inside the mount any more, so there is
    // no aux checkout this app could have made there.
  }
  if (aux && auxCheckoutLeft(aux, run.id)) checkouts.push({ path: aux, temporary: true });

  await Promise.all(checkouts.map((checkout) => closeInterruptedMerge(repoRoot, run.id, checkout)));
}

/**
 * Whether something other than a symbolic link stands at a resolution's aux
 * path, for the boot cleanup to close; a link there is unlinked instead.
 *
 * A link is not a checkout this app made, and closing it as one would put
 * `merge --abort` and `worktree remove --force` through it — the second
 * deletes whichever checkout it points at (see `resolveCheckout`). Unlinked, as
 * the next resolution would unlink it, with its target left alone. One `lstat`
 * decides both, so nothing is put to git on a reading of the path taken before
 * it. Reported rather than thrown: this runs at boot beside reconcilers that
 * must still run.
 */
function auxCheckoutLeft(aux: string, runId: string): boolean {
  const where = `${aux}, where a conflict resolution of run ${short(runId)} would have its checkout`;
  try {
    const leaf = fs.lstatSync(aux, { throwIfNoEntry: false });
    if (!leaf?.isSymbolicLink()) return leaf !== undefined;
    fs.rmSync(aux);
  } catch (err) {
    console.error(
      `[usagefoundry] Could not read or remove ${where}, so it was left alone: ${(err as Error).message}`,
    );
    return false;
  }
  console.warn(`[usagefoundry] Removed a symbolic link at ${where}. Nothing it points at was touched.`);
  return false;
}

/** `merge --abort` where a merge is open, then the aux checkout removed. */
async function closeInterruptedMerge(
  repoRoot: string,
  runId: string,
  checkout: ResolveCheckout,
): Promise<void> {
  const open = await mergeHeadIn(checkout.path);
  // Both were proved before the reads awaited, and both writes below act on
  // what a link planted meanwhile points at.
  const moved = resolutionPathMoved(repoRoot, checkout.path);
  if (moved) {
    console.error(
      `[usagefoundry] ${moved}, so the merge a conflict resolution of run ${short(runId)} may have ` +
        "left open there was not rolled back, it was not removed, and no git was run through it.",
    );
    return;
  }
  if (open === true) {
    // Asked again by `git()` before each child it spawns for the abort, the
    // probe's included: a link planted as one probe step exited had the steps
    // after it run in the link's target.
    const aborting = askingBeforeEachChild(() => resolutionPathMoved(repoRoot, checkout.path));
    const abort = await git(checkout.path, ["merge", "--abort"], { ...NO_CLOCK, stands: aborting.stands });
    if (abort.ok) {
      console.warn(
        `[usagefoundry] Rolled back the merge a conflict resolution of run ${short(runId)} ` +
          `left open in ${checkout.path} when the server stopped.`,
      );
    } else {
      console.error(
        `[usagefoundry] Could not roll back the merge a conflict resolution of run ` +
          `${short(runId)} left open in ${checkout.path}: ` +
          `${aborting.refusal() ?? (gitFailureLine(abort.stderr) || "unknown error")}. ` +
          "Commit refuses it until `git merge --abort` is run there.",
      );
    }
  } else if (open === null && !checkout.temporary) {
    console.error(
      `[usagefoundry] Could not tell whether ${checkout.path} still has a conflict ` +
        `resolution's merge open for run ${short(runId)}; Commit refuses it until its ` +
        "state can be read.",
    );
  }
  const kept = await discardCheckout(repoRoot, checkout);
  if (kept) console.error(`[usagefoundry] Run ${short(runId)}'s interrupted conflict resolution: ${kept}`);
}

/** What a resolution actually did, as a diff. */
export interface ResolutionChange {
  /** The merge commit it made on the run's branch. */
  commit: string;
  files: DiffFile[];
  /** Files listed without a patch, for the budget or for a failed read. */
  omittedPatches: number;
  /** Why no file has a patch when git could not give them. */
  patchFailure: string | null;
}

/**
 * The change a completed resolution made to the files it was given.
 *
 * The agent's answer says what it kept and why; this says what is on the
 * branch. It is taken against the merge commit's **first** parent — the branch
 * as it stood before the target arrived — so each file reads as "how this ended
 * up, against what the run had committed", which is the question an operator
 * about to land it is actually asking.
 *
 * Restricted to the recorded conflicted paths. The rest of the merge is
 * whatever git reconciled by itself, and folding it in here would present it as
 * something a model decided.
 */
export async function resolutionChange(
  row: ReviewRow,
): Promise<ResolutionChange | null> {
  if (row.kind !== "resolve" || row.status !== "completed" || !row.resolved_commit) {
    return null;
  }
  const paths = reviewPaths(row);
  if (paths.length === 0) return null;

  const run = getRun(row.run_id);
  const repoRoot = run?.repo_root ? repoPathFor(run.repo_root) : null;
  if (!repoRoot) return null;

  const diff = await commitDiff(repoRoot, row.resolved_commit, paths);
  return diff && { commit: row.resolved_commit, ...diff };
}

function readIfPossible(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Why editing a conflicted path's text cannot settle it, or null when it can.
 *
 * `stages` is what `ls-files -u` recorded for it straight after the merge — 1
 * the base, 2 the branch, 3 the target, since the target is merged into the
 * branch — and `text` the working file then, before anyone edited it. Only a
 * path both sides have and git wrote markers into is one where "no marker
 * left" means somebody decided it.
 *
 * Exported for its test. Nothing outside this file calls it.
 */
export function unsettleableByEditing(
  file: { stages: ReadonlySet<number>; text: string | null },
  branch: string,
  target: string,
): string | null {
  const ours = file.stages.has(2);
  const theirs = file.stages.has(3);
  // Ahead of the marker test: the surviving version may hold marker-shaped
  // lines of its own, and no edit to it decides anything about a side that has
  // no version at all.
  if (ours && !theirs) return `${target} has no version of it to merge with ${branch}'s`;
  if (theirs && !ours) return `${branch} has no version of it to merge with ${target}'s`;
  if (!ours || file.text === null || !hasConflictMarkers(file.text)) {
    return "git could not merge it as text";
  }
  return null;
}

/** How many marker-less paths a refusal names before it counts the rest. */
const MARKERLESS_NAMED = 3;

/**
 * Why a resolution must not be started on this merge's conflicts, or null.
 *
 * Read before anything is staged: `git add` clears the unmerged entries this
 * reads, which is why the `ls-files -u` check after it in `after` cannot see
 * these cases. Refused whole rather than resolving the rest, because the merge
 * commits only once every path is settled, and refused before the spawn
 * because a resolver handed one of these is paid to do nothing.
 */
async function markerlessRefusal(
  checkoutPath: string,
  conflicted: readonly string[],
  branch: string,
  target: string,
  mergeOutput: string,
): Promise<string | null> {
  const unmerged = await git(checkoutPath, ["ls-files", "-u", "-z"], { ...NO_CLOCK, trim: false });
  if (!unmerged.ok) {
    return (
      "No resolution was started: which conflicts git left could not be read " +
      `(${gitFailureLine(unmerged.stderr) || "unknown error"}).`
    );
  }
  const stages = unmergedStages(unmerged.stdout);
  const refused = conflicted.flatMap((file) => {
    const why = unsettleableByEditing(
      { stages: stages.get(file) ?? new Set(), text: readIfPossible(path.join(checkoutPath, file)) },
      branch,
      target,
    );
    return why ? [{ file, why }] : [];
  });
  if (refused.length === 0) return null;

  const named = refused.slice(0, MARKERLESS_NAMED).map(({ file, why }) => {
    const said = gitLinesAbout(mergeOutput, file);
    return `${file}: ${why}${said.length > 0 ? ` (${said.map((line) => `"${line}"`).join(", ")})` : ""}.`;
  });
  const rest = refused.length - named.length;
  return [
    "No resolution was started, and nothing was spent: a resolution can only take conflict",
    `markers out of text, and git left none in ${refused.length} file${refused.length === 1 ? "" : "s"}.`,
    ...named,
    ...(rest > 0 ? [`And ${rest} more.`] : []),
    `Merge ${target} into ${branch} by hand to decide ${refused.length === 1 ? "it" : "them"}.`,
  ].join(" ");
}

/** The index stages `ls-files -u -z` recorded for each unmerged path. */
function unmergedStages(output: string): Map<string, Set<number>> {
  const stages = new Map<string, Set<number>>();
  for (const record of output.split("\0")) {
    const match = /^\d+ [0-9a-f]+ ([123])\t(.+)$/s.exec(record);
    if (match) stages.set(match[2], (stages.get(match[2]) ?? new Set()).add(Number(match[1])));
  }
  return stages;
}

/**
 * git's own lines about `file` in a merge's output.
 *
 * Annotation only, never what decides: what is refused comes from the stage
 * records, for the reason `parseMergeTree` trusts those over the messages.
 */
function gitLinesAbout(output: string, file: string): string[] {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = new RegExp(`(^|\\s)${escaped}($|[\\s.,)])`);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(CONFLICT|warning:)/.test(line) && names.test(line));
}

/**
 * `verify` is the tool patterns this invocation was actually granted, so the
 * prompt cannot promise a command the argv did not allow. It is also the whole
 * of what the argv grants a command to: `assistAllowedTools` adds the search
 * tools and none of the stacks' grants, which is what keeps "nothing else"
 * true. Naming them rather
 * than saying "run the tests" is what keeps the two in step: an agent told to
 * verify and then refused reports the refusal as a finding about the merge,
 * which is how nineteen resolutions came to carry a limitation in their report
 * text instead of a result.
 *
 * "Each one contains conflict markers" is true only because `markerlessRefusal`
 * turns away every conflict git left none in before this is written. Handing
 * one here would tell the agent to look for markers that are not there, and
 * have `after` accept the file it could not change.
 */
function resolvePrompt(
  branch: string,
  target: string,
  files: string[],
  verify: readonly string[] = [],
  /** Where the merge was measured from, when that was a squash (`openMergePastSquash`). */
  squashedAt: string | null = null,
): string {
  return [
    `You are resolving a git merge conflict in an isolated checkout. \`${target}\` has just been`,
    `merged into \`${branch}\` and git could not reconcile these files:`,
    "",
    ...files.map((f) => `  ${f}`),
    "",
    // The markers carry `merge-tree`'s labels, which are the ids of the commits
    // `overBase` made, so they say nothing about which side is which.
    ...(squashedAt
      ? [
          `The merge was measured from ${squashedAt.slice(0, 8)}, where \`${branch}\` was last squashed`,
          `into \`${target}\`, so the markers are labelled with commit ids rather than branch names.`,
          `The side opened by <<<<<<< is \`${branch}\`'s, and the side closed by >>>>>>> is`,
          `\`${target}\`'s.`,
          "",
        ]
      : []),
    "Each one contains conflict markers (<<<<<<<, =======, >>>>>>>). Edit every one of them so",
    "that the result keeps the intent of *both* sides — the branch's change and the change that",
    "arrived from the other branch — and remove every marker. Read the surrounding code first;",
    "picking one side wholesale is almost always wrong.",
    "",
    "Rules:",
    "- Edit only the files listed above. Do not touch anything else.",
    "- Do not run git. Do not commit or stage anything: that is done for you once your work has",
    "  been checked, and a merge with a marker left in it is rejected.",
    "- If two changes genuinely cannot both stand, keep the one from the branch being merged in",
    `  (\`${target}\`) and say so in your answer.`,
    ...(verify.length
      ? [
          `- You may run these, and nothing else: ${verify.join(", ")}. Run them once the markers`,
          "  are gone and say what they printed. If one fails, fix the resolution rather than the",
          "  code around it — a failure here is almost always a merge you got wrong.",
        ]
      : [
          "- You cannot run commands in this checkout, so do not try: judge the result by reading it.",
          "  Say plainly in your answer what you could not check rather than treating it as a defect.",
        ]),
    "",
    "When you are done, reply with one short paragraph per file saying what you kept and why.",
  ].join("\n");
}

/** Longest commit message accepted. A subject is a sentence, not a file. */
const MAX_COMMIT_MESSAGE = 1_000;

/**
 * `runVerify` in the run's own checkout, with that checkout kept out of
 * `allocateSlotPath` until the command returns.
 *
 * The run being landed is terminal, so nothing else keeps its slot from a run
 * started in the same repository during the check — which would `checkout -b`
 * its own branch underneath the command, and have the command's writes land in
 * its tree. Refused rather than run when a run already holds the slot: one can
 * have been given it after `verifyTreeVerdict` read the branch and before its
 * `checkout -b`, and the check would then run in a tree about to change hands.
 *
 * A pass also proves the branch still points at the commit the command ran
 * against, and hands that SHA on as `commit`. The hold does not keep commits
 * off the branch: a continuation of this run adopts the slot in
 * `planWorkspace` without going through `allocateSlotPath`, and the card's
 * Commit button writes into it, either of which can move the branch while the
 * command runs — and a land that merged, or a delivery that pushed, the branch
 * by name then took commits the check never saw. Comparing the ref rather than
 * refusing continuations covers every writer, including one this file does not
 * know about; the exits act on `commit` and never on a later read of the ref.
 */
async function verifyInSlot(
  slot: string,
  branch: string,
  command: string,
  asker: VerifyAsker,
  signal?: AbortSignal,
): Promise<VerifyOutcome> {
  const release = holdSlot(slot);
  if (!release) {
    // A borrowed slot is refused its own sentence: it is not a run that has the
    // checkout, and "a later run" would send the operator looking for one.
    if (isSlotBorrowed(slot)) {
      return notRun(
        `A verify command is configured, but a review block is running its own check in ` +
          `${slot} and has switched it to another branch, so there is nowhere to run ` +
          `the check against ${branch} just now.` +
          verifyRefusalEnd(
            asker,
            (exit) => `Nothing was ${EXIT_WORDS[exit].done}. Try again once that check has finished.`,
          ),
      );
    }
    return notRun(
      `A verify command is configured, but a later run has just been given ` +
        `${slot}, where ${branch} is checked ` +
        `out, so there is nowhere to run the check against this work.` +
        verifyRefusalEnd(
          asker,
          () => "Nothing was landed. Clear the command in Settings to land without a check.",
        ),
    );
  }
  try {
    return await verifyHeldSlot(slot, branch, command, asker, signal);
  } finally {
    release();
  }
}

/** A check that did not run, which is a refusal and never a pass. */
function notRun(reason: string): VerifyOutcome {
  return { ran: false, passed: false, reason, ending: "", tail: "" };
}

/**
 * The refusal for a check whose slot has stopped standing, or null while it
 * stands: `slotState` proved it once, ahead of git reads and a command that
 * runs for up to `VERIFY_TIMEOUT_MS`, and whatever can write the store can put
 * a link there in any of them. Through one, the command is started in, and
 * every read after it answers for, the checkout the link points at.
 *
 * Asked with nothing awaited between it and the child it guards. Each call
 * site names its own consequence, because what an operator has to know is
 * whether the command ran at all.
 */
function slotLinkedRefusal(slot: string, asker: VerifyAsker, consequence: string): VerifyOutcome | null {
  if (isSlotDirectory(slot)) return null;
  return notRun(
    `${slot} is no longer a directory standing at that path inside a workspace mount (a symbolic link ` +
      `there or above it is not), so ${consequence}.` +
      verifyRefusalEnd(asker, (exit) => `Nothing was ${EXIT_WORDS[exit].done}.`),
  );
}

/**
 * `verifyInSlot` from the hold onward: the command run in a slot the caller has
 * already taken with `holdSlot` or `borrowSlot`, and the branch proved not to
 * have moved under it.
 */
async function verifyHeldSlot(
  slot: string,
  branch: string,
  command: string,
  asker: VerifyAsker,
  signal?: AbortSignal,
): Promise<VerifyOutcome> {
  // HEAD rather than the branch: it is what the command's tree is, and
  // `verifyTreeVerdict` proved the slot clean on this branch. If the two had parted
  // since, the comparison below refuses, which is the right answer.
  const checked = await git(slot, ["rev-parse", "--verify", "-q", "HEAD"], NO_CLOCK);
  if (!checked.ok) {
    return notRun(
      `A verify command is configured, but git could not read which commit ` +
        `${slot} holds, so there would be no telling afterwards whether the ` +
        `check saw what ${branch} points at.` +
        verifyRefusalEnd(asker, (exit) => `Nothing was ${EXIT_WORDS[exit].done}.`),
    );
  }
  const linkedBefore = slotLinkedRefusal(slot, asker, `the verify command was not run against ${branch} there`);
  if (linkedBefore) return linkedBefore;
  const verdict = await runVerify(slot, command, { signal });
  if (!verdict.passed) return verdict;
  // The command ran for as long as it ran, so this is asked again before each
  // read of the slot that follows it, not once for them all.
  const afterRun = `what the verify command checked cannot be read back as what ${branch} points at`;
  const linkedAfter = slotLinkedRefusal(slot, asker, afterRun);
  if (linkedAfter) return linkedAfter;
  const tip = await git(slot, ["rev-parse", "--verify", "-q", branch], NO_CLOCK);
  if (!tip.ok || tip.stdout !== checked.stdout) {
    return notRun(
      `${branch} moved while the verify command ran — it was checked at ` +
        `${checked.stdout.slice(0, 8)} and now points at ` +
        `${tip.ok ? tip.stdout.slice(0, 8) : "nothing git can read"} — so what ` +
        `passed is not what would leave.` +
        verifyRefusalEnd(
          asker,
          (exit) =>
            `Nothing was ${EXIT_WORDS[exit].done}. Try again once nothing is committing to it.`,
        ),
    );
  }
  const linkedAfterTip = slotLinkedRefusal(slot, asker, afterRun);
  if (linkedAfterTip) return linkedAfterTip;
  const written = await writtenDuringCheck(slot, branch, asker);
  return written ?? { ...verdict, commit: checked.stdout };
}

/**
 * The refusal for a check that exited 0 in a tree something else wrote to, or
 * null when the slot is as the command found it.
 *
 * The tip comparison above cannot see a writer that has not committed: an open
 * merge and an edited tracked file both leave the branch's ref where it was,
 * while the command read a tree that was part one thing and part another. The
 * slot was proved clean before the command, so either of these afterwards is a
 * writer the hold did not keep out. Untracked and ignored files are not looked
 * at — build output and caches are what a command writes — and a command that
 * itself rewrites a tracked file is refused here too, because from the slot
 * that is the same picture; its output belongs in an ignored path.
 */
async function writtenDuringCheck(
  slot: string,
  branch: string,
  asker: VerifyAsker,
): Promise<VerifyOutcome | null> {
  const [status, merging] = await Promise.all([
    git(slot, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false }),
    mergeHeadIn(slot),
  ]);
  const end = verifyRefusalEnd(
    asker,
    (exit) => `Nothing was ${EXIT_WORDS[exit].done}. Try again once nothing else is writing to it.`,
  );
  if (!status.ok || merging === null) {
    return notRun(
      `The verify command passed, but git could not read what ${slot} holds afterwards ` +
        `(${gitFailureLine(status.stderr) || "unknown error"}), so there is no telling whether ` +
        `the check saw what ${branch} points at.${end}`,
    );
  }
  if (merging) {
    return notRun(
      `A merge was opened in ${slot} while the verify command ran, so what it checked is not ` +
        `what ${branch} points at.${end}`,
    );
  }
  const dirt = parseStatusZ(status.stdout)
    .filter((file) => file.code !== "??")
    .map((file) => file.path);
  if (dirt.length > 0) {
    const rest = dirt.length - DIRT_NAMED;
    return notRun(
      `${slot} has uncommitted changes to ${dirt.slice(0, DIRT_NAMED).join(", ")}` +
        `${rest > 0 ? ` and ${rest} more` : ""} after the verify command ran, so what it checked ` +
        `is not what ${branch} points at.${end}`,
    );
  }
  return null;
}

/**
 * What a verify command came to, or that it could not start yet.
 *
 * `busy` is a review block's alone: another verify command is running in the
 * checkout this one has to switch, which ends within `VERIFY_TIMEOUT_MS` and
 * says nothing about the branch, so the block asks again rather than setting the
 * branch aside over it. A press is not a loop, and Land and Deliver refuse in a
 * sentence instead.
 */
export type ReviewVerifyOutcome = VerifyOutcome & { busy?: true };

/** A review block's command against one run's branch. See `verifyRunBranch`. */
export async function verifyBranchForReview(
  run: RunRow,
  command: string,
): Promise<ReviewVerifyOutcome> {
  return verifyRunBranch(run, command, "review");
}

/**
 * The verify command against one run's branch, in that run's own checkout, for
 * Land, Deliver and a review block alike: `verifyTreeVerdict` to find it, then
 * `verifyInSlot` to run it.
 *
 * One function and not a copy for each, because it decides what the command
 * sees — the run's tree rather than the operator's, a clean one, on this
 * branch, with the slot kept from a later run until the command returns and
 * the branch proved not to have moved under it — and a second reading of any of
 * that would check one tree and hand on another. The asker words the refusals:
 * a review block's note already says the branch was set aside. The command is
 * the caller's, and a block's is never `landVerifyCommand`.
 *
 * A slot a later run has taken over is switched back to this run's branch for
 * the command and then restored (`verifyOnSwitchedSlot`), for all three. The
 * block judges after every branch has finished, so with more runs than
 * `maxConcurrentRuns` the later ones have reused the earlier ones' slots; and
 * any isolated run started in the repository after a run finishes takes its
 * clean slot, so a branch Land or Deliver was pressed on met the same wall.
 * `landState` asks the same question at every poll (`verifyGateOf`), so the
 * card and the press agree on what they would do.
 */
async function verifyRunBranch(
  run: RunRow,
  command: string,
  asker: VerifyAsker,
  signal?: AbortSignal,
): Promise<ReviewVerifyOutcome> {
  const slot = await slotState(run);
  const tree = verifyTreeIn(run, slot, asker);
  if (tree.ok) {
    // Asked in the turn that `verifyInSlot` takes its hold: `holdSlot` refuses
    // a borrowed slot too, but with the sentence Land and Deliver are given.
    if (asker === "review" && isSlotBorrowed(tree.path)) return busyOutcome(tree.path);
    // `verifyTreeVerdict` refuses a run with no branch, so the name is there.
    return verifyInSlot(tree.path, run.worktree_branch!, command, asker, signal);
  }
  const taken = takenOverBy(run, slot);
  if (!taken) return notRun(tree.reason);
  return verifyOnSwitchedSlot(run, taken, command, asker, signal);
}

function busyOutcome(slot: string): ReviewVerifyOutcome {
  return {
    ...notRun(`another verify command is running in ${slot}`),
    busy: true,
  };
}

/**
 * Run a verify command on a branch whose checkout a later run reused: switch
 * the checkout to the branch, run it as `verifyInSlot` would, and put the later
 * run's branch back.
 *
 * What `ensureWorktree` does for a new run, for the same reason. A checkout is
 * reusable when `git status` is clean, and that ignores gitignored files, so
 * `node_modules` and build output are still there for `npm test` — which a
 * worktree cut from bare git would not have, and is why Land cuts none.
 *
 * Refused, with the original sentence and why nothing was switched, whenever it
 * would not be safe: a run is working in the checkout, it holds anything
 * uncommitted or a merge, or the branch is gone or checked out somewhere else.
 * Only a running verify command is waited for, and only by a review block,
 * because it ends on its own. Nothing here ever approves a branch that was not
 * run.
 *
 * The slot is `borrowSlot`'s for the whole of it, exclusive, so nothing starts a
 * run in it, hands it to a continuation or opens a second check in it, and
 * `holdSlot` refuses a check that read it before the switch. It is read again
 * under that hold, since the first read was taken without one. The switch back
 * is made before this returns, so a Land has the checkout as it found it before
 * anything is merged.
 */
async function verifyOnSwitchedSlot(
  run: RunRow,
  taken: TakenOverSlot,
  command: string,
  asker: VerifyAsker,
  signal?: AbortSignal,
): Promise<ReviewVerifyOutcome> {
  const borrow = borrowSlot(taken.path);
  if (!borrow.ok) {
    if (borrow.holder === "check" && asker === "review") return busyOutcome(taken.path);
    return notRun(unswitchedReason(taken, HELD_WHY[borrow.holder], asker));
  }
  try {
    const held = await slotState(run);
    const tree = verifyTreeIn(run, held, asker);
    if (tree.ok) return await verifyHeldSlot(tree.path, taken.branch, command, asker, signal);
    const still = takenOverBy(run, held);
    if (!still) return notRun(tree.reason);
    return await runOnSwitchedBranch(still, command, asker, signal);
  } finally {
    borrow.release();
  }
}

/**
 * git's reason for a refused `checkout` in one line. Under `--no-overwrite-ignore`
 * the first line of that refusal names no path, so the ones it lists beneath
 * are added: status read the slot as clean, so they can only be files git
 * ignores there.
 */
function checkoutRefusalLine(stderr: string): string {
  const first = stderr.split("\n")[0] || "unknown error";
  const inTheWay = untrackedInTheWay(stderr);
  return inTheWay.length === 0 ? first : inTheWayLine(first, inTheWay);
}

/**
 * Why a borrowed slot is not switched, or not switched back, once
 * `isSlotDirectory` turns it down: one clause for both, so they cannot drift.
 */
const SLOT_LINKED_WHY =
  "the checkout is no longer a directory standing at its own path inside a workspace mount";

/** The switch, the command and the switch back, in a slot already borrowed. */
async function runOnSwitchedBranch(
  taken: TakenOverSlot,
  command: string,
  asker: VerifyAsker,
  signal?: AbortSignal,
): Promise<VerifyOutcome> {
  const { path: slot, branch, holds } = taken;
  const blocker = await switchBlocker(taken);
  if (blocker) return notRun(unswitchedReason(taken, blocker, asker));
  // `slotState` proved the slot ahead of `switchBlocker`'s reads, each a child
  // of its own: a link planted while they ran would have the `checkout` below
  // switch the far checkout's branch, and the command then run there. `git()`
  // asks again before every child it spawns for the `checkout`, the probe's
  // included, since a link planted as one probe step exited had the steps after
  // it run in the link's target.
  const switching = askingBeforeEachChild(() => (isSlotDirectory(slot) ? null : SLOT_LINKED_WHY));

  // `--no-overwrite-ignore` because git's default replaces an ignored file, and
  // a seeded `.env` or `local.settings.json` the later run holds at a path this
  // branch tracks would be overwritten here and deleted by the switch back. The
  // blocker above has already looked for the ones at a path the branch adds; this
  // is what refuses one written since that read, or one it did not name.
  const switched = await git(slot, ["checkout", "-q", "--no-overwrite-ignore", branch, "--"], {
    ...NO_CLOCK,
    stands: switching.stands,
  });
  if (!switched.ok) {
    // A refusal by the ask ran no `checkout`, so it is not told as one git refused.
    const why = switching.refusal() ?? `git would not switch it: ${checkoutRefusalLine(switched.stderr)}`;
    return notRun(unswitchedReason(taken, why, asker));
  }
  try {
    return await verifyHeldSlot(slot, branch, command, asker, signal);
  } finally {
    await switchBack(slot, branch, holds);
  }
}

/**
 * Put a borrowed slot back on the branch it held, if nothing says otherwise.
 *
 * Best effort and never a verdict: the branch has been judged, and a slot left
 * on it is a clean checkout like any other, reusable by `allocateSlotPath`. What
 * it costs is the later run's own view, which reads as taken over until it is
 * switched back — or until that run's own Land or Deliver switches it, which it
 * now can. Left alone when HEAD has moved off the branch (not ours to
 * undo) and when the command left uncommitted paths, which a switch would carry
 * onto the later run's branch for its Commit button to offer.
 */
async function switchBack(slot: string, branch: string, holds: string): Promise<void> {
  const left = (why: string) =>
    console.warn(`A verify command left ${slot} on ${branch} rather than ${holds}: ${why}.`);
  // Asked before each of the three, because this runs after the whole command
  // and a link planted at the slot since would have the `checkout` below switch
  // the far checkout's branch rather than this one's. The `checkout`'s is
  // `git()`'s `stands`, which also asks before each of the probe's children.
  if (!isSlotDirectory(slot)) return left(SLOT_LINKED_WHY);
  const head = await headBranchOf(slot, NO_CLOCK);
  if (head.branch !== branch) return left("its HEAD was moved while the command ran");
  if (!isSlotDirectory(slot)) return left(SLOT_LINKED_WHY);
  const status = await git(slot, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false });
  if (!status.ok || status.stdout !== "") {
    return left("the command left uncommitted paths in it, or git could not read them");
  }
  const switching = askingBeforeEachChild(() => (isSlotDirectory(slot) ? null : SLOT_LINKED_WHY));
  const back = await git(slot, ["checkout", "-q", "--no-overwrite-ignore", holds, "--"], {
    ...NO_CLOCK,
    stands: switching.stands,
  });
  const refused = switching.refusal();
  if (refused) return left(refused);
  if (!back.ok) left(`git would not switch it back: ${checkoutRefusalLine(back.stderr)}`);
}

/**
 * Why this app will not make a commit in that checkout, or null when it will.
 *
 * Pure and separated for the reason `landRefusal` is: it decides whether to
 * write, and the expensive way to be wrong is not refusing — it is committing
 * a slot's contents onto the wrong branch after a later run took that slot
 * over, which produces a commit nobody made against work nobody wrote.
 */
export function commitRefusal(s: {
  runStatus: RunRow["status"];
  isolated: boolean;
  /** The branch recorded for this run. */
  branch: string | null;
  /** The branch its checkout holds now — not necessarily the same one. */
  checkedOutBranch: string | null;
  /** That checkout is part-way through a rebase or bisect of `branch`. */
  operation: BranchInOperation["operation"] | null;
  /** That checkout is there and on no branch. See `SlotState`. */
  detached: boolean;
  /** That checkout is on no branch because a later run was given it. See `SlotState`. */
  detachedByLaterRun: boolean;
  readable: boolean;
  /** Every uncommitted path in that checkout, with git's status letters. */
  pending: readonly Pick<PendingChange, "path" | "code">[];
  /** `MERGE_HEAD` exists in that checkout. */
  mergeInProgress: boolean;
  /**
   * A conflict resolution holds this run's branch: being set up, or its agent
   * working. See `resolutionHolds`.
   */
  resolutionRunning: boolean;
  message: string;
}): string | null {
  if (!s.isolated) {
    return "This run worked directly in your own checkout, so committing there is yours to do.";
  }
  if (!s.branch) return "This run has no branch of its own.";

  if (
    s.runStatus === "running" ||
    s.runStatus === "queued" ||
    s.runStatus === "paused" ||
    s.runStatus === "waiting-for-stack"
  ) {
    return (
      "This run is still active. It can write to that checkout at any moment, so a " +
      "commit now would catch a change half-written."
    );
  }
  // The run is terminal, and the resolution's agent is the one writing. Its
  // merge is open in that checkout with the conflicted files still marked, so
  // `add -A` and a commit would put the markers on the branch as a merge commit,
  // which then lands as a fast-forward, and its `after` would find no merge
  // left to finish or roll back.
  if (s.resolutionRunning) {
    return (
      `Claude is resolving a conflict on ${s.branch}, and its merge is half-done in ` +
      "that checkout. A commit now would put the conflict markers on the branch. " +
      "Wait for the resolution to finish."
    );
  }

  // Ahead of the missing branch below, which is only missing because the
  // operation detached HEAD: the checkout is still there, and still this run's.
  if (s.operation) {
    return (
      `That checkout is part-way through a ${s.operation} of ${s.branch}, which leaves it ` +
      `on no branch, so there is nothing to commit to. Run \`${OPERATION_ENDED_BY[s.operation]}\` ` +
      "there, or finish it, and commit again."
    );
  }
  // Nor a plain `git checkout <commit>`: still standing there, and a commit in
  // it would be on no branch.
  if (s.detached) {
    return (
      `That checkout is on a detached HEAD rather than on ${s.branch}, so a commit there would ` +
      `be on no branch. Switch it back to ${s.branch} there and commit again.`
    );
  }
  // Not the run's to switch: the HEAD in it is another run's, and whatever is
  // uncommitted there is that run's too.
  if (s.detachedByLaterRun) {
    return (
      `That checkout slot now belongs to a later run, which has it on a detached HEAD, not ` +
      `${s.branch} — whatever is uncommitted in it belongs to that run.`
    );
  }
  if (!s.checkedOutBranch) {
    return (
      `The checkout this run worked in is gone. Its commits are still on ${s.branch}; ` +
      "anything it had not committed is not."
    );
  }
  if (s.checkedOutBranch !== s.branch) {
    return (
      `That checkout slot now holds ${s.checkedOutBranch}, not ${s.branch} — whatever is ` +
      "uncommitted in it belongs to another run."
    );
  }
  if (!s.readable) {
    return "Could not read that checkout's status, so nothing is offered. Check it by hand.";
  }
  // The same half-done merge with nobody finishing it: a resolution cut off by
  // a restart, or by anything else that kept its `after` from running. Refused
  // on either sign, because each is enough: a merge whose files were all
  // staged still has a `MERGE_HEAD` and no unmerged path, and `git add` marks a
  // file resolved whatever is still in it.
  const unmerged = s.pending.filter((p) => isUnmerged(p.code)).map((p) => p.path);
  if (s.mergeInProgress || unmerged.length > 0) {
    const rest = unmerged.length - DIRT_NAMED;
    const named =
      unmerged.length > 0
        ? ` ${unmerged.slice(0, DIRT_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""} ` +
          `${unmerged.length === 1 ? "is" : "are"} still unmerged.`
        : "";
    return (
      "That checkout is in the middle of a merge, which is what a conflict resolution " +
      `leaves when it is cut off before it can finish or roll back.${named} Committing ` +
      `it would put a half-done merge on ${s.branch}, conflict markers included. Run ` +
      "`git merge --abort` in that checkout, then resolve again."
    );
  }
  if (s.pending.length === 0) return "There is nothing uncommitted in that checkout.";

  const message = s.message.trim();
  if (message === "") return "A commit message is required.";
  if (message.length > MAX_COMMIT_MESSAGE) {
    return `That message is ${message.length} characters; ${MAX_COMMIT_MESSAGE} is the most this takes.`;
  }
  return null;
}

/**
 * Commit everything uncommitted in the run's checkout, onto the run's branch.
 *
 * `add -A` rather than the listed paths: gitignored files stay ignored, so what
 * this stages is exactly what the status above listed, and a file the agent
 * created between the page load and the click is part of the same work rather
 * than a leftover for the next run to trip over. Nothing is written to the
 * operator's own tree at any point — the branch is what moves.
 */
export async function commitPending(
  runId: string,
  message?: string,
): Promise<LandOutcome> {
  const run = getRun(runId);
  if (!run) return { ok: false, reason: "No such run." };

  const slot = await slotState(run);
  // Absent is "use the task", which is what the inventory's one-click commit
  // sends. A message that *was* given and is blank is refused below rather than
  // quietly replaced — the operator cleared it, and a commit subject they did
  // not write is not a repair for that.
  const resolved = message === undefined ? taskSubject(run) : message;

  const refusal = commitRefusal({
    runStatus: run.status,
    isolated: run.isolation === "worktree",
    branch: run.worktree_branch,
    checkedOutBranch: slot.checkedOutBranch,
    operation: slot.operation,
    detached: slot.detached,
    detachedByLaterRun: slot.detachedByLaterRun,
    readable: slot.readable,
    pending: slot.files,
    mergeInProgress: slot.mergeInProgress,
    // Read after the slot, so a resolution that began while it was being read
    // is still seen.
    resolutionRunning: resolutionHolds(run),
    message: resolved,
  });
  if (refusal) return { ok: false, reason: refusal };

  const dir = slot.path!;

  // The status proves the slot still holds this run's branch; this proves
  // nobody is about to start writing in it. A run records its slot when it is
  // created, so a queued one owns the path before `ensureWorktree` has switched
  // the branch over — and the check above would not see it yet.
  const holder = activeRuns().find((r) => r.worktree_path === dir);
  if (holder) {
    return {
      ok: false,
      reason: `Run ${holder.id.slice(0, 8)} has that checkout. Wait for it to finish.`,
    };
  }

  // Taken in the turn that asked `resolutionHolds` above, and held until the
  // commit is made. Reading it once was not enough: a resolution entering
  // during `add -A` found a slot whose pending work was untracked only, which
  // `resolveCheckout` lets through, and opened its merge in it — and the
  // `add -A` then staged the conflicted files, markers and all. So a
  // resolution is refused for as long as this holds, and so is `reopenRun`.
  // Only a second Commit or a Purge can be holding it here, since a
  // resolution's claim was refused above in this same turn.
  const writer = claimCheckout(run, "commit");
  if (writer === "purge") {
    return {
      ok: false,
      reason: "This run's branch is being purged right now, together with that checkout. Nothing was committed.",
    };
  }
  if (writer) {
    return { ok: false, reason: "A commit from that checkout is already being made." };
  }
  try {
    return await commitClaimedSlot(run, dir, resolved, slot.files.length);
  } finally {
    releaseCheckout(run);
  }
}

/** The body of `commitPending`, bracketed by its claim on the checkout. */
async function commitClaimedSlot(
  run: RunRow,
  dir: string,
  message: string,
  count: number,
): Promise<LandOutcome> {
  const runId = run.id;
  const branch = run.worktree_branch!;

  // `slotState` proved the slot before its awaited reads, and the claim this
  // runs under keeps only this app's other doors out: a chat turn or a run
  // with isolation off on the mount root can still put a link here. Through
  // one, `add -A` stages the far checkout's whole tree and `commit` puts it on
  // whatever branch that checkout has out. So the slot is asked again with
  // nothing awaited before each of the two writes (board task bb9fb6e1), and by
  // `git()` before each child it spawns for them, the probe's included, since a
  // link planted as one probe step exited had the steps after it run in the
  // link's target (board task `ad20f0a0`).
  const movedBeforeStage = () =>
    isSlotDirectory(dir)
      ? null
      : `The checkout at ${dir} is no longer a directory in the checkout store, ` +
        "so nothing was staged or committed and no git was run through it.";
  const staged = await git(dir, ["add", "-A"], { ...NO_CLOCK, stands: () => movedBeforeStage() === null });
  if (!staged.ok) {
    return {
      ok: false,
      reason:
        movedBeforeStage() ?? `git could not stage the changes: ${staged.stderr.split("\n")[0] || "unknown error"}`,
    };
  }

  const movedBeforeCommit = () =>
    isSlotDirectory(dir)
      ? null
      : `The checkout at ${dir} stopped being a directory in the checkout store once its ` +
        "changes were staged, so nothing was committed and no git was run through it. " +
        "What `git add -A` staged is left staged in the checkout that stood there.";
  const commit = await git(
    dir,
    [
      "commit",
      "-m",
      message.trim(),
      "-m",
      `Committed from UsageFoundry run ${run.id}.`,
      // The uncommitted work is the run's agent's, so the model that wrote it
      // is named. Dreaming's landing commit is this call (`dreamingLanding.ts`)
      // and takes its night from the run's origin.
      ...trailerFlags(runTrailers(run, { withModel: true })),
    ],
    { ...NO_CLOCK, stands: () => movedBeforeCommit() === null },
  );
  if (!commit.ok) {
    // Left staged rather than reset. This app's own git runs with hooks off, so
    // the refusal is git's own — a signing key it cannot reach, a locked index —
    // and re-running is the likely next move; the agent may also have staged
    // part of this itself, and unstaging that would be this app undoing work it
    // did not do.
    return {
      ok: false,
      reason:
        movedBeforeCommit() ??
        `git refused the commit: ${commit.stderr.split("\n")[0] || "unknown error"}. ` +
          `The changes are staged in ${dir}.`,
    };
  }

  const head = await git(dir, ["rev-parse", "--short", "HEAD"], NO_CLOCK);

  // Freeing the slot is half of what this button is for, and admission
  // remembers which slots it found unusable — so say the answer has changed
  // rather than leaving the next run to wait out the memo's window.
  forgetSlotVerdict(dir);

  emitRunEvent({
    runId,
    ts: Date.now(),
    kind: "land",
    payload: { branch, commit: head.ok ? head.stdout : null, files: count },
  });

  return {
    ok: true,
    message:
      `Committed ${count} path${count === 1 ? "" : "s"} to ${branch}` +
      (head.ok ? ` as ${head.stdout}.` : "."),
  };
}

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
 * What one checkout's git directory is part-way through, whichever branch it
 * is on, or null.
 *
 * `operationOn` asks about one branch because every door above starts from a
 * run's branch; `projects.ts` starts from the checkout, so it asks the same
 * files without the name, plus `MERGE_HEAD`, which a merge writes in the same
 * directory and which none of those doors needs to read this way. Read from
 * the files rather than through `rev-parse --verify` so a whole inventory
 * spends no child on it. Throws on anything but absence, for
 * `worktreeMidOperation`'s reason.
 */
export function checkoutOperation(gitDir: string): "merge" | "rebase" | "bisect" | null {
  if (readIfPresent(() => fs.statSync(path.join(gitDir, "MERGE_HEAD"))) !== null) return "merge";
  for (const [file, operation] of BRANCH_IN_OPERATION) {
    if (readIfPresent(() => fs.statSync(path.join(gitDir, file))) !== null) return operation;
  }
  return null;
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

/* ------------------------------------------------------------------ */
/* Purging a branch, landed or not                                     */
/* ------------------------------------------------------------------ */

/**
 * Why a purge is refused, or null when it goes ahead.
 *
 * `deleteBranch` is the careful door: it refuses anything git cannot see as
 * merged, because that refusal is all that stands between a stray click and
 * work that exists nowhere else. This is the deliberate other one — for the
 * attempt that went nowhere, the agent that produced a mess, the slot that is
 * out of circulation because of it — and it destroys committed work on purpose.
 *
 * So the caller has to name the branch it means. That echo is not
 * authentication, and it is not compared against anything from the wire but the
 * row itself: it is what stops a request aimed at one branch from landing on
 * another, and it forces the interface to spell out what is about to go.
 */
export function purgeRefusal(s: {
  runId: string;
  runStatus: RunRow["status"];
  branch: string | null;
  branchExists: boolean;
  confirmBranch: string;
  /** Every run on this branch, oldest first. See `ChainMember`. */
  chain: readonly ChainMember[];
  /** A live pass of a loop that owns it. See `loopStillRepeating`. */
  loopBlock?: { blockName: string; pass: number | null } | null;
  /** A conflict resolution holds the branch. See `resolutionHolds`. */
  resolutionRunning: boolean;
}): string | null {
  if (!s.branch) return "This run has no branch.";
  if (!s.branchExists) return `${s.branch} is already gone.`;
  if (["running", "queued", "paused", "waiting-for-stack"].includes(s.runStatus)) {
    return "This run is still active. Stop it before purging the branch it is working on.";
  }
  // The run is terminal and `activeRuns()` does not see the resolution, whose
  // child is a billed agent editing files in the checkout this would
  // force-remove, and whose `after` would then have nothing to roll back.
  if (s.resolutionRunning) {
    return (
      `Claude is resolving a conflict on ${s.branch}, and purging now would delete ` +
      "the checkout it is editing. Wait for the resolution to finish."
    );
  }
  // "Not an active run" stopped meaning "nobody is using this branch" the day a
  // second run could be told to carry it on. Purging here would destroy the
  // work under a run that has not started yet, and the run would then fail on a
  // missing branch with no trace of who removed it.
  const busy = chainBlocker(s.runId, s.chain);
  if (busy) {
    return (
      `Run ${short(busy.runId)} is ${busy.status} and set to carry this branch on. ` +
      "Stop that run first — purging now would take the branch out from under it."
    );
  }
  if (s.loopBlock) {
    return loopRefusal(
      s.loopBlock,
      "purging now would take the branch out from under the next pass",
    );
  }
  if (s.confirmBranch !== s.branch) {
    return `Purging ${s.branch} has to name it. Nothing was deleted.`;
  }
  return null;
}

/**
 * Delete the branch whatever state it is in, and free the checkout holding it.
 *
 * The commits go, and so does anything uncommitted in its slot — both are
 * counted *before* anything is removed, so the sentence afterwards says what
 * was lost rather than that something was. Nothing here touches the operator's
 * own checkout, and nothing here is recoverable through this app.
 */
export async function purgeBranch(
  runId: string,
  confirmBranch: string,
): Promise<LandOutcome> {
  const run = getRun(runId);
  if (!run?.worktree_branch || !run.repo_root) {
    return { ok: false, reason: "This run has no branch." };
  }

  const repoRoot = repoPathFor(run.repo_root);
  if (!repoRoot) {
    return { ok: false, reason: "This run's repository is no longer inside a workspace mount." };
  }

  const branch = run.worktree_branch;
  const exists = await git(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);

  const chain = branchChain(run);
  const refusal = purgeRefusal({
    runId: run.id,
    runStatus: run.status,
    branch,
    branchExists: exists.ok,
    confirmBranch,
    chain,
    // Always a person, for `deleteBranch`'s reason: purging is a button and
    // nothing else reaches it.
    loopBlock: loopStillRepeating(chain, null),
    resolutionRunning: resolutionHolds(run),
  });
  if (refusal) return { ok: false, reason: refusal };

  // Taken in the turn that asked `resolutionHolds` above, and held until the
  // branch is gone, `commitPending`'s reason: reading it once let a resolution
  // enter during the awaits below, open its merge in the checkout and spawn a
  // billed child there, for `worktree remove --force` to take the checkout out
  // from under it. A resolution's own claim was refused above in this same
  // turn, so only a Commit or a second Purge can be holding it here.
  const writer = claimCheckout(run, "purge");
  if (writer === "commit") {
    return {
      ok: false,
      reason: "A commit is being made in this run's checkout right now. Nothing was deleted.",
    };
  }
  if (writer) return { ok: false, reason: `${branch} is already being purged.` };
  try {
    return await purgeClaimedBranch(run, repoRoot, branch);
  } finally {
    releaseCheckout(run);
  }
}

/** The body of `purgeBranch`, bracketed by its claim on the checkout. */
async function purgeClaimedBranch(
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

/**
 * How many branches the branches page offers a tick box for, and whether that
 * is all of them.
 *
 * The rule is `isQueueableBranch`, the one the page draws its boxes by, applied
 * to the rows `branchInventory` examines — so "ready to land" here is exactly a
 * row the page would let the operator tick, uncounted branches included.
 *
 * One page of the inventory is as much as one poll pays git for
 * (`MAX_INVENTORY`), so `complete` is false whenever branches lie past it and
 * `count` is then a floor: an older unmerged branch is exactly what a
 * newest-first slice misses. The caller has to say so rather than print the
 * number as if it were the whole.
 */
export async function landableBranches(): Promise<{ count: number; complete: boolean }> {
  const inventory = await branchInventory({ light: true });
  return {
    count: inventory.branches.filter(isQueueableBranch).length,
    complete: inventory.notShown === 0,
  };
}


/**
 * Push a run's branch to its checkout's remote and open a pull request on it.
 *
 * The exit `M1` names as missing. Reached from one endpoint on one press and
 * from nowhere in the run loop: an outward-facing action taken by a loop is a
 * different product from one taken by a person, and this app has been careful
 * everywhere else about which of those it is.
 *
 * The push is ordinary and never forced, and it is one of the few git calls
 * this app runs that carry a credential — the rest are `projects.ts`' push of
 * the operator's own branch (an `ls-remote`, then the push) and its fetch,
 * each also a press. `gitEnv()` strips the whole `UF_` namespace, so every
 * other git child reaches a remote unauthenticated — deliberately, for the
 * reason `githubEnv` states — and these hand the token back through `git()`'s
 * `env` option rather than that withholding being loosened for everybody.
 * Nothing new enters the trust boundary: it is the credential an
 * agent's own push already gets, chosen by the same `githubTokenFor` rule off
 * the repository. What is new is that the *app* may use it.
 *
 * The verify gate runs first, and deliberately the same one Land uses: an
 * operator who has said "not unless this passes" has not said anything about
 * which exit the work leaves by. Publishing an unverified branch to a remote
 * other people can see would be a wider version of exactly what they refused.
 */
/**
 * What a Deliver press would do, decided before it is offered.
 *
 * The card's rule is refuse-and-explain rather than show-and-caveat, and every
 * refusal here is one the press would give before touching the remote. Most are
 * *standing* conditions of the install rather than of the press: no GitHub
 * credential for this repository, a remote that is not GitHub, no branch, or a
 * branch that is already the target. All four are decided at boot or by the
 * row, so asking the operator to find out by pressing would be asking them to
 * spend a round trip on an answer this route already has. The other is
 * `unsettledBranchRefusal`: a branch its run, a later link or a live loop pass
 * can still commit to, which lifts when that settles — as does a conflict
 * resolution's hold on it, `resolutionHolds`.
 *
 * `planDelivery` and `deliverHold` decide it, the same two the press asks, so
 * the button and the endpoint cannot disagree about whether delivery is
 * possible or about why it is not. What it does not pre-empt is the verify gate
 * and the push itself, which are about this branch's state now and belong to
 * the press.
 */
export async function deliveryState(
  runId: string,
  // The caller's own reading, when it has one. `landState` is several git
  // children and the route that wants both answers is polled every three
  // seconds while a resolution runs, so taking it twice per request would
  // double that route's git work for a value it already holds.
  known?: Awaited<ReturnType<typeof landState>>,
): Promise<{
  possible: boolean;
  reason: string | null;
  /** `owner/repo`, once it is known to be a GitHub remote. */
  remote: string | null;
  head: string | null;
  base: string | null;
  /** The pull request a previous press opened, if there was one. */
  delivered: { url: string; number: number; at: number } | null;
  /**
   * The branch has commits the newest push to that pull request did not carry.
   * Asked whether or not a press is possible, so a refused card still does not
   * call a moved branch delivered.
   */
  movedSincePush: boolean;
}> {
  const run = getRun(runId);
  const state = run ? (known !== undefined ? known : await landState(runId)) : null;
  const delivered = deliveredPullRequest(runId);
  const movedSincePush = delivered ? await branchMovedSincePush(runId) : false;
  if (!run || !state) {
    return {
      possible: false,
      reason: "This run has no branch to deliver.",
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }

  // Asked here as well as at the press, and in the same order the press asks
  // it, so the card states the refusal the endpoint would give rather than
  // offering a button that is then refused. Not a standing condition like the
  // ones below: it lifts when the run or its chain settles.
  const unsettled = deliverHold({
    runId,
    runStatus: state.runStatus,
    chain: state.chain,
  });
  if (unsettled) {
    return {
      possible: false,
      reason: unsettled,
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }

  // After the settled-run hold and before anything about the install: a branch
  // with a resolution under way is one whose merge commit is about to land on
  // it, so what a press would push is the pre-resolution tip. Lifts when the
  // resolution finishes, like the hold above.
  if (resolutionHolds(run)) {
    return {
      possible: false,
      reason: deliverResolutionRefusal(state.branch),
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }

  const seeded = seededRefusal(await seededForDeliver(run, state), {
    branch: state.branch,
    target: state.target ?? "",
    exit: "deliver",
  });
  if (seeded) {
    return {
      possible: false,
      reason: seeded,
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }

  // A pull request is a request to merge, so a local model's branch waits for
  // the same approval Land does before it is offered one.
  const uncertified = certificationRefusal(state.certification, "deliver");
  if (uncertified) {
    return {
      possible: false,
      reason: uncertified,
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }

  const folder = state.checkout?.path;
  const plan = planDelivery({
    token: githubTokenFor(run.repo_root ?? run.folder).token,
    pushUrls: folder ? await originPushUrls(folder) : [],
    branch: state.branch,
    target: state.target,
  });
  if (!plan.ok) {
    return {
      possible: false,
      reason: plan.reason,
      remote: null,
      head: null,
      base: null,
      delivered,
      movedSincePush,
    };
  }
  return {
    possible: true,
    reason: null,
    remote: `${plan.remote.owner}/${plan.remote.repo}`,
    head: plan.head,
    base: plan.base,
    delivered,
    movedSincePush,
  };
}

/**
 * The pull request a previous delivery opened for this run's **branch**.
 *
 * Read off the `runs.delivered_pr_*` columns rather than the `deliver` event,
 * which is what it used to be read from and is still written beside them for
 * the timeline. The event is evidence with a horizon: `sweepRunEvents` deletes
 * a settled run's events after `eventRetentionDays`, and a card that forgot the
 * pull request offered "Open pull request" again, whose press pushed and was
 * then refused by GitHub's "already exists". A run's row is permanent, which is
 * what `retention.md` says it is for.
 *
 * Keyed on the branch rather than on this run, because a chain's links share
 * one ref and so one pull request: read per run, a pull request opened from
 * one link was invisible on the card of the link that carried the branch on,
 * which offered it again. Newest wins: a branch pushed again after a pull
 * request was closed opens a new one, and the old number is history.
 */
export function deliveredPullRequest(
  runId: string,
): { url: string; number: number; at: number } | null {
  const row = newestDelivery(getRun(runId));
  return row ? { url: row.url, number: row.number, at: row.at } : null;
}

/**
 * `deliveredPullRequest`'s row, with the run that holds it and the tip its
 * newest push carried. Kept off the public shape, which travels to the card.
 */
function newestDelivery(
  run: RunRow | null,
): { runId: string; url: string; number: number; at: number; tip: string | null } | null {
  // No branch, nothing delivered: `deliverRun` refuses a run without one.
  if (!run?.worktree_branch || !run.repo_root) return null;
  const row = db()
    .prepare(
      `SELECT id AS runId, delivered_pr_url AS url, delivered_pr_number AS number,
              delivered_at AS at, delivered_tip AS tip
         FROM runs
        WHERE repo_root = ? AND worktree_branch = ? AND delivered_pr_url IS NOT NULL
        ORDER BY delivered_at DESC
        LIMIT 1`,
    )
    .get(run.repo_root, run.worktree_branch) as
    | { runId: string; url: string; number: number; at: number; tip: string | null }
    | undefined;
  return row ?? null;
}

/**
 * Whether the branch has moved since the push its pull request last carried.
 *
 * Against `runs.delivered_tip`, which Deliver writes with the pull request and
 * again with each push-only update, and not against `refs/remotes/origin/<branch>`:
 * that ref is maintained by any `git fetch` of the operator's checkout and goes
 * when `fetch --prune` meets a branch GitHub deleted after the merge, and a
 * pull request that was merged and cleaned up would then read as a branch with
 * a push waiting, whose press would recreate the remote branch it was deleted
 * from. False where the tip was never recorded (a row delivered before the
 * column) or cannot be read, because a button offered on a guess is a push.
 */
export async function branchMovedSincePush(runId: string): Promise<boolean> {
  const run = getRun(runId);
  const delivery = newestDelivery(run);
  const repoRoot = run?.repo_root ? repoPathFor(run.repo_root) : null;
  if (!run?.worktree_branch || !delivery?.tip || !repoRoot) return false;
  const tip = await git(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${run.worktree_branch}`],
    NO_CLOCK,
  );
  return tip.ok && tip.stdout !== delivery.tip;
}

/**
 * Why Deliver will not push while a conflict resolution holds the branch, in
 * `commitRefusal`'s words: its merge is half-done in the checkout, and the
 * commit that finishes it is about to land on the branch, so what a press
 * pushed now would be the tip before it. The pull request would then be left
 * without the resolution the operator paid for, and nothing a person can press
 * afterwards would put it there.
 */
function deliverResolutionRefusal(branch: string): string {
  return (
    `Claude is resolving a conflict on ${branch}, and its merge is half-done in ` +
    "that checkout. Delivering now would publish the branch without the resolution. " +
    "Wait for the resolution to finish."
  );
}

/**
 * `landState`'s seeded-file read, redone for the Deliver exit.
 *
 * `state.seeded` measures from the local target, which is right for a merge into
 * it and wrong for a push: see `seededOnBranch` for what Deliver measures from.
 * Asked here rather than carried on `landState`, which every poll of the Land
 * card reads and which has no use for it. Null where there is no checkout or no
 * target to read from, both of which Deliver refuses in their own sentences.
 */
async function seededForDeliver(
  run: RunRow,
  state: NonNullable<Awaited<ReturnType<typeof landState>>>,
): Promise<SeededRead | null> {
  const folder = state.checkout?.path;
  if (!folder || !state.target) return null;
  return seededOnBranch(
    folder,
    `refs/heads/${state.branch}`,
    state.target,
    run.worktree_base,
    seedGlobsOf(run),
    "deliver",
    () => !checkoutMoved(run, folder),
  );
}

/**
 * `unsettledBranchRefusal` for the Deliver exit, asked as a person.
 *
 * `null` for the asker in as many words, `LandAsker`'s rule: nothing in the run
 * loop reaches Deliver, so no merge block can be the one asking and no live
 * pass is ever exempt here.
 */
function deliverHold(s: {
  runId: string;
  runStatus: RunRow["status"];
  chain: readonly ChainMember[];
}): string | null {
  return unsettledBranchRefusal(
    { ...s, loopBlock: loopStillRepeating(s.chain, null) },
    "deliver",
  );
}

/** `deliverHold` from a fresh read of the run and of its chain. */
function deliverHoldNow(run: RunRow): string | null {
  return deliverHold({ runId: run.id, runStatus: run.status, chain: branchChain(run) });
}

export async function deliverRun(
  runId: string,
  o: DeliveryRequest = {},
  /**
   * Whether the caller still wants this delivery, asked beside both shutdown
   * reads and nowhere after the push. A workflow's deliver block passes its
   * halt latch: a Stop during the verify command, which may run for
   * `VERIFY_TIMEOUT_MS`, used to be followed by the push and the pull request
   * once the check ended, under a page that already read Stopped.
   */
  stillWanted: () => boolean = () => true,
  /**
   * Ends the verify command when it fires, and `stillWanted` is not enough for
   * that: it is only asked at the two places that precede the push, so a Stop
   * inside the command left the command running for up to `VERIFY_TIMEOUT_MS`,
   * with the checkout's `landing` claim held for all of it. The refusal then
   * comes back at once and the claim goes with it, in the `finally` below.
   */
  signal?: AbortSignal,
): Promise<
  | { ok: true; url: string; number: number }
  | { ok: false; reason: string }
> {
  const run = getRun(runId);
  if (!run) return { ok: false, reason: "No such run." };

  // Ahead of `landState`, so a refused press has run no git at all. The card
  // is not polled and may have been open across a Reopen, so its own reading
  // of the run's status decides nothing here.
  const unsettled = deliverHoldNow(run);
  if (unsettled) return { ok: false, reason: unsettled };
  if (resolutionHolds(run)) {
    return { ok: false, reason: deliverResolutionRefusal(run.worktree_branch ?? "its branch") };
  }

  const state = await landState(runId);
  if (!state) return { ok: false, reason: "This run has no branch to deliver." };
  // The card's own read, so a press the card would not have offered runs no
  // check; `pushAndOpen` asks again of the commit it pushes.
  const seeded = seededRefusal(await seededForDeliver(run, state), {
    branch: state.branch,
    target: state.target ?? "",
    exit: "deliver",
  });
  if (seeded) return { ok: false, reason: seeded };
  const uncertified = certificationRefusal(state.certification, "deliver");
  if (uncertified) return { ok: false, reason: uncertified };

  const folder = state.checkout?.path;
  if (!folder) return { ok: false, reason: "This run has no checkout to push from." };

  // The same two checks `landRun` takes, on the same folder and for the same
  // reason. This door resolves the operator's checkout exactly as that one does
  // and then runs `git push --set-upstream` in it, which writes that
  // checkout's `.git/config` — so a delivery racing a land, or racing an agent
  // still working in the folder, is the collision `landing` exists to stop.
  // It arrived without them, which was survivable while nothing could press it;
  // it now has a button.
  //
  // The other four doors into a repository — `resolveConflicts`,
  // `commitPending`, `deleteBranch`, `purgeBranch` — are still unguarded, and
  // deliberately not changed here: they are keyed on the repository root rather
  // than on this folder, so covering them is a decision about what the claim is
  // *for* rather than an extra line. See `B1` in `proposals/GapRegister/`.
  const busy = runWorkingIn(folder);
  if (busy) {
    return {
      ok: false,
      reason:
        `Run ${busy.id.slice(0, 8)} is working in this folder. Pushing while ` +
        `it writes would publish a tree that is still moving.`,
    };
  }

  // `landRun`'s first read, for its reason: after `landState`, the last `await`
  // before the registration, so a delivery this lets through is one the
  // shutdown waits for, and no check is started in a process that is exiting.
  if (isShuttingDown()) return { ok: false, reason: DELIVER_SHUTDOWN_REFUSAL };
  if (!stillWanted()) return { ok: false, reason: DELIVER_WITHDRAWN_REFUSAL };

  if (landing.has(folder)) return { ok: false, reason: LANDING_HELD };
  landing.add(folder);
  // Held to the row write rather than to the push: a process that exits
  // between the two leaves a published branch with no pull request and nothing
  // on the run saying it was pushed.
  const untrack = trackLand();
  try {
    return await pushAndOpen({ run, state, folder, o, stillWanted, signal });
  } finally {
    landing.delete(folder);
    untrack();
  }
}

/**
 * Deliver's `LAND_SHUTDOWN_REFUSAL`, returned from the two places that
 * precede the push: before either nothing has left the machine.
 */
const DELIVER_SHUTDOWN_REFUSAL =
  "The server is shutting down, so nothing was pushed and no pull request was opened. " +
  "Try again once it has restarted.";

/** What `deliverRun` returns when its caller's `stillWanted` says no, from the same two places. */
const DELIVER_WITHDRAWN_REFUSAL =
  "The delivery was called off before its push began, so nothing was pushed and no " +
  "pull request was opened.";

/**
 * What `deliverRun` returns when its `signal` ended the verify command: the
 * caller's own words for why, when it gave any (a workflow's halt gives its
 * "Stopped by the operator ..." sentence), and what became of the delivery.
 */
function deliverStoppedRefusal(signal: AbortSignal | undefined): string {
  const given = typeof signal?.reason === "string" ? signal.reason.replace(/\.$/, "") : "";
  const why = given || "The delivery was called off";
  return (
    `${why} while its verify command was running, so the command was ended, nothing was ` +
    "pushed and no pull request was opened."
  );
}

/**
 * Every URL Deliver's push to `origin` goes to, as that push's own git will
 * use them, or none when git cannot name one.
 *
 * `--push`, because the fetch URL is not where a push goes: `pushurl` and
 * `pushInsteadOf` replace it. `--all`, because git pushes to every URL a remote
 * has and `get-url` alone names the first. Under `githubEnv`'s rewrites, which
 * the push carries too, with a placeholder for the token: the rewrites do not
 * depend on it and the real one stays off a call that needs none. This is
 * `projects.ts`' `urlReadEnv`, restated because that module imports this one.
 */
async function originPushUrls(folder: string): Promise<string[]> {
  const read = await git(
    folder,
    ["remote", "get-url", "--push", "--all", "--end-of-options", DELIVER_REMOTE],
    { ...NO_CLOCK, env: githubEnv("placeholder-not-a-credential") },
  );
  return read.ok ? read.stdout.split("\n").filter(Boolean) : [];
}

/** The delivery itself, so the folder claim above is one `try`/`finally`. */
async function pushAndOpen(a: {
  run: NonNullable<ReturnType<typeof getRun>>;
  state: NonNullable<Awaited<ReturnType<typeof landState>>>;
  folder: string;
  o: DeliveryRequest;
  stillWanted: () => boolean;
  signal?: AbortSignal;
}): Promise<
  { ok: true; url: string; number: number } | { ok: false; reason: string }
> {
  const { run, state, folder, o, stillWanted, signal } = a;
  const runId = run.id;

  // The credential is chosen from the **repository**, not from the checkout
  // this pushes out of, which is `githubTokenFor`'s own rule at the run loop's
  // call site: an isolated run's cwd is a slot under `.uf-worktrees` that no
  // operator writes a token entry for. It also means a repository configured
  // to get no token refuses here rather than falling through to the
  // install-wide one — the narrowest thing an operator can write stays the
  // narrowest thing it does.
  const github = githubTokenFor(run.repo_root ?? run.folder);

  const plan = planDelivery({
    token: github.token,
    pushUrls: await originPushUrls(folder),
    branch: state.branch,
    target: state.target,
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };

  // The run's own tree, for `verifyTreeVerdict`'s reason: the checkout this
  // pushes from is the operator's, standing on the target, and a check run
  // there would not see this branch's work at all.
  const verifyCommand = verifyCommandOf(run);
  let verified: string | undefined;
  if (verifyCommand.trim()) {
    const verify = await verifyRunBranch(run, verifyCommand, "deliver", signal);
    if (verify.aborted) return { ok: false, reason: deliverStoppedRefusal(signal) };
    if (!verify.passed) return { ok: false, reason: verify.reason };
    verified = verify.commit;
  }

  // `landRun`'s ask after its command, for its reason: the second
  // `originPushUrls` would otherwise read a link's target's remotes.
  const movedAfterCheck = checkoutMovedRefusal(run, folder, "deliver");
  if (movedAfterCheck) return { ok: false, reason: movedAfterCheck };

  // Read again after the check, because the check is the branch's own code run
  // in a worktree that shares this checkout's `.git/config`: a `pushInsteadOf`
  // it wrote there would send the push, and the token, where the read above
  // never looked. Only the reads of the commit below await between this and the
  // push's spawn; a write inside that window is one no read can see.
  const destination = planDelivery({
    token: github.token,
    pushUrls: await originPushUrls(folder),
    branch: state.branch,
    target: state.target,
  });
  if (!destination.ok) return { ok: false, reason: destination.reason };

  // The commit the check ran on, or the branch as it stands when there was no
  // check, read once. Every question below is asked of this SHA and the push is
  // handed it, never the branch's name: git resolves a name when the child
  // starts, after the second `originPushUrls` and all of `seededOnBranch`'s
  // children, and a commit the card's Commit button (`add -A`, under a claim
  // this never reads) or a second tab put on the branch in that time was pushed
  // without the command having run on it, a forced `.env` included. One that
  // arrives later stays on the local branch.
  const leaving = await commitToLeave(folder, plan.head, verified, "pushed");
  if (!leaving.ok) return { ok: false, reason: leaving.reason };
  // Also what `delivered_tip` records: the push is handed this SHA, so what is
  // recorded as pushed is exactly what left.
  const sha = leaving.sha;

  const seeded = seededRefusal(
    await seededOnBranch(folder, sha, plan.base, run.worktree_base, seedGlobsOf(run), "deliver", () =>
      !checkoutMoved(run, folder),
    ),
    { branch: plan.head, target: plan.base, exit: "deliver" },
  );
  if (seeded) return { ok: false, reason: seeded };

  // Asked again because the verify command above may have run for
  // `VERIFY_TIMEOUT_MS`, long enough for the run to be reopened or a
  // continuation started on its branch. Synchronous, and nothing is awaited
  // between it and the push's spawn, so what it read is what is pushed.
  const current = getRun(runId);
  if (!current) return { ok: false, reason: "No such run." };
  const unsettled = deliverHoldNow(current);
  if (unsettled) return { ok: false, reason: unsettled };
  // A resolution can start during the check too: nothing but this read stands
  // between its merge and a push of the tip before it.
  if (resolutionHolds(current)) {
    return { ok: false, reason: deliverResolutionRefusal(plan.head) };
  }
  // And the folder the push runs in, with the credential, since `seededOnBranch`
  // and the reads before it awaited after the ask above.
  const moved = checkoutMovedRefusal(run, folder, "deliver");
  if (moved) return { ok: false, reason: moved };
  // A branch with an open pull request whose tip has moved is pushed and not
  // opened again: GitHub refuses a second open as already existing, and the
  // push is what the pull request was missing.
  const existing = newestDelivery(current);
  const updating =
    existing !== null && existing.tip !== null && existing.tip !== sha ? existing : null;

  // Again where nothing awaits before the push's spawn, `landRun`'s second
  // read: a push begun during the grace is one the exit can cut off before the
  // pull request is opened. One begun before it is waited on. Deliberately not
  // read again after the push, where refusing would leave exactly that.
  if (isShuttingDown()) return { ok: false, reason: DELIVER_SHUTDOWN_REFUSAL };
  // The caller's latch, here for the same reason: until the push spawns,
  // refusing loses nothing and leaves nothing half-published.
  if (!stillWanted()) return { ok: false, reason: DELIVER_WITHDRAWN_REFUSAL };

  // Never `--force`. The upstream is set below rather than by `--set-upstream`,
  // which given a SHA for a source sets none and says nothing.
  //
  // `githubEnv()` explicitly, because `gitEnv()` strips the whole `UF_`
  // namespace and `git()` therefore carries no credential by default — that
  // withholding is deliberate and documented at `githubEnv`, so this is one of
  // the few calls that hand it back (`projects.ts` has the rest). Without it
  // the push reaches an https GitHub
  // remote unauthenticated and, with `GIT_TERMINAL_PROMPT=0`, fails with a
  // message about authentication that names nothing an operator could fix.
  //
  // `--no-follow-tags`, because `push.followTags` in the repository's config
  // (a work cycle can write it) or the operator's own would send every
  // annotated tag reachable from the SHA, with the token and outside the diff
  // the operator reviewed; Projects' push passes it for the same reason.
  // `--recurse-submodules=check` is deliberately not here, unlike there: it
  // makes git refuse a branch whose submodule commit is on no remote, which
  // this push has always sent, and a sha source with `push.recurseSubmodules=
  // on-demand` set pushed no submodule commit without it (both measured,
  // git 2.39.5, through `git()`).
  //
  // `git()` asks the folder again before each child it spawns for the push, the
  // probe's included, since those are awaits too and the push carries the
  // credential: a link planted as one probe step exited had the steps after it
  // run in the link's target (board task `ad20f0a0`).
  const push = await git(
    folder,
    ["push", "--no-follow-tags", DELIVER_REMOTE, `${sha}:refs/heads/${plan.head}`],
    { ...NO_CLOCK, env: githubEnv(github.token), stands: () => !checkoutMoved(run, folder) },
  );
  if (!push.ok) {
    return {
      ok: false,
      reason:
        checkoutMovedRefusal(run, folder, "deliver") ??
        `The branch could not be pushed: ${push.stderr.trim() || "git refused"}.`,
    };
  }

  // What `push --set-upstream <head>:<head>` used to leave in `.git/config`,
  // which `dropBranchConfig` removes again and Push's refusal of a run's branch
  // is written around. After the push, because the tracking ref it names is the
  // push's own. Best effort and never a verdict: the branch is published, and a
  // refusal here would report a delivery as failed that a second press could
  // not repeat. The folder is asked again first, because the push awaited and
  // this writes the config of whatever a link planted meanwhile points at, and
  // by `git()` before each child it spawns for the write, the probe's included.
  const trackingRefusal = () =>
    checkoutMoved(run, folder)
      ? `${folder} is no longer the folder this run recorded inside its workspace mount, ` +
        "so no git was run through it"
      : null;
  const tracking = await git(
    folder,
    ["branch", `--set-upstream-to=${DELIVER_REMOTE}/${plan.head}`, "--end-of-options", plan.head],
    { ...NO_CLOCK, stands: () => trackingRefusal() === null },
  );
  if (!tracking.ok) {
    console.warn(
      `${plan.head} was pushed but not given ${DELIVER_REMOTE}/${plan.head} as its upstream: ` +
        `${trackingRefusal() ?? (gitFailureLine(tracking.stderr) || "unknown error")}.`,
    );
  }

  if (updating) {
    db().prepare("UPDATE runs SET delivered_tip = ? WHERE id = ?").run(sha, updating.runId);
    emitRunEvent({
      runId,
      ts: Date.now(),
      kind: "deliver",
      payload: {
        branch: plan.head,
        base: plan.base,
        remote: `${plan.remote.owner}/${plan.remote.repo}`,
        url: updating.url,
        number: updating.number,
        updated: true,
      },
    });
    return { ok: true, url: updating.url, number: updating.number };
  }

  const opened = await openPullRequest({
    // The same token the push used, not `openPullRequest`'s install-wide
    // default: a repository scoped to its own credential must not open its
    // pull request as the install.
    token: github.token,
    remote: destination.remote,
    head: plan.head,
    base: plan.base,
    title: o.title?.trim() || `${run.prompt.split("\n")[0].slice(0, 72)}`,
    body:
      o.body?.trim() ||
      `Opened by UsageFoundry from run \`${run.id.slice(0, 8)}\`.\n\n` +
        `The task this run was given:\n\n> ${run.prompt.slice(0, 1500)}\n`,
  });
  if (!opened.ok) return { ok: false, reason: opened.reason };

  // On the row as well as the timeline, for `deliveredPullRequest`'s reason:
  // the event is swept after `eventRetentionDays`, and the row is what the card
  // reads to withdraw the button.
  const deliveredAt = Date.now();
  db()
    .prepare(
      "UPDATE runs SET delivered_pr_url = ?, delivered_pr_number = ?, delivered_at = ?, delivered_tip = ? WHERE id = ?",
    )
    .run(opened.pr.url, opened.pr.number, deliveredAt, sha, runId);

  // On the run's own timeline, the way a land is: this is the other exit, and
  // the question "where did this work go" is asked on the run's page.
  emitRunEvent({
    runId,
    ts: deliveredAt,
    kind: "deliver",
    payload: {
      branch: plan.head,
      base: plan.base,
      remote: `${plan.remote.owner}/${plan.remote.repo}`,
      url: opened.pr.url,
      number: opened.pr.number,
    },
  });
  return { ok: true, url: opened.pr.url, number: opened.pr.number };
}

export {
  type ConflictRegion,
  type ConflictFile,
  type MergePreview,
  type CheckoutState,
  type PendingChange,
  type PendingWork,
  type ChainMember,
  type LandState,
  parseMergeTree,
  conflictRegions,
  aheadRangeFor,
  parseCount,
  landState,
  type SeededRead,
  seedGlobsOf,
  verifyCommandOf,
  seededOnBranch,
  seededRefusal,
  isLandedTip,
  chainRuns,
  chainBlocker,
  type LandAsker,
  type BranchExit,
  type VerifyAsker,
  unsettledBranchRefusal,
  alreadyOnTargetRefusal,
  landRefusal,
  type LandOutcome,
  gitFailureLine,
  resolutionHolds,
  parseStatusZ,
  type VerifyTree,
  verifyTreeVerdict,
  type VerifySwitch,
} from "./landState";