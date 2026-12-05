import type { CertificationReadingDTO, ReviewOutcomeDTO } from "./apiTypes";
import { resolvePrice } from "./pricing";
import { unreadClause } from "./reviewCoverage";

/**
 * Whether a branch a local model wrote may leave its run, and in whose words.
 *
 * A local model is the one provider here whose work nobody has any reason to
 * trust yet, so its branches do not land and are not delivered until a
 * frontier model has read them and said yes. The frontier model is the
 * existing review assist and nothing new: `review.ts` already spawns
 * `CLAUDE_BIN` against the plan in `--permission-mode plan` for any run, and
 * `assistModel` hands a local run's review the Claude default rather than the
 * local model's id. What this module adds is a verdict that review can be held
 * to, and the one decision reading it.
 *
 * Pure, so the rule can be tested without a repository: every way of getting it
 * wrong is a button that works when it should not, and nothing throws.
 */

/**
 * What a certifying review may say, exactly.
 *
 * `escalate` is neither a pass nor a request for a fix: it is the reviewer
 * saying the work cannot be judged right or wrong without the operator — a
 * task that contradicts itself, or a choice the brief left open. Read as a
 * rejection it sends a local model back to fix what no fix can settle; read as
 * an approval it lands work nobody decided on. So it certifies nothing and
 * starts nothing.
 */
export type CertificationVerdict = "approve" | "reject" | "escalate";

/**
 * The review row this decision reads, reduced to what it reads.
 *
 * `headSha` is what the reviewer was shown, written when the review started —
 * `startAssist`'s rule — so a branch that moved during the review is judged
 * against the commit it was actually shown.
 */
export interface CertifyingReview {
  id: string;
  status: "running" | "completed" | "failed";
  verdict: string | null;
  headSha: string | null;
  model: string | null;
  /**
   * Who wrote the verdict. `command` is the verify command failing before any
   * model was asked (`run_reviews.checked_by`), which can only ever reject:
   * a passing command is never an approval, because no frontier model read
   * the work.
   */
  checkedBy: "model" | "command";
  /** Whether its prompt left any of the change out. */
  truncated: boolean;
  /** What it left out and the reviewer did not read; null when that was not recorded. */
  unread: readonly string[] | null;
}

export type CertificationState =
  | { required: false }
  | {
      required: true;
      /** The runs on this branch that were spawned against the local provider. */
      localRuns: string[];
      /** The branch tip as it stands now, or null when git could not say. */
      tip: string | null;
      /** The latest review of the run that owns the branch, or none. */
      review: CertifyingReview | null;
    };

export const NOT_REQUIRED: CertificationState = { required: false };

/**
 * The fourth heading a certifying review is asked for.
 *
 * Asked for in words the parser below reads strictly, and the strictness is
 * the point: a verdict hedged into "APPROVE, with caveats" is not an approval,
 * and a parser that found the word in it would land work the reviewer did not
 * sign off on.
 */
export const CERTIFICATION_PROMPT_LINES: readonly string[] = [
  "",
  "## Verdict",
  "One line, exactly `APPROVE`, `REJECT` or `ESCALATE`, and nothing else on it.",
  "This work was written by a local model and cannot be merged until you approve it.",
  "Approve only if you would merge it yourself as it stands: it does what the task",
  "asked, nothing in the diff is wrong or unsafe, and nothing it needs is missing.",
  "If the diff above was cut short, read the files it left out, every changed line,",
  "before approving; if you could not, REJECT. ESCALATE only when no fix to the code could earn an",
  "approval because the decision is the operator's: the task contradicts itself,",
  "or it leaves open a choice the work cannot make on its own. Name that decision",
  "under Risks. Anything else short of an approval is REJECT, with the reason",
  "under Risks; the work may be sent back to be fixed with your review as its brief.",
  "ESCALATE only if the board shows no operator decision.",
];

/**
 * The verdict a review's text states, or null when it states none.
 *
 * The *last* `## Verdict` heading, because a reviewer quoting the instructions
 * back would otherwise be read by its quote; and the first non-blank line under
 * it, with emphasis and code marks stripped, compared whole. Null is a real
 * answer — no verdict — and certifies nothing.
 */
