import { db } from "./db";
import { repoPathFor, runDiff, type RunDiff } from "./diff";
import { git } from "./git";
import { verifyBranchForReview, verifyCommandOf } from "./land";
import type { FixChainDTO, LocalReviewDTO } from "./apiTypes";
import { certifyingReviewOf, type CertifyingReviewRow } from "./landState";
import {
  autoFixRounds,
  autoSendBackSkip,
  autoReviewSkip,
  listedReviewOutcome,
  SEND_BACK_ORIGIN,
  sendBackChain,
  sendBackRefusal,
  type ChainRun,
  type PreReviewCheck,
} from "./localCertification";
import { parseRunAgent } from "./agents";
import { normalizePolicy } from "./budget";
import { getLocalSignIn, localRunsOnBranch } from "./localProvider";
import {
  createRun,
  emitRunEvent,
  getRun,
  isShuttingDown,
  REVIEW_FIX_PRIORITY,
  TERMINAL_STATUSES,
  type RunRow,
} from "./orchestrator";
import { getAssist, latestAssist, recordCheckRejection, startReview, type ReviewOutcome } from "./review";
import { fixRunPrompt } from "./reviewBlock";
import { getSettings, type PermissionMode } from "./settings";
import { addTaskComment } from "./taskComments";
import { getTask, reopenRejectedTask, tasksLinkedToRun, updateTask, type TaskActor } from "./tasks";

/**
 * The review a local model's branch needs before it may land, driven from the
 * run's end rather than from a press, and the fix that answers a rejection.
 *
 * Three steps around the review `review.ts` already runs, and nothing new in
 * the review itself:
 *
 *   1. **The verify command first.** Land's command (`verifyCommandOf`), run by
 *      Land's check (`verifyBranchForReview`) on the branch tip. A failure is
 *      recorded as the review's rejection with no model asked, because paying a
 *      frontier model to read a branch whose tests fail buys a sentence the
 *      command already wrote. A pass, or a check that could not run, is told to
 *      the reviewer, who in `plan` mode cannot run most checks itself.
 *   2. **The review**, started when the run ends while `localAutoReview` is on
 *      — never for a workflow member, whose blocks decide (`autoReviewSkip`).
 *   3. **Send back**: a rejected review's press starts a run carrying the same
 *      branch on, briefed with the review, at most `localFixRounds` times per
 *      branch. That run is local, so when it ends step 1 runs again.
 *
 * The state a person can see while step 1 runs lives here, on `globalThis`:
 * no review row exists yet, and writing one early would hold an assist slot
 * for a check that spawns no model.
 */

/** Long enough for another check of the same slot to end, which `VERIFY_TIMEOUT_MS` bounds. */
const BUSY_WAIT_MS = 16 * 60_000;
const BUSY_POLL_MS = 5_000;
/**
 * How long an automatic review waits for an assist slot, or for the hold on
 * new work to lift, before it gives up and says so on the run's log. A press
 * of Review is the way back after that.
 */
const DOOR_WAIT_MS = 6 * 60 * 60_000;
const DOOR_POLL_MS = 30_000;

/** What the review card shows before a review row exists. */
export interface PreReviewState {
  checking: boolean;
  /** Why the last attempt for this run did not reach a review, or null. */
  error: string | null;
}

const g = globalThis as unknown as { __ufPreReviewV1?: Map<string, PreReviewState> };
const states = (g.__ufPreReviewV1 ??= new Map<string, PreReviewState>());

export function preReviewState(runId: string): PreReviewState {
  return states.get(runId) ?? { checking: false, error: null };
}

