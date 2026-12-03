/**
 * The exit a run's branch leaves the machine by, and the check it runs there.
 *
 * Split from `land.ts` on 2026-11-29. `pushAndOpen` pushes the branch under the
 * repository's credential and opens the pull request on the remote it read,
 * `deliveryState` answers the card from the same reads, and the verify
 * command's execution — run in the run's own checkout, with a slot a later run
 * reused switched to the branch for the run and back after — is here, because a
 * press awaits it beside the push.
 * It imports the shared reads from `landState.ts` and never from `land.ts`,
 * which it would cycle with; `land.ts` re-exports this half's surface.
 */

import { ChainMember, DELIVER_REMOTE, DIRT_NAMED, EXIT_WORDS, HELD_WHY, NO_CLOCK, SeededRead, TakenOverSlot, VerifyAsker, askingBeforeEachChild, branchChain, checkoutMoved, checkoutMovedRefusal, gitFailureLine, inTheWayLine, landState, loopStillRepeating, mergeHeadIn, parseStatusZ, repoPathFor, resolutionHolds, seedGlobsOf, seededOnBranch, seededRefusal, slotState, switchBlocker, takenOverBy, unsettledBranchRefusal, unswitchedReason, untrackedInTheWay, verifyCommandOf, verifyRefusalEnd, verifyTreeIn } from "./landState";
import { runVerify, type VerifyOutcome } from "./landGate";
import { openPullRequest, planDelivery, type DeliveryRequest } from "./delivery";
import path from "node:path";
import { git, headBranchOf, isSlotDirectory, URL_READ_TOKEN } from "./git";
import { db } from "./db";
import { githubTokenFor } from "./config";
import { certificationRefusal } from "./localCertification";
import { borrowSlot, emitRunEvent, getRun, githubEnv, holdSlot, isShuttingDown, isSlotBorrowed, type RunRow } from "./orchestrator";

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
export async function commitToLeave(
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
export async function verifyRunBranch(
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
export function deliverResolutionRefusal(branch: string): string {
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
export async function seededForDeliver(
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
export function deliverHoldNow(run: RunRow): string | null {
  return deliverHold({ runId: run.id, runStatus: run.status, chain: branchChain(run) });
}

/**
 * Deliver's `LAND_SHUTDOWN_REFUSAL`, returned from the two places that
 * precede the push: before either nothing has left the machine.
 */
export const DELIVER_SHUTDOWN_REFUSAL =
  "The server is shutting down, so nothing was pushed and no pull request was opened. " +
  "Try again once it has restarted.";

/** What `deliverRun` returns when its caller's `stillWanted` says no, from the same two places. */
export const DELIVER_WITHDRAWN_REFUSAL =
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
    { ...NO_CLOCK, env: githubEnv(URL_READ_TOKEN) },
  );
  return read.ok ? read.stdout.split("\n").filter(Boolean) : [];
}

/** The delivery itself, so the folder claim above is one `try`/`finally`. */
export async function pushAndOpen(a: {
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