export function parseCertificationVerdict(
  text: string | null,
): CertificationVerdict | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  let heading = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s{0,3}#{1,6}\s*verdict\s*#*\s*$/i.test(lines[i]!)) {
      heading = i;
      break;
    }
  }
  if (heading < 0) return null;
  const answer = lines
    .slice(heading + 1)
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (answer === undefined) return null;
  const word = answer.replace(/[*_`]/g, "").trim().toUpperCase();
  if (word === "APPROVE") return "approve";
  if (word === "REJECT") return "reject";
  if (word === "ESCALATE") return "escalate";
  return null;
}

/**
 * Whether a review that ran on `model` counts as a frontier model's.
 *
 * Null is the CLI's own default on the operator's plan, which is a frontier
 * model — an assumption about the plan, not something this app measured. A
 * named model has to be one `pricing.ts` places, which is what makes it a
 * Claude model this app knows rather than an id that happens to parse, and
 * not a Haiku, which is the small tier and not the frontier one.
 */
export function isFrontierReviewModel(model: string | null): boolean {
  if (model === null) return true;
  if (resolvePrice(model) === null) return false;
  return !model.toLowerCase().includes("haiku");
}

/** How a refusal names the exit it refuses — `land.ts`'s `EXIT_WORDS` in small. */
const EXIT_DONE: Record<"land" | "deliver", string> = {
  land: "landed",
  deliver: "delivered",
};

const short = (sha: string) => sha.slice(0, 8);

const localRunNames = (state: { localRuns: string[] }) =>
  state.localRuns.map((id) => id.slice(0, 8)).join(", ");

/**
 * Why this branch may not leave by `exit` until a frontier model approves it,
 * or null when it may.
 *
 * The review has to be of the tip as it stands. An approval of an earlier
 * commit certifies that commit and nothing added after it — including a
 * conflict resolution, which is a frontier model's work but was not reviewed as
 * part of the whole.
 */
export function certificationRefusal(
  state: CertificationState,
  exit: "land" | "deliver",
): string | null {
  if (!state.required) return null;
  const done = EXIT_DONE[exit];
  const who = localRunNames(state);
  const review = state.review;

  if (!review) {
    return (
      `This branch carries work a local model wrote (run ${who}), so it cannot be ${done} ` +
      "until a frontier model has reviewed it. Press Review on this run; a review that " +
      "approves the branch as it stands unlocks it."
    );
  }
  if (review.status === "running") {
    return `A frontier review of this branch is running. It can be ${done} once that review approves it.`;
  }
  if (review.status === "failed") {
    return "The last review of this branch failed before it reached a verdict. Review it again.";
  }
  if (!state.tip) {
    return "Could not read this branch's tip, so there is no way to tell whether the review covers it.";
  }
  if (review.headSha !== state.tip) {
    return (
      `The last review was of ${review.headSha ? short(review.headSha) : "an unrecorded commit"}, ` +
      `and the branch is at ${short(state.tip)} now. Review it again.`
    );
  }
  // Before the frontier check, which a command row passes on its null model.
  if (review.checkedBy === "command") {
    return verdictOf(review.verdict) === "reject"
      ? "The verify command failed on this tip, so no frontier model was asked. " +
          "Send it back from the review card to have a run fix what it printed."
      : "Only a frontier model's review certifies a local model's work. Review it again.";
  }
  if (!isFrontierReviewModel(review.model)) {
    return (
      `The last review ran on ${review.model}, which is not a frontier model. ` +
      "Set a frontier default model in Settings and review it again."
    );
  }
  const verdict = verdictOf(review.verdict);
  if (verdict === "escalate") {
    return (
      "The frontier review says this needs your decision before it can be judged; " +
      "what it is waiting on is under Risks on the review card."
    );
  }
  if (verdict === "reject") {
    return (
      "The frontier review rejected this work; its reasons are on the review card. " +
      "Send it back from there to have a run fix them on this branch."
    );
  }
  if (verdict !== "approve") {
    return "The frontier review did not end in a clear APPROVE or REJECT, so nothing is certified. Review it again.";
  }
  const unread = unreadClause(review);
  if (unread) {
    return `The frontier review approved this branch but ${unread}, so nothing is certified. Review it again.`;
  }
  return null;
}

/**
 * How many fix rounds may start without a press: the automatic setting, or
 * the whole total when it names none, and never more than the total.
 *
 * Read rather than validated against the total, so lowering "Fix rounds per
 * local branch" below the automatic number quietly lowers that too instead of
 * leaving a save refused for a value the operator did not touch.
 */
export function autoFixRounds(fixRounds: number, automatic: number | null): number {
  return Math.max(0, Math.min(automatic ?? fixRounds, fixRounds));
}

/**
 * Why a settled review is not sent back on its own, or null when it is.
 *
 * Only a rejection: an approval has nothing to fix and an escalation is a
 * question for a person. Never a workflow member, whose review block owns its
 * fix rounds. And only while the rounds already spent on the chain are fewer
 * than the automatic ones; past that the rest are the operator's to press,
 * which is the whole difference between this and `localFixRounds`. `quiet`
 * is for the cases a run's log has no reason to mention; spent rounds are said,
 * because a branch waiting on a press nobody knows is theirs is a branch that
 * waits for ever. Everything `sendBackRefusal` refuses is refused again by
 * `sendBack` itself, so this decides only what is automatic's own.
 */
export function autoSendBackSkip(o: {
  verdict: string | null;
  workflowMember: boolean;
  roundsUsed: number;
  automaticRounds: number;
  totalRounds: number;
}): { quiet: boolean; reason: string } | null {
  if (o.verdict !== "reject") return { quiet: true, reason: "not a rejection" };
  if (o.workflowMember) return { quiet: true, reason: "a workflow's review block decides its fix rounds" };
  if (o.roundsUsed >= o.automaticRounds) {
    const left = Math.max(0, o.totalRounds - o.roundsUsed);
    return {
      quiet: false,
      reason:
        o.automaticRounds === 0
          ? "Automatic fix rounds are off, so this rejection waits for Send back on the review card."
          : left > 0
            ? `This branch has had its ${o.automaticRounds} automatic fix round${o.automaticRounds === 1 ? "" : "s"}; ` +
              `${left} more can be sent back from the review card.`
            : `This branch has used all ${o.totalRounds} of its fix rounds.`,
    };
  }
  return null;
}

/**
 * Where this branch stands with its review, as one word the branches page can
 * draw beside the branch's own state, or null for a branch Land does not gate.
 *
 * Asked in `certificationRefusal`'s order and of its conditions, so the two
 * cannot disagree: `approved` is exactly the state that function lets land,
 * and a test holds them to that. Without it the page read every local branch
 * as plain "unmerged", and which of four was approved was a run page opened
 * one at a time. A verify command's pass and a review on a model that is not
 * frontier read as `unreviewed`, because neither certifies anything and the
 * next move is the same: review it.
 */
export function certificationReading(state: CertificationState): CertificationReadingDTO | null {
  if (!state.required) return null;
  const review = state.review;
  if (!review || review.status !== "completed") return reviewOutcome(review);
  if (!state.tip) return "unknown";
  if (review.headSha !== state.tip) return "outdated";
  return reviewOutcome(review);
}

/**
 * What a review came to, read off the review alone: `certificationReading`
 * with the two questions about the branch's tip left out.
 *
 * For the runs list, which asks git nothing. One function under both readings
 * rather than a second copy of the order, so the list cannot call a review
 * approved that the branches page calls rejected. What it cannot say is that
 * the branch moved since: an `approved` here is the review's word about the
 * commit it was shown, and only `certificationReading` is held to Land.
 */
export function reviewOutcome(review: CertifyingReview | null): ReviewOutcomeDTO {
  if (!review) return "unreviewed";
  if (review.status === "running") return "reviewing";
  if (review.status === "failed") return "failed";
  if (review.checkedBy === "command") {
    return verdictOf(review.verdict) === "reject" ? "rejected" : "unreviewed";
  }
  if (!isFrontierReviewModel(review.model)) return "unreviewed";
  const verdict = verdictOf(review.verdict);
  if (verdict === "escalate") return "escalated";
  if (verdict === "reject") return "rejected";
  if (verdict !== "approve") return "no-verdict";
  // "Not reviewed" for the reason a non-frontier model's review is: it certifies
  // nothing, and the next move is the same.
  return unreadClause(review) ? "unreviewed" : "approved";
}

/**
 * Why an unattended resolution of this branch could not be followed by a land,
 * or null when nothing here holds the branch.
 *
 * Whatever `certificationRefusal` answers now, an approval of the tip included:
 * a resolution is a commit, so the tip it leaves is one no review has seen.
 */
export function resolutionCertificationRefusal(state: CertificationState): string | null {
  if (!state.required) return null;
  return (
    `This branch carries work a local model wrote (run ${localRunNames(state)}), and a ` +
    "resolution moves its tip past any frontier review, so it could not be landed after " +
    "one and none was attempted. Press Resolve with Claude on this run, then Review, and " +
    "land it once that review approves it."
  );
}

/** The stored column, narrowed: anything but the two words is no verdict. */
function verdictOf(stored: string | null): CertificationVerdict | null {
  return stored === "approve" || stored === "reject" || stored === "escalate" ? stored : null;
}

/**
 * The repository's verify command, run against the branch tip before a
 * certifying review is asked for — Land's own command and Land's own check
 * (`verifyBranchForReview`).
 *
 * Run first because a red check is a rejection no model needs to be paid to
 * write, and because a reviewer in `--permission-mode plan` cannot run most
 * checks itself: told nothing, it either reports them as unrun or guesses.
 */
export interface PreReviewCheck {
  command: string;
  ran: boolean;
  passed: boolean;
  /** How a command that ran and failed ended — `VerifyOutcome.ending`. */
  ending: string;
  tail: string;
  /** Why it could not run, read when `ran` is false. */
  reason: string;
}

/**
 * What the reviewer is told about the check, or nothing when none ran.
 *
 * A check that could not run is said to have not run, never left out: left
 * out, the reviewer cannot tell an install with no command from a branch
 * whose command was refused, and the second is worth a line under Risks.
 */
export function preReviewCheckLines(check: PreReviewCheck | null): string[] {
  if (!check) return [];
  const command = "`" + check.command + "`";
  if (check.ran && check.passed) {
    return [
      "",
      `The repository's verify command, ${command}, ran on this branch's tip before you were`,
      "asked, and passed. Do not report what it covers as unchecked; judge whether it is enough.",
    ];
  }
  if (!check.ran) {
    return [
      "",
      `The repository's verify command, ${command}, could not be run on this branch before you`,
      `were asked: ${(check.reason || "no reason recorded").replace(/\.\s*$/, "")}. Nothing about its checks is known.`,
    ];
  }
  return ["", `The repository's verify command, ${command}, ${check.ending} on this branch's tip.`];
}