function log(runId: string, message: string): void {
  emitRunEvent({ runId, ts: Date.now(), kind: "log", payload: { message } });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether a local model's work is on this run's branch, so it cannot land unreviewed. */
export function certificationRequired(run: RunRow): boolean {
  return (
    run.repo_root !== null &&
    run.worktree_branch !== null &&
    localRunsOnBranch(run.repo_root, run.worktree_branch).length > 0
  );
}

function isWorkflowMember(runId: string): boolean {
  return (
    db().prepare("SELECT 1 FROM workflow_instance_runs WHERE run_id = ? LIMIT 1").get(runId) !==
    undefined
  );
}

/**
 * Called by the run loop once a run has its final status. Never throws and
 * never awaits on the caller's behalf: the loop is past its last write, and a
 * review is minutes long.
 */
export function afterRunEnded(runId: string, finalStatus: string): void {
  const run = getRun(runId);
  if (!run) return;
  const onBranch = run.isolation === "worktree" && run.repo_root !== null && run.worktree_branch !== null;
  const skip = autoReviewSkip({
    enabled: getSettings().localAutoReview,
    status: finalStatus,
    onBranch,
    localRuns: onBranch ? localRunsOnBranch(run.repo_root!, run.worktree_branch!).length : 0,
    workflowMember: isWorkflowMember(runId),
    landed: run.landed_at !== null,
  });
  if (skip) return;
  log(runId, "A local model wrote on this branch, so it is reviewed now that the run has ended.");
  void driveReview(runId, "auto").catch((err: unknown) => {
    log(runId, `The automatic review stopped: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * A press of Review on a branch a local model wrote. Starts the check and the
 * review behind it and returns at once when there is a verify command to run,
 * because that can take as long as `VERIFY_TIMEOUT_MS`; without one it is the
 * plain review and answers as `startReview` does.
 */
export async function pressReview(
  runId: string,
): Promise<ReviewOutcome | { ok: true; checking: true }> {
  const run = getRun(runId);
  if (!run) return { ok: false, reason: "No such run." };
  if (preReviewState(runId).checking) {
    return { ok: false, reason: "This branch is already being checked before its review." };
  }
  // A refusal left from an earlier press would otherwise sit under a review
  // that has since started.
  states.delete(runId);
  if (!verifyCommandOf(run)) return startReview(runId, { onSettled: (id) => autoSendBack(runId, id) });
  void driveReview(runId, "press").catch((err: unknown) => {
    states.set(runId, { checking: false, error: err instanceof Error ? err.message : String(err) });
  });
  return { ok: true, checking: true };
}

async function driveReview(runId: string, trigger: "auto" | "press"): Promise<void> {
  if (preReviewState(runId).checking) return;
  states.set(runId, { checking: true, error: null });
  const startedAt = Date.now();
  let check: PreReviewCheck | null;
  try {
    const before = await checkBeforeReview(runId);
    if (before.kind === "rejected") {
      states.delete(runId);
      return;
    }
    check = before.check;
  } catch (err) {
    states.set(runId, { checking: false, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  states.delete(runId);

  const auto = trigger === "auto";
  const deadline = Date.now() + DOOR_WAIT_MS;
  for (;;) {
    // An automatic review is somebody's absent press: it stands down for a
    // person's review, a pick-up, a run carrying the branch on, or the switch
    // turned off, rather than reviewing a branch nobody is waiting on.
    const wanted = () => !auto || stillWantedAuto(runId, startedAt);
    if (!wanted()) return;
    const started = await startReview(runId, {
      preCheck: check,
      stillWanted: wanted,
      // An automatic review is a billed child nobody pressed for, so it takes
      // the review block's terms: refused while new work is held, and never on
      // a model that is not a frontier one.
      refuseWhileHeld: auto,
      requireFrontier: auto,
      onSettled: (id) => autoSendBack(runId, id),
    });
    if (started.ok) return;
    const waitable = auto && (started.busy || started.held);
    if (!waitable || Date.now() > deadline || isShuttingDown()) {
      if (auto && !started.alreadyRunning) log(runId, `The automatic review did not start: ${started.reason}`);
      if (!auto) states.set(runId, { checking: false, error: started.reason });
      return;
    }
    await sleep(DOOR_POLL_MS);
  }
}

function stillWantedAuto(runId: string, since: number): boolean {
  const run = getRun(runId);
  if (!run || !TERMINAL_STATUSES.includes(run.status) || run.landed_at !== null) return false;
  if (!getSettings().localAutoReview) return false;
  const latest = latestAssist(runId, "review");
  if (latest && latest.created_at >= since) return false;
  return carriedOnBy(runId) === null;
}

type BeforeReview = { kind: "rejected" } | { kind: "go"; check: PreReviewCheck | null };

/** What `runPreReviewCheck` found: no command to run, or one that was asked and what it said. */
export type PreReviewRun =
  | { kind: "none" }
  | {
      kind: "ran";
      check: PreReviewCheck;
      diff: RunDiff;
      /** The tip it ran on, `diff.head` with the null the early return above ruled out removed. */
      headSha: string;
      /** The command was stopped by this app (a halt, a shutdown), so it says nothing about the branch. */
      aborted: boolean;
    }
  /** The caller's `alreadyRanOn` is this tip: nothing was run, and the diff read to find out is handed back. */
  | { kind: "unchanged"; diff: RunDiff };

/**
 * The repository's verify command on this run's branch tip, waiting out another
 * check that holds the checkout.
 *
 * Shared by the plain path above and the workflow review block, so both ask the
 * same command of the same checkout: the operator's own (`verifyCommandOf`),
 * never one a model chose. `stillWanted` ends the wait for a busy checkout, as
 * a halt or a switched-off setting should; the command itself is bounded by
 * `VERIFY_TIMEOUT_MS`. `alreadyRanOn` is the tip a caller holds a result for, so
 * a caller that polls does not run the command again on a branch that has not
 * moved.
 */
export async function runPreReviewCheck(
  runId: string,
  opts: { stillWanted: () => boolean; alreadyRanOn?: string | null },
): Promise<PreReviewRun> {
  const run = getRun(runId);
  if (!run) return { kind: "none" };
  const command = verifyCommandOf(run);
  if (!command) return { kind: "none" };
  // Nothing committed is `startReview`'s refusal to word; checking an empty
  // branch would only spend the command's time.
  const diff = await runDiff(runId);
  if (diff.kind === "none" || diff.files.length === 0 || !diff.head) return { kind: "none" };
  if (opts.alreadyRanOn === diff.head) return { kind: "unchanged", diff };

  log(runId, `Running the verify command on ${diff.branch ?? "this branch"} before its frontier review.`);
  let outcome = await verifyBranchForReview(run, command);
  const until = Date.now() + BUSY_WAIT_MS;
  while (outcome.busy && Date.now() < until && !isShuttingDown() && opts.stillWanted()) {
    await sleep(BUSY_POLL_MS);
    outcome = await verifyBranchForReview(getRun(runId) ?? run, command);
  }
  const check: PreReviewCheck = {
    command,
    ran: outcome.ran,
    passed: outcome.passed,
    ending: outcome.ending,
    tail: outcome.tail,
    reason: outcome.busy
      ? "another check held the branch's checkout for longer than one check may run"
      : outcome.reason,
  };
  return { kind: "ran", check, diff, headSha: diff.head, aborted: outcome.aborted === true };
}

async function checkBeforeReview(runId: string): Promise<BeforeReview> {
  const run = getRun(runId);
  const result = await runPreReviewCheck(runId, { stillWanted: () => true });
  if (!run || result.kind !== "ran") return { kind: "go", check: null };
  const { check, diff } = result;
  if (check.ran && !check.passed && !result.aborted) {
    const rejection = recordCheckRejection(run, check, {
      baseSha: diff.measuredFrom?.commit ?? diff.base,
      headSha: result.headSha,
      files: diff.files.length,
    });
    log(runId, `The verify command ${check.ending || "failed"}, so the branch was rejected without asking a model.`);
    // A rejection like any other, and sent back like one: what the command
    // printed is what the fix run is briefed with.
    autoSendBack(runId, rejection);
    return { kind: "rejected" };
  }
  return { kind: "go", check };
}

/** The run, if any, that already carries this run's branch on. */
function carriedOnBy(runId: string): string | null {
  const row = db()
    .prepare("SELECT id FROM runs WHERE continues_run = ? ORDER BY created_at DESC LIMIT 1")
    .get(runId) as { id: string } | undefined;
  return row?.id ?? null;
}

async function branchTip(run: RunRow): Promise<string | null> {
  const repo = run.repo_root ? repoPathFor(run.repo_root) : null;
  if (!repo || !run.worktree_branch) return null;
  const read = await git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${run.worktree_branch}`]);
  return read.ok && read.stdout ? read.stdout.trim() : null;
}

/** What the review card's Send back reads, and what a press is held to. */
export interface SendBackOffer {
  /** Null when a press would start a fix run. */
  refusal: string | null;
  /** The round a press would start, 1-based. */
  round: number;
  maxRounds: number;
}

/** Whether this run's latest review can be sent back, and why not. */
export async function sendBackOffer(runId: string, reviewId?: string): Promise<SendBackOffer> {
  const maxRounds = getSettings().localFixRounds;
  const run = getRun(runId);
  if (!run) return { refusal: "No such run.", round: 1, maxRounds };
  const latest = latestAssist(runId, "review");
  const review = latest && (reviewId === undefined || latest.id === reviewId) ? latest : null;
  const { roundsUsed } = sendBackChain(runId, chainRunOf);
  const refusal = sendBackRefusal({
    required: certificationRequired(run),
    review: review && { status: review.status, verdict: review.verdict, headSha: review.head_sha },
    tip: review ? await branchTip(run) : null,
    terminal: TERMINAL_STATUSES.includes(run.status),
    landed: run.landed_at !== null,
    carriedOnBy: carriedOnBy(runId),
    roundsUsed,
    maxRounds,
  });
  return { refusal, round: roundsUsed + 1, maxRounds };
}

function chainRunOf(id: string) {
  const run = getRun(id);
  return run && { origin: run.origin, prompt: run.prompt, continuesRun: run.continues_run };
}

/**
 * What each local run's latest review came to, for one page of the runs list.
 * A run that is not local has no entry.
 *
 * Read for the whole page rather than per row, because the list is polled
 * every four seconds over up to two hundred rows: one query for the reviews.
 * It asks git nothing, so it cannot say a branch moved after its review
 * (`ReviewOutcomeDTO`).
 */
export function localReviewsOf(rows: readonly RunRow[]): Map<string, LocalReviewDTO> {
  const out = new Map<string, LocalReviewDTO>();
  const local = rows.filter((run) => run.provider === "local");
  if (local.length === 0) return out;
  const reviews = latestReviewsOf(local.map((run) => run.id));
  for (const run of local) {
    const review = reviews.get(run.id);
    out.set(run.id, {
      outcome: listedReviewOutcome(
        {
          terminal: TERMINAL_STATUSES.includes(run.status),
          status: run.status,
          onBranch: run.repo_root !== null && run.worktree_branch !== null,
          landed: run.landed_at !== null,
        },
        review ? certifyingReviewOf(review) : null,
      ),
    });
  }
  return out;
}

/**
 * Where each run Send back started sits in its chain, for one page of the runs
 * list, which draws every round under the run the chain began with. A run that
 * is not a fix round has no entry.
 *
 * One query per link of the longest chain that leaves the page, which the
 * round caps keep to a handful. `round` is the gate's own count, so the round
 * drawn is the one the cap is asked with. The root is the run the oldest link
 * reached carries on, even when that run is gone: it is the key the rounds are
 * grouped by, and a round whose original was deleted still belongs with the
 * other rounds of it rather than becoming an original of its own.
 */
export function fixChainsOf(rows: readonly RunRow[]): Map<string, FixChainDTO> {
  const out = new Map<string, FixChainDTO>();
  const fixes = rows.filter((run) => run.origin === SEND_BACK_ORIGIN);
  if (fixes.length === 0) return out;
  const links = chainLinksOf(fixes);
  for (const run of fixes) {
    const chain = sendBackChain(run.id, (id) => links.get(id) ?? null);
    if (chain.roundsUsed === 0) continue;
    const oldest = chain.runIds[chain.runIds.length - 1];
    const link = links.get(oldest);
    out.set(run.id, {
      rootId: link?.origin === SEND_BACK_ORIGIN && link.continuesRun ? link.continuesRun : oldest,
      round: chain.roundsUsed,
    });
  }
  return out;
}

/**
 * Every link `sendBackChain` can reach from these runs, the ones off the page
 * included. `prompt` is what a send-back briefs from and nothing here reads
 * it, so it is left empty rather than fetched for every row of a poll.
 */
function chainLinksOf(rows: readonly RunRow[]): Map<string, ChainRun> {
  const links = new Map<string, ChainRun>(
    rows.map((run) => [run.id, { origin: run.origin, prompt: "", continuesRun: run.continues_run }]),
  );
  // A run a link names and the table no longer holds is asked for once.
  const asked = new Set<string>();
  for (;;) {
    const missing = new Set<string>();
    for (const link of links.values()) {
      const next = link.origin === SEND_BACK_ORIGIN ? link.continuesRun : null;
      if (next !== null && !links.has(next) && !asked.has(next)) missing.add(next);
    }
    if (missing.size === 0) return links;
    const ids = [...missing];
    for (const id of ids) asked.add(id);
    const found = db()
      .prepare(
        `SELECT id, origin, continues_run AS continuesRun FROM runs
          WHERE id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as Array<{ id: string; origin: string | null; continuesRun: string | null }>;
    for (const row of found) {
      links.set(row.id, { origin: row.origin, prompt: "", continuesRun: row.continuesRun });
    }
  }
}

/** `latestAssist(id, "review")` for many runs at once, without the review's text. */
function latestReviewsOf(runIds: readonly string[]): Map<string, CertifyingReviewRow> {
  const rows = db()
    .prepare(
      `SELECT run_id AS runId, id, status, verdict, head_sha, model, checked_by, truncated, unread_paths
         FROM run_reviews
        WHERE kind = 'review' AND run_id IN (${runIds.map(() => "?").join(",")})
        ORDER BY created_at DESC`,
    )
    .all(...runIds) as Array<CertifyingReviewRow & { runId: string }>;
  const latest = new Map<string, CertifyingReviewRow>();
  for (const row of rows) {
    if (!latest.has(row.runId)) latest.set(row.runId, row);
  }
  return latest;
}

/**
 * Start the fix run a rejected review asks for.
 *
 * The workflow review block's fix round, pressed by a person: the same branch
 * carried on, on the run's own provider, model, agent and guards — never
 * wider — briefed with the original task and the review. The press names the
 * review it read, so a review that has been superseded since the card was
 * drawn is refused rather than answered.
 */
export async function sendBack(
  runId: string,
  reviewId: string,
  how: { automatic: boolean } = { automatic: false },
): Promise<{ ok: true; runId: string } | { ok: false; reason: string }> {
  const offer = await sendBackOffer(runId, reviewId);
  if (offer.refusal) return { ok: false, reason: offer.refusal };
  // Read again after the awaits above, and nothing awaited from here to the
  // create: a second press racing this one is refused by `carriedOnBy` there.
  const run = getRun(runId);
  const review = getAssist(reviewId);
  if (!run || !review || carriedOnBy(runId)) {
    return { ok: false, reason: "This branch changed hands while the press was checked. Reload and try again." };
  }
  // Refused here rather than left to the fix run's first cycle, which would
  // fail it before any work and leave the round spent on nothing.
  if (run.provider === "local" && !getLocalSignIn()) {
    return { ok: false, reason: "The local model is signed out. Sign in under Settings, then send it back." };
  }
  const chain = sendBackChain(runId, chainRunOf);
  const stored = JSON.parse(run.budget) as { permissionMode?: PermissionMode };
  // The board's tasks go with the work. Reopened from the rejected chain first
  // and linked to the fix run, which claims them as it starts — inside
  // `createRun`, so nothing is awaited from here to there. Left with the run
  // that was rejected, a task is held by a run that has ended, and the fix run
  // can neither claim it nor close it (its `complete_task` is refused), which
  // is how the first send-back on this install ended `needs-review`.
  const handOver = reopenChainTasks(chain.runIds);
  let fix: RunRow;
  try {
    fix = createRun({
      folder: run.folder,
      prompt: fixRunPrompt(
        chain.originalPrompt ?? run.prompt,
        review.text ?? "",
        offer.round,
        offer.maxRounds,
        review.checked_by === "command" ? "command" : "review",
      ),
      model: run.model,
      provider: run.provider,
      permissionMode: stored.permissionMode,
      isolate: true,
      agent: parseRunAgent(run.agent),
      budget: normalizePolicy(stored),
      dependsOn: [{ runId: run.id, edge: "on-finish", continueBranch: true }],
      origin: SEND_BACK_ORIGIN,
      originRef: review.id,
      taskIds: handOver.map((h) => h.taskId),
      priority: REVIEW_FIX_PRIORITY,
    });
  } catch (err) {
    restoreClaims(handOver);
    return { ok: false, reason: `The fix run could not be started: ${err instanceof Error ? err.message : String(err)}` };
  }
  log(
    runId,
    `Sent back${how.automatic ? " automatically" : ""} for fix round ${offer.round} of ${offer.maxRounds}: run ${fix.id.slice(0, 8)} carries this branch on.`,
  );
  noteHandOver(
    handOver,
    fix.id,
    `Run ${runId.slice(0, 8)}'s work was rejected by its review and sent back${how.automatic ? " automatically" : ""} ` +
      `(fix round ${offer.round} of ${offer.maxRounds}). `,
    // The operator's name, because theirs was the press — or, for an automatic
    // round, the setting that stood in for it. A task has no author for this
    // app acting alone, and the note says which it was.
    { kind: "operator" },
  );
  return { ok: true, runId: fix.id };
}

/**
 * Send a rejected local branch back on its own, while it has automatic fix
 * rounds left: `settings.localAutoFixRounds`, of `localFixRounds` in all.
 *
 * Called by the two doors a local branch's review starts through, once the
 * review's row is written, and after a verify command's rejection. Never
 * awaited by them and never throws, for `afterRunEnded`'s reason: the review is
 * over, and a send-back that cannot start is a sentence on the run's log, not
 * a failure of the review. It takes the button's own `sendBack`, so every
 * refusal a press meets — a branch that moved, a run carried on, the local
 * model signed out, rounds spent — is met here too; `autoSendBackSkip` decides
 * only what is the automatic round's own.
 */
export function autoSendBack(runId: string, reviewId: string): void {
  void (async () => {
    const review = getAssist(reviewId);
    if (!review || review.run_id !== runId || review.kind !== "review") return;
    const settings = getSettings();
    const skip = autoSendBackSkip({
      verdict: review.verdict,
      workflowMember: isWorkflowMember(runId),
      roundsUsed: sendBackChain(runId, chainRunOf).roundsUsed,
      automaticRounds: autoFixRounds(settings.localFixRounds, settings.localAutoFixRounds),
      totalRounds: settings.localFixRounds,
    });
    if (skip) {
      if (!skip.quiet) log(runId, skip.reason);
      return;
    }
    const sent = await sendBack(runId, reviewId, { automatic: true });
    if (!sent.ok) log(runId, `The automatic send-back did not start: ${sent.reason}`);
  })().catch((err: unknown) => {
    log(runId, `The automatic send-back stopped: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * One board task a fix round moved, or tried to — Send back's and a workflow
 * review block's alike, which is why these helpers are exported.
 */
export interface HandedTask {
  taskId: string;
  /** Who held it before, so a fix run that could not be created gives it back. */
  heldBy: string | null;
  reopened: boolean;
  /** Why it was left where it was, when it was not reopened. */
  why: string | null;
}

/**
 * Reopen every task the chain's runs were linked to that one of them still
 * holds or closed, through the review block's own rule (`rejectedWorkReopen`):
 * a task another run holds or closed, one the operator holds, and one the
 * operator dropped are left as they are, and the comment says which.
 */
export function reopenChainTasks(chainRunIds: readonly string[]): HandedTask[] {
  const seen = new Set<string>();
  const handed: HandedTask[] = [];
  for (const runId of chainRunIds) {
    for (const link of tasksLinkedToRun(runId)) {
      if (link.status === null || seen.has(link.id)) continue;
      seen.add(link.id);
      const before = getTask(link.id);
      const result = reopenRejectedTask(link.id, chainRunIds);
      handed.push({
        taskId: link.id,
        heldBy: before?.status === "claimed" ? before.claimedByRunId : null,
        reopened: result.ok && result.reopened,
        why: !result.ok ? result.error : result.reopened ? null : result.why,
      });
    }
  }
  return handed;
}

/**
 * Give a claim back to the run that held it when the fix run it was reopened
 * for could not be created. A task the rejected run had closed as done stays
 * open: putting the tick back would be this app restating a completion the
 * review just turned down.
 */
export function restoreClaims(handed: readonly HandedTask[]): void {
  for (const h of handed) {
    if (!h.reopened || !h.heldBy) continue;
    updateTask(h.taskId, { status: "claimed", claimRunId: h.heldBy }, { kind: "operator" });
  }
}

/**
 * Say on each task what the fix round did with it. `lead` names who sent the
 * branch back; `actor` is who the note is written as.
 */
export function noteHandOver(
  handed: readonly HandedTask[],
  fixRunId: string,
  lead: string,
  actor: TaskActor,
): void {
  const fix = fixRunId.slice(0, 8);
  for (const h of handed) {
    const task = getTask(h.taskId);
    const state = !h.reopened
      ? `Run ${fix} carries the branch on, but this task was left ${task?.status ?? "as it was"} because ${h.why ?? "no reason was recorded"}.`
      : task?.claimedByRunId === fixRunId
        ? `Run ${fix} now holds this task.`
        : `Run ${fix} carries the branch on and claims this task when it starts.`;
    addTaskComment(h.taskId, { body: lead + state }, actor);
  }
}
