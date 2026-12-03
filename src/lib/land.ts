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
 * Split on 2026-11-29 along the jobs the file did: `landState.ts` holds the
 * state every exit reads, `landResolve.ts` the merge into the checkout and its
 * resolution, `landDelivery.ts` the push, and `landBranches.ts` the inventory
 * and the deletion doors. What stays is what a claim is — `landing` and the
 * exits that take one, Land, Commit, Purge and Deliver — and the re-exports
 * below, so an importer of `./land` meets the whole surface unchanged.
 *
 * Branch names are never accepted from the wire. Every entry point takes a run
 * id and reads the branch off the row, which is the only place it was ever
 * written — by this app, as `uf/<slot>-<id8>`.
 */

import { BRANCH_IN_OPERATION, BranchInOperation, ChainMember, DIRT_NAMED, LandAsker, LandOutcome, NO_CLOCK, PendingChange, branchChain, branchOwner, chainBlocker, checkoutMoved, checkoutMovedRefusal, isUnmerged, landState, loopRefusal, missingIdentityLine, loopStillRepeating, readIfPresent, repoPathFor, resolutionHolds, seedGlobsOf, seededOnBranch, seededRefusal, short, slotState, taskSubject, verifyCommandOf } from "./landState";
import { LAND_SHUTDOWN_REFUSAL, LandStrategy, PASSING_ATTEMPTS, afterPassingRefusal, folderBusyRefusal, mergeIntoCheckout, runWorkingIn } from "./landResolve";
import { DELIVER_SHUTDOWN_REFUSAL, DELIVER_WITHDRAWN_REFUSAL, ReviewVerifyOutcome, commitToLeave, deliverHoldNow, deliverResolutionRefusal, pushAndOpen, seededForDeliver, verifyRunBranch } from "./landDelivery";
import { branchInventory, purgeClaimedBranch } from "./landBranches";
import fs from "node:fs";
import { runTrailers, trailerParagraph } from "./runTrailers";
import { type DeliveryRequest } from "./delivery";
import path from "node:path";
import { git, isSlotDirectory } from "./git";
import { claimCheckout, releaseCheckout } from "./checkoutClaim";
import { db } from "./db";
import { getSettings } from "./settings";
import { certificationRefusal } from "./localCertification";
import { OPERATION_ENDED_BY } from "./landView";
import { isQueueableBranch } from "./apiTypes";
import { activeRuns, conflictKey, emitRunEvent, forgetSlotVerdict, getRun, isShuttingDown, overlaps, trackLand, type RunRow } from "./orchestrator";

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
/** Longest commit message accepted. A subject is a sentence, not a file. */
const MAX_COMMIT_MESSAGE = 1_000;

/** A review block's command against one run's branch. See `verifyRunBranch`. */
export async function verifyBranchForReview(
  run: RunRow,
  command: string,
): Promise<ReviewVerifyOutcome> {
  return verifyRunBranch(run, command, "review");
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
      // and takes its night from the run's origin. A paragraph and not
      // `--trailer`, which runs the repository's `trailer.<x>.command`
      // (`runTrailers.ts`); the sentence above it is never a trailer block,
      // so the message is the one `--trailer` wrote.
      "-m",
      trailerParagraph(runTrailers(run, { withModel: true })),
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
        `git refused the commit: ${missingIdentityLine(commit.stderr) ?? (commit.stderr.split("\n")[0] || "unknown error")}. ` +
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

export {
  deleteBranch,
  purgedMessage,
  type BranchSummary,
  type DirtySlot,
  type CheckoutStoreSummary,
  type BranchRepo,
  type BranchInventory,
  checkoutStores,
  type BranchCandidate,
  type BranchQuery,
  type BranchSelection,
  selectBranchCandidates,
  type ProbeCandidate,
  selectProbeTargets,
  mapWithLimit,
  branchInventory,
} from "./landBranches";

export {
  type ReviewVerifyOutcome,
  deliveryState,
  deliveredPullRequest,
  branchMovedSincePush,
} from "./landDelivery";

export {
  type LandStrategy,
  landRecheck,
  mergeRefusal,
  refusedMerge,
  passingRefusal,
  conflictedFiles,
  type Unwound,
  unwind,
  hasConflictMarkers,
  unresolvedFiles,
  resolveCheckout,
  HELD_RESOLUTION_REFUSAL,
  unresolvableMerge,
  resolveConflicts,
  abortInterruptedResolutions,
  type ResolutionChange,
  resolutionChange,
  unsettleableByEditing,
} from "./landResolve";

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
