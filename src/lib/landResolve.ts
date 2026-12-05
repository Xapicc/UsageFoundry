/**
 * The merge into the operator's checkout, and the conflict it meets.
 *
 * Split from `land.ts` on 2026-11-29. This is the writing half of a land:
 * `mergeIntoCheckout` and the refusals and unwinds around it, the retry on a
 * lock another git process holds, and conflict resolution — `resolveConflicts`
 * opens its merge from where the chain was last squashed, in an isolated
 * checkout, and hands what it finds to the resolver it spawns; the boot
 * reconciler for a resolution a restart cut off is here too, beside what a
 * committed resolution changed.
 * It imports the shared reads from `landState.ts` and never from `land.ts`,
 * which it would cycle with; `land.ts` re-exports this half's surface.
 */

import { CheckoutState, DIRT_NAMED, LandAsker, LandOutcome, NO_CLOCK, alreadyOnTargetRefusal, askingBeforeEachChild, blankedDriverLine, branchChain, chainBlocker, chainRuns, checkHoldsSlot, checkoutMoved, checkoutMovedRefusal, checkoutMovedSentence, checkoutRefusal, checkoutStateOf, gitFailureLine, isAncestor, isUnmerged, landState, loopRefusal, loopStillRepeating, mergeHeadIn, missingIdentityLine, overBase, parseStatusZ, repoPathFor, repositoryMoved, repositoryMovedSentence, resolutionRowRunning, short, slotMidOperation, squashBase, taskSubject, unsettledBranchRefusal, untrackedAt, untrackedInTheWay, writeMergeTree } from "./landState";
import fs from "node:fs";
import { runTrailers, trailerParagraph, type Trailer } from "./runTrailers";
import path from "node:path";
import { addWorktree, git, type GitResult, isSlotDirectory, isStoreDirectory } from "./git";
import { withRepoAdmin } from "./repoLock";
import { claimCheckout, releaseCheckout } from "./checkoutClaim";
import { commitDiff, type DiffFile } from "./diff";
import { getSettings, newWorkPaused } from "./settings";
import { OPERATION_ENDED_BY } from "./landView";
import { assistRefusal, reviewPaths, startAssist, type ReviewRow } from "./review";
import { activeRuns, auxWorktreePath, conflictKey, emitRunEvent, getRun, isShuttingDown, overlaps, workDirOf, worktreeStore, type RunRow } from "./orchestrator";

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

export type LandStrategy = "merge" | "squash";

/** Why a land will not merge into a folder a run is working in. */
export function folderBusyRefusal(runId: string): string {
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
export function runWorkingIn(folder: string): RunRow | undefined {
  const key = conflictKey(folder);
  return activeRuns().find(
    (r) => !worksInOwnCheckout(r) && overlaps(key, conflictKey(workDirOf(r))),
  );
}

function worksInOwnCheckout(run: RunRow): boolean {
  return run.worktree_path !== null && workDirOf(run) === run.worktree_path;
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
export const LAND_SHUTDOWN_REFUSAL =
  "The server is shutting down, so nothing was merged and your checkout is untouched. " +
  "Try again once it has restarted.";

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
export async function mergeIntoCheckout(job: {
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
  //
  // `--no-log` because `merge.log`, which a work cycle or the operator's global
  // config can set, makes git append its shortlog of the branch *after* the `-m`
  // paragraphs (measured, git 2.39.5), and the trailers are only readable by
  // `%(trailers)` while they are the message's last paragraph
  // (`landAfterVerify.test.ts`, "the commits a land makes carry the run's
  // trailers"). The operator loses the shortlog they asked for on this one
  // commit; every subject of the branch is in its own history.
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
            "--no-log",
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
    //
    // The trailers are the message's last paragraph and never `--trailer`,
    // which runs the repository's `trailer.<x>.command` (`runTrailers.ts`).
    // The merge past a squash restates its subject rather than taking
    // MERGE_MSG, as `openMergePastSquash` does, since only `--trailer` could
    // add to that file without this server reading it.
    const commit = await git(
      folder,
      strategy === "squash"
        ? [
            "commit",
            "-m",
            taskSubject(run),
            "-m",
            `Squashed from ${branch} (UsageFoundry run ${run.id}).`,
            "-m",
            trailerParagraph(runTrailers(run, { withModel: true })),
          ]
        : ["commit", "-m", mergeSubject(branch, target), "-m", trailerParagraph(mergeTrailers)],
      { ...NO_CLOCK, stands },
    );
    // A commit the ask refused falls into `unwind` like any other failure, and
    // `unwind` asks again before it writes and answers "moved".
    if (!commit.ok) {
      const unwound = await unwind(folder, strategy, true, hasMoved);
      if (unwound === "moved") return movedAfterMerge();
      const why = missingIdentityLine(commit.stderr) ?? (commit.stderr.split("\n")[0] || "unknown error");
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
 * Exported for its test; this file's only caller is `refusedMerge` below.
 */
export function mergeRefusal(
  branch: string,
  stderr: string,
  unmerged: readonly string[],
  unwound: Unwound,
): string {
  const blanked = blankedDriverLine(stderr);
  const why = blanked ?? missingIdentityLine(stderr) ?? (stderr.split("\n")[0] || "unknown error");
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
export const PASSING_ATTEMPTS = 4;
const PASSING_RETRY_MS = 1_000;

/** The wait after the `tries`-th attempt: one, two, then four seconds. */
export function afterPassingRefusal(tries: number): Promise<void> {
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
  const why = blanked ?? missingIdentityLine(stderr) ?? (stderr.split("\n")[0] || "unknown error");
  return `git could not merge ${target} into ${branch}: ${why}`;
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
          // `--no-log` for the reason the land's merge carries it: git's
          // shortlog under `merge.log` lands after these paragraphs, and the
          // trailers have to stay the message's last one.
          "--no-log",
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
          error: `The merge could not be committed (${missingIdentityLine(commit.stderr) ?? (commit.stderr.split("\n")[0] || "unknown error")}). ${rollback.sentence}`,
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