/** A fence longer than any run of backticks in `text`, so the text cannot close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * The review text recorded when the verify command failed, under the same
 * four headings a model's certifying review has, so the card, the land gate
 * and a fix run's brief read it like any other rejection.
 */
export function checkRejectionText(check: PreReviewCheck): string {
  const tail = check.tail.trim();
  const fence = fenceFor(tail);
  const command = "`" + check.command + "`";
  return [
    "## Summary",
    `The repository's verify command, ${command}, ${check.ending || "failed"} on this branch's tip, so no model was asked to review it.`,
    "",
    "## Look at this first",
    tail
      ? "The command's output, under Risks."
      : "The command printed nothing; run it in the branch's checkout to see why.",
    "",
    "## Risks",
    ...(tail ? [fence, tail, fence] : ["The check fails."]),
    "",
    "## Verdict",
    "REJECT",
  ].join("\n");
}

/** What `autoReviewSkip` reads about a run that has just ended. */
export interface AutoReviewCandidate {
  /** `settings.localAutoReview`. */
  enabled: boolean;
  status: string;
  /** The run worked on a branch of its own, in a repository. */
  onBranch: boolean;
  /** Runs on that branch spawned against the local provider. */
  localRuns: number;
  /** A workflow instance holds the run; its own blocks decide what reviews it. */
  workflowMember: boolean;
  landed: boolean;
}

/**
 * Why a run that has just ended is not reviewed automatically, or null when it is.
 *
 * Only a branch a local model wrote: that branch cannot land without a frontier
 * approval, so the review is a step the operator would otherwise always take
 * by hand, and every other review stays a press. Only on `completed` and
 * `needs-review`: a failed or stopped run is somebody's to look at first, and
 * a parked one is not done. Never for a workflow member, whose review block —
 * or the operator's choice of none — already decides, and a second review
 * beside the block's would bill twice for one verdict.
 */
export function autoReviewSkip(c: AutoReviewCandidate): string | null {
  if (!c.enabled) return "automatic review is off in Settings";
  if (c.status !== "completed" && c.status !== "needs-review") return `the run ended ${c.status}`;
  if (!c.onBranch) return "the run has no branch of its own";
  if (c.localRuns === 0) return "no local model wrote on its branch";
  if (c.workflowMember) return "its workflow decides what reviews it";
  if (c.landed) return "it has already landed";
  return null;
}

/**
 * What the runs list says of an ended local run's review, or null when it has
 * nothing to say.
 *
 * Null while the run is going, whatever an earlier review of it said: a run
 * picked up after a rejection is being worked on, and "rejected" beside it
 * would be about a commit it is replacing. An ended run with a review says
 * that review's outcome. One without says "not reviewed" only where a review
 * is owed and still possible, which is `autoReviewSkip`'s reading of the run:
 * ended `completed` or `needs-review`, on a branch of its own, not landed.
 * Said of a stopped run or one with no branch it would be a warning nobody can
 * act on, on every row of a list.
 */
export function listedReviewOutcome(
  run: { terminal: boolean; status: string; onBranch: boolean; landed: boolean },
  review: CertifyingReview | null,
): ReviewOutcomeDTO | null {
  if (!run.terminal) return null;
  if (review) return reviewOutcome(review);
  const reviewedUnasked = run.status === "completed" || run.status === "needs-review";
  return reviewedUnasked && run.onBranch && !run.landed ? "unreviewed" : null;
}

/** `runs.origin` of a run started by Send back. One of `RUN_ORIGINS`. */
export const SEND_BACK_ORIGIN = "review-fix";

/** The review a fix round answers, reduced to what deciding its review's scope reads. */
export interface AnsweredReview {
  kind: string;
  runId: string;
  status: string;
  verdict: string | null;
  model: string | null;
  /** `run_reviews.checked_by`: `command` when no model wrote the rejection. */
  checkedBy: "command" | null;
  headSha: string | null;
  truncated: boolean;
  /** What it left out and did not read; null when that was not recorded. */
  unread: readonly string[] | null;
}

/**
 * Whether a fix round's review may read only what was committed since the
 * review it answers (`since`), or has to read the whole branch.
 *
 * Reading only the fix is the operator's trade (2026-12-05): 94 of 236 reviews
 * that week re-read a whole branch for a fix round, at 45% of review spend.
 * The approval still certifies the tip, so the branch's earlier commits are
 * vouched for by the rejection's reading of them and by nothing after it. That
 * is acceptable only where that reading was a frontier model's and covered
 * every changed line; every other case reads the whole branch as before,
 * because a fix round scoped against a reading nobody made lands work no model
 * read. A `reason` is said on the run's log; null means this is no fix round.
 * The git half — `from` still an ancestor of the tip, no merge since — is
 * `review.ts`'s, since it needs the repository.
 */
export function fixRoundScope(
  run: { origin: string | null; originRef: string | null; continuesRun: string | null },
  answered: AnsweredReview | null,
): { kind: "since"; from: string } | { kind: "whole"; reason: string | null } {
  if (run.origin !== SEND_BACK_ORIGIN || !run.originRef) return { kind: "whole", reason: null };
  const whole = (reason: string) => ({ kind: "whole" as const, reason: `Reviewing the whole branch: ${reason}.` });
  if (!answered) return whole("the review this fix round answers is gone");
  if (answered.kind !== "review" || answered.runId !== run.continuesRun) {
    return whole("what this fix round answers is not a review of the run it carries on");
  }
  if (answered.status !== "completed" || verdictOf(answered.verdict) !== "reject") {
    return whole("the review this fix round answers is not a finished rejection");
  }
  if (answered.checkedBy === "command") {
    return whole("the verify command rejected the earlier tip, so no model has read the branch");
  }
  if (!isFrontierReviewModel(answered.model)) {
    return whole(`the earlier review ran on ${answered.model}, which is not a frontier model`);
  }
  if (!answered.headSha) return whole("the earlier review recorded no commit");
  if (answered.truncated && (answered.unread === null || answered.unread.length > 0)) {
    return whole("the earlier review was not shown the whole branch and did not read all of what it was not shown");
  }
  return { kind: "since", from: answered.headSha };
}

/**
 * Whether a review pressed after a conflict resolution may read only the
 * resolution's own delta (`since`), or has to read the whole branch.
 *
 * The same trade as `fixRoundScope`, and on the same ground: an approval
 * certifies the commit the reviewer was shown and nothing after it
 * (`certificationRefusal`), so a resolution moving the tip is re-reviewed —
 * but only the resolution is new. Everything before the merge was read whole
 * by this review if it was a frontier model's reading of every changed line,
 * and what the merge brought in from the target was read when the target
 * landed. A review scoped against anything less lands lines no model read, so
 * every guard here falls toward the whole branch, which is the old cost.
 *
 * The approval, and only an approval: a rejection's findings belong in front
 * of the next reviewer, and scoping a review pressed on a rejected branch to
 * the resolution would hide them. The git half — the merge is the branch's
 * last word, and its first parent is the commit this review was shown — is
 * `resolveScopeDiff` in `review.ts`, since it needs the repository.
 */
export function resolveReviewScope(
  answered: AnsweredReview | null,
): { kind: "since"; from: string } | { kind: "whole"; reason: string | null } {
  if (!answered) return { kind: "whole", reason: "the approval the resolution sits on is gone" };
  if (answered.kind !== "review")
    return { kind: "whole", reason: "the row before the resolution is not a review" };
  if (answered.status !== "completed")
    return { kind: "whole", reason: "the review before the resolution did not finish" };
  if (verdictOf(answered.verdict) !== "approve")
    return { kind: "whole", reason: "the review before the resolution did not approve the branch" };
  if (answered.checkedBy === "command")
    return { kind: "whole", reason: "the verify command wrote it, so no model read the branch" };
  if (!isFrontierReviewModel(answered.model))
    return {
      kind: "whole",
      reason: `the review before the resolution ran on ${answered.model}, which is not a frontier model`,
    };
  if (!answered.headSha) return { kind: "whole", reason: "the review before the resolution recorded no commit" };
  if (answered.truncated && (answered.unread === null || answered.unread.length > 0))
    return {
      kind: "whole",
      reason: "the review before the resolution was cut and did not read all of what it was not shown",
    };
  return { kind: "since", from: answered.headSha };
}

/** One run in a send-back chain, reduced to what `sendBackChain` reads. */
export interface ChainRun {
  origin: string | null;
  prompt: string;
  continuesRun: string | null;
}

/**
 * How many fix rounds the branch has had, the brief the first of them
 * answered, and every run of the chain, newest first — walked back over
 * `continues_run` while each link was a send-back.
 *
 * The runs are what a send-back hands the board's tasks over from: the task is
 * linked to the run the chain began with and may be held by any link of it, a
 * fix run started before send-back linked tasks included.
 *
 * The original brief rather than the run's own prompt, because a fix run's
 * prompt already holds the review it answered, and a second round built on it
 * would nest every earlier review inside the next.
 */
export function sendBackChain(
  runId: string,
  get: (id: string) => ChainRun | null,
): { roundsUsed: number; originalPrompt: string | null; runIds: string[] } {
  let run = get(runId);
  let roundsUsed = 0;
  const runIds = run ? [runId] : [];
  while (run && run.origin === SEND_BACK_ORIGIN && run.continuesRun && !runIds.includes(run.continuesRun)) {
    roundsUsed += 1;
    const next = get(run.continuesRun);
    if (next) runIds.push(run.continuesRun);
    run = next;
  }
  return { roundsUsed, originalPrompt: run?.prompt ?? null, runIds };
}

/** What `sendBackRefusal` reads. */
export interface SendBackState {
  /** The branch carries a local model's work. */
  required: boolean;
  /** The review the press named, when it is this run's latest. */
  review: Pick<CertifyingReview, "status" | "verdict" | "headSha"> | null;
  tip: string | null;
  terminal: boolean;
  landed: boolean;
  /** A run that already carries this branch on. */
  carriedOnBy: string | null;
  roundsUsed: number;
  maxRounds: number;
}

/**
 * Why a rejected review cannot be sent back for a fix, or null when it can.
 *
 * The round cap is asked last, so a press refused for a reason the operator
 * can act on is told that reason rather than the cap.
 */
export function sendBackRefusal(s: SendBackState): string | null {
  if (!s.required) return "Only a branch a local model wrote is sent back from here.";
  if (!s.review) return "Only this run's latest review can be sent back.";
  if (!s.terminal) return "This run is still going. Send it back once it has ended.";
  if (s.landed) return "This run has already landed.";
  if (s.carriedOnBy) return `Run ${s.carriedOnBy.slice(0, 8)} already carries this branch on.`;
  if (s.review.status !== "completed") return "Only a finished review can be sent back.";
  const verdict = verdictOf(s.review.verdict);
  if (verdict === "escalate") {
    return "The review asked for your decision, not a fix. Decide, then carry the branch on from the new-run form.";
  }
  if (verdict !== "reject") return "Only a rejected review is sent back for a fix.";
  if (!s.tip || s.review.headSha !== s.tip) {
    return "The branch has moved since this review. Review it again before sending it back.";
  }
  if (s.roundsUsed >= s.maxRounds) {
    return (
      `This branch has had ${s.roundsUsed} fix round(s), the most Settings allows. ` +
      "Raise the limit, or carry it on from the new-run form."
    );
  }
  return null;
}
