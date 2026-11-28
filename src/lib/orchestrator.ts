import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import {
  CLAUDE_BIN,
  CODEX_BIN,
  PI_BIN,
  BWRAP_BIN,
  CODEX_HOME,
  CLAUDE_CONFIG_DIR,
  GITHUB_TOKEN,
  MCP_SELF_URL,
  OTLP_SELF_URL,
  WORKSPACE_MOUNTS,
  WORKSPACE_SLOT_PATHS,
  githubTokenFor,
  matchFolderKey,
  mountById,
  spawnCommand,
  type WorkspaceMount,
} from "./config";
import { addWorktree, git, gitFailureReason, gitSync, headBranchOf, isSlotDirectory } from "./git";
import { runTrailers, stampBranchCommits } from "./runTrailers";
import { runningVerifyChildren } from "./landGate";
import { withRepoAdmin } from "./repoLock";
import { checkoutWriter, type CheckoutOwner } from "./checkoutClaim";
import { dataDirRefusal, mayWriteDataDir, requireDataDir } from "./serverLock";
import { childCredentials, chownForChild, deprioritiseChildForOom } from "./privsep";
import { currentManagedConfinement, currentSandbox, sandboxRefusal } from "./sandbox";
import { STACKS_STATE_DIR, agentEnvironment, readReceipts, stackGrants, type StackReceipt } from "./stacks";
import {
  MAX_STACK_WAITS_PER_RUN,
  decideStackWait,
  releaseStackWait,
  stackResumeNotice,
  stackWaitOf,
  type StackWaitRequest,
} from "./stackRequests";
import {
  ensureSandboxExcludesFile,
  ensureSandboxMountPoints,
  sweepSandboxTreeRoot,
  type MountPointResult,
  type SweptMountPoints,
} from "./sandboxMountPoints";
import { baselineFrom, taskSignature, type CostBaseline } from "./costBaseline";
import { continuationRival, type Continuer } from "./branchRival";
import { db } from "./db";
import {
  getSettings,
  limitConfig,
  newWorkPaused,
  type PermissionMode,
} from "./settings";
import {
  type BudgetPolicy,
  type BudgetStopCode,
  type BudgetVerdict,
  type GuardSnapshots,
  type GuardWindows,
  type RunProgress,
  LIVE_ENFORCEABLE_CODES,
  RESUME_MARGIN_MS,
  carriesFractionGuard,
  cycleCapReason,
  enforceableForRun,
  evaluateBudget,
  fractionGuardRefusal,
  guardEnding,
  guardWindowsOf,
  normalizePolicy,
  planReadingAgeMs,
  tighterHeadroom,
} from "./budget";
import { installBudgetReading, installBudgetRefusal } from "./installBudget";
import {
  lastScanReadFailures,
  readCompactions,
  scanUsage,
  sessionTranscriptPresence,
  sessionTranscriptResolver,
  type CompactionBoundary,
  type UsageEntry,
} from "./transcripts";
import { totalTokens } from "./pricing";
import { buildSnapshot, type UsageSnapshot } from "./windows";
import { planUsage } from "./planUsage";
import {
  ingestTokenFor,
  revokeIngestTokens,
  telemetrySpendSince,
  type TelemetrySpend,
} from "./otlp";
import { parseRunAgent, sessionAgentArgs, type AgentDefinition } from "./agents";
// The board's half of a run, and the two modules it needs. Both of these import
// this one back, which is the shape `cycleInvocation.ts` and `notify.ts` already
// have with it: nothing here is read at module evaluation, only inside
// `createRun` and `startRun`, so the partial namespace a cycle hands over
// during load is never the one anything reads.
import {
  mintRunCapability,
  removeMcpConfig,
  writeMcpHeaders,
  revokeRunCapabilities,
  turnCostOf,
  writeMcpConfig,
} from "./chat";
import {
  recordRunTasks,
  recordTaskClaimAsked,
  tasksLinkedToRun,
  unaskedTaskClaims,
  updateTask,
} from "./tasks";
import { enabledPluginDirs, pluginDirArgs } from "./plugins";
import {
  ensureTokenEconomizerCatalog,
  seedTokenEconomizerSlot,
  tokenEconomizerFor,
  type SlotSeed,
} from "./tokenEconomizer";
import {
  forgetContextCheck,
  sampleCodexContext,
  sampleContext,
} from "./contextSamples";
import { fileCostNotice } from "./fileCostNotice";
import { tmpdirNotice } from "./tmpdirNotice";
import { WORKTREE_STORE_DIR } from "./worktreeStoreDir";
import { prepareReadGuard } from "./readGuard";
// The `pkill`/`killall` denial for the provider that cannot carry one on an
// argv. Beside the read guard because it is the same kind of thing — something
// generated on disk for a cycle to pick up — and unlike it in the one way that
// matters: an unavailable read guard logs, an unavailable denial refuses.
import { prepareCodexRules } from "./codexRules";
import { prepareCodexCycleHome, releaseCodexCycleHome } from "./codexCycleHome";
import { prepareCodexInstructions } from "./codexInstructions";
import {
  codexGuardSnapshot,
  codexUsage,
  codexWallBoundary,
  invalidateCodexUsage,
} from "./codexAccount";
import {
  beginCodexCycle,
  codexCycleTracked,
  endCodexCycle,
  noteCodexThread,
  readCodexCycle,
  readCodexCycleSince,
  takeCodexSampleAdvance,
} from "./codexRollout";
import { cycleEffort, getLocalSignIn, LOCAL_TOKEN_PLACEHOLDER, type LocalSignIn } from "./localProvider";
import {
  PI_CYCLE_MARK_ENV,
  PI_DEFAULT_CONTEXT_TOKENS,
  PI_SESSIONS_DIR,
  killPiCycleLeftovers,
  piCycleArgs,
  piCycleEnv,
  piCycleMark,
  piGateRules,
  piOperatorRules,
  piSandboxRefusal,
  piSessionStanding,
  piSkippedRules,
  preparePiCycleDir,
  releasePiCycleDir,
  type PiCycleDir,
} from "./piCycle";
import { prepareVaultSkill, SEARCH_SCRIPT_CANDIDATES, vaultWritableBy } from "./vaultSkill";
import {
  noteLiveTick,
  noteLiveTickFailure,
  noteSweep,
  noteSweepFailure,
  opsLog,
  recordOpsEvent,
} from "./ops";
// The outbound half of the same projection `logLifecycle` performs. It imports
// this module's types back, which is why that import is `import type` there: a
// runtime cycle between the run loop and a notifier would be one more thing
// that can fail at module load, and there is nothing here it needs at runtime.
import { notifyLifecycle } from "./notify";
// The log's own extraction of what a tool call is about, so the parser retains
// the same line for a call whose result comes back an error. Client-safe and
// pure; the dependency runs the permitted way round.
import {
  clipHookEvent,
  clipToolInput,
  cutTo,
  MAX_HOOK_FIELD_CHARS,
  MAX_LOG_CHARS,
  toolArgs,
} from "./logLine";
// Same direction, same reason: the cycle deadline says how long it waited in
// the words the run page already uses for every other span.
import { fmtDuration, shortId } from "./format";
import { isJsonObject, jsonKind } from "./http";
import {
  RUN_PROVIDER_LABEL,
  pausedMsAt,
  providerReportsSpend,
  type QueueBlockerDTO,
  type RunDependencyDTO,
  type RunEndingCode,
  type RunProviderDTO,
  type LiveSubagentsDTO,
  type RunEventDTO,
  type RunTaskDTO,
  type RunToolActivityDTO,
  type SandboxStateDTO,
} from "./apiTypes";
import {
  BACKGROUND_WAIT_ENV,
  backgroundWaitCeiling,
  operatorBackgroundWait,
  stoppedTasksNotice,
} from "./backgroundWork";
import { TASK_LIFECYCLE_MESSAGES } from "./runTasks";
import {
  NO_SUBAGENTS,
  backgroundSubagents,
  foldSubagentEvent,
  subagentSummary,
  type SubagentFold,
} from "./liveSubagents";
import { recordGitDirBaseline, settleGitDirWatch } from "./gitDirRead";
import {
  STDERR_TAIL_LIMIT,
  clipReason,
  buildArgs,
  buildCodexArgs,
  cycleBudgetIsHeadroom,
  cycleBudgetUSD,
  clipCliSentence,
  cycleDidNoWork,
  cycleEnding,
  cycleEnvPins,
  nextPrompt,
  priorReadsNotice,
  startsFresh,
  refusedWithoutApiCall,
  startupFailureSentence,
  buildPiArgs,
  piCycleDenials,
  piSystemPrompt,
  type CycleAdapter,
  type IterationResult,
} from "./cycleInvocation";
import { priorReadsFor, recordLiveSiblings } from "./priorReads";
import {
  findProjectNote,
  projectNoteNotice,
  resolveVaultPointer,
  vaultPointerNotice,
  type ProjectNote,
  type VaultPointer,
} from "./vaultPointer";

/**
 * Runs Claude Code headlessly against a folder, iteration by iteration, and
 * stops when the budget policy says to.
 *
 * The loop shape is deliberate. Claude Code's `--print` mode is a single
 * request/response; there is no way to pause it partway and ask "should I keep
 * going?". So the budget check lives *between* iterations: each iteration is an
 * atomic unit of spend, and the guard decides whether to start the next one.
 * Cost is read from the `result` event Claude Code emits, which is the same
 * figure the CLI reports — we do not re-derive it from token counts, because
 * the CLI already accounts for cache TTLs and any plan-specific rates.
 *
 * A run whose policy asks for live enforcement gets a second check on a timer
 * while a cycle is in flight, and is killed when one trips. That does not
 * change the shape above — the between-cycles check is still the only exact
 * one, and it is what a `live` run falls back to when nothing trips mid-cycle.
 * What it costs is the in-flight cycle's work and its self-reported cost;
 * `reconcileKilledCycle` recovers an estimate of the latter from transcripts.
 */

export type RunStatus =
  /**
   * Waiting for the runs it was told to start after, and holding nothing while
   * it waits: no folder, no checkout slot, no concurrency slot, and absent from
   * `activeRuns()`. It becomes `queued` — and only then takes a claim on
   * anything — when `releaseDependents` decides its dependencies have settled.
   */
  | "waiting"
  | "queued"
  | "running"
  /** Stepped aside for a full 5-hour window; the sweeper will re-queue it. */
  | "paused"
  /**
   * Asked for a stack with `request_stack` and is parked until the operator
   * installs it or declines it.
   *
   * A park on `paused`'s model, and a park on a different clock: nothing here
   * clears on its own. Stacks are applied only at boot, from a read-only bind of
   * the host's `./stacks`, so the wait ends when a person writes a `stack.json`
   * and restarts the container — or presses Decline — and `releaseStackWaits`
   * re-queues the run through `promoteQueued` with a notice saying which. Like
   * a parked run it keeps its checkout and yields its folder, its waiting time
   * is closed into `paused_ms` rather than counted as worked, and the cycle that
   * asked is refunded within `MAX_STACK_WAITS_PER_RUN`. Unlike one it survives a
   * restart whatever its age, because the restart is what it is waiting for,
   * and it notifies, because only a person can end it.
   */
  | "waiting-for-stack"
  | "completed"
  /**
   * The agent judged it could not finish the task and said so.
   *
   * A fourth ending, and the only one in the ladder that is a statement about
   * the *task* rather than about the machine. `completed` is written both for a
   * run that replied DONE and for one that used up its cycle cap, and
   * `maxIterations` defaults to 1 — so before this existed a run that met a wall
   * it could not pass was filed green beside runs that did the job. Not
   * `failed`, which is where something went wrong; not `stopped`, which is a
   * person or a rule they configured deciding; not `blocked`, which is refused
   * before its first work cycle. This one worked, spent money, and reached a
   * judgement worth a person's attention.
   */
  | "needs-review"
  | "stopped"
  | "failed"
  | "blocked"
  /**
   * Set to start only if a run failed, and that run did not — or behind a run
   * that was itself not needed. Never started, spent nothing, and is not
   * `blocked`: nothing went wrong, and an instance with one reads finished.
   */
  | "not-needed";

export interface RunRow {
  id: string;
  /** The folder the operator picked. Stays truthful even when isolated. */
  folder: string;
  prompt: string;
  model: string | null;
  /**
   * Which agent CLI this run's cycles are spawned as. `null` is "no door named
   * a provider": a row older than the column, a dreaming run, a workflow node
   * or chat proposal that named none, a `POST /api/runs` body that sent none,
   * or a review fix round carrying on a run that had none.
   *
   * The run page says "not recorded" for it, because nobody chose a CLI. Every
   * reader that spawns, names or meters the CLI reads it as Claude Code, because
   * that is what `selectCycleAdapter` spawns it as: `handResumeCommand` says why
   * that reading is safe, and `providerReportsSpend` counts its spend.
   */
  provider: RunProviderDTO | null;
  status: RunStatus;
  budget: string;
  baseline: string | null;
  max_iterations: number;
  iterations: number;
  created_at: number;
  /** Higher goes first; `created_at` breaks every tie. Default 0. */
  priority: number;
  started_at: number | null;
  finished_at: number | null;
  stop_reason: string | null;
  exit_code: number | null;
  spent_usd: number;
  spent_tokens: number;
  /**
   * The id the run's own CLI issued for its conversation — Claude Code's session
   * id, or a Codex thread id for a `codex` run — persisted so a run survives a
   * restart. Which kind is read off `provider`, since a run never changes it.
   */
  session_id: string | null;
  /** Where the agent actually runs — the worktree when isolated, else `folder`. */
  work_dir: string | null;
  isolation: "none" | "worktree" | null;
  /** The repository a checkout was cut from; null unless the run was given one. */
  repo_root: string | null;
  /**
   * The repository `folder` is in, checkout or not. Read by repository spend,
   * the per-repository readout and the prior-read pointer, and never in
   * `repo_root`'s place: a run with isolation off has one
   * of these and no checkout. Null before the plan is made, and on rows older
   * than the column.
   */
  folder_repo: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  /**
   * Commit the worktree branched from, for the handoff diff range.
   *
   * For a run continuing another's branch this is the *chain's* base, copied
   * forward from the predecessor rather than taken from its tip: every diff,
   * every review and the merge itself are `<base>...<branch>`, so anchoring on
   * the tip would show and land only the last link's work.
   */
  worktree_base: string | null;
  /**
   * Branch the operator had checked out when the run was created — the branch
   * this run's work is meant to land *into*. A commit is not enough: it names
   * where the work started, not where it belongs, and "merge into whatever you
   * have checked out right now" is a guess the app should not make.
   */
  worktree_base_branch: string | null;
  /**
   * The run whose branch this one carries on, or null for a branch of its own.
   *
   * Recorded at admission while the rest of the isolation columns are still
   * null — see the schema note in `db.ts`. It is what tells `ensureWorktree`
   * the branch already exists, and what tells `landState` that more than one
   * run has commits on it.
   */
  continues_run: string | null;
  /** When this tool merged the branch into its target. Null means never. */
  landed_at: number | null;
  landed_into: string | null;
  landed_strategy: string | null;
  /** Branch tip at that moment — the only proof a squash took these commits. */
  landed_tip: string | null;
  /** The commit a squash made on the target; null for a merge. See `isLandedTip`. */
  landed_commit: string | null;
  /**
   * The pull request Deliver opened from this run, and when. Null means never.
   * Read per branch rather than per run; see `deliveredPullRequest`.
   */
  delivered_pr_url: string | null;
  delivered_pr_number: number | null;
  delivered_at: number | null;
  /** The branch tip the newest push to that pull request carried. See `deliveredPullRequest`. */
  delivered_tip: string | null;
  /** Paused runs: when to look again. A hint, not a promise — see sweepPaused. */
  resume_at: number | null;
  paused_at: number | null;
  /** Every park this run has taken, of either kind. Never reset. */
  pause_count: number;
  /**
   * Refusals this run has parked to wait out, which is what
   * `MAX_PAUSES_PER_RUN` caps. A subset of `pause_count`, and unlike it zeroed
   * by `reopenRun` — see that constant.
   */
  refusal_pauses: number;
  /**
   * Work cycles a live guard cut short and the loop refunded to `iterations`,
   * which `MAX_PAUSES_PER_RUN` also caps. Only ever increases.
   */
  guard_refunds: number;
  /**
   * Parks for a stack, each refunding the cycle it ended, which
   * `MAX_STACK_WAITS_PER_RUN` caps. Only ever increases.
   */
  stack_waits: number;
  /**
   * Work cycles the removed context ceiling ended early and the loop refunded.
   * Nothing writes it since that ceiling went; kept so the refunds already on
   * a row still count in `refundedCyclesOf`.
   */
  early_ends: number;
  /**
   * Work cycles the provider refused after they had spent, and the loop
   * refunded on a park or a transient retry. Only ever increases.
   */
  worked_refunds: number;
  /**
   * Parked milliseconds already closed off. Open parks are not in here — the
   * total at any instant is this plus `now - paused_at` while `paused_at` is
   * set. The duration guard subtracts it, because `maxDurationMinutes` caps
   * worked minutes rather than wall clock.
   */
  paused_ms: number;
  done_retriggers: number;
  /**
   * Whether the last work cycle replied DONE. `completed` covers both that and
   * a run that merely used up its cycle cap, and the two need different first
   * prompts when the run is picked up again — see `reopenPrompt`.
   */
  reported_done: number;
  /**
   * Work cycles a validator has bought this run past its own cycle cap.
   *
   * Only ever increases, and is compared against `maxValidationCycles` rather
   * than against anything the model can move — `validation.ts` carries why the
   * bound has to exist at all: `maxIterations` and `maxDurationMinutes` are the
   * only two monotone termini, so an extension with no limit is a run nothing
   * ends. Read off the row and never off a local, so a run picked up after a
   * restart meets the limit it was already under.
   */
  validation_cycles: number;
  /**
   * The start of the earliest work cycle whose boundary never read the task
   * checks' verdicts, because the loop left above it — a park or a guard. The
   * first boundary after the pick-up reads from here rather
   * than from its own cycle's start. Null once a boundary has read, and cleared
   * by `reopenRun`, which starts a fresh segment.
   */
  verdicts_unread_since: number | null;
  /**
   * What the agent said when it reported it could not finish, clipped to
   * `MAX_NEEDS_REVIEW_REASON`.
   *
   * Describes *the ending this row currently records*, which is `stop_reason`'s
   * invariant — so the loop writes null on every other ending and `reopenRun`
   * clears it, or a reopened run that ends without re-entering the loop would
   * carry a reason describing an ending two segments old.
   */
  needs_review_reason: string | null;
  /**
   * How the ending this row records came about — see `RunEndingCode`.
   *
   * `needs_review_reason`'s invariant, for its reason: written by every branch
   * that settles a final status, null on a park (a parked run has not ended)
   * and cleared by `reopenRun` and by a revival. Null on rows older than the
   * column, and never derived from `stop_reason`.
   */
  ending_code: RunEndingCode | null;
  /**
   * The operator's next message, waiting for the next spawn. Set by
   * `reopenRun`, cleared by the loop as soon as it is delivered.
   */
  follow_up: string | null;
  /**
   * 1 when `follow_up` is the operator's own note, 0 when this app resolved it
   * for the session the run was about to resume. Written with `follow_up`
   * wherever that is written, and read only when that session's transcript is
   * gone: the note survives the restart, the resolved text does not.
   */
  follow_up_is_note: number;
  /**
   * The work cycle currently in flight, or null when no child is running.
   *
   * Deliberately not `iterations`, which is written only when a cycle returns
   * and must go on meaning "cycles completed" — the guard reads it. This is the
   * same number one tick earlier, so a run in its first cycle can say so
   * instead of reading `0/N` like a run that never started.
   */
  active_iteration: number | null;
  /**
   * When the cycle named by `active_iteration` was spawned, or null between
   * cycles. Written and cleared with it, always.
   *
   * The bound `telemetrySpendSince` needs to report what a cycle in flight has
   * cost *so far* without re-counting the cycles already in `spent_usd`. A run's
   * own live guard reads that bound off a local in `startRun`'s frame; anything
   * asking about a different run — a workflow instance's guard is the only such
   * caller — has nowhere but the row to read it from. Only meaningful while the
   * row is `running`: nothing clears it when the container dies mid-cycle, the
   * same caveat `active_iteration` carries.
   */
  active_started_at: number | null;
  /**
   * The `--max-budget-usd` that cycle was spawned with, or null when it was
   * handed none. Written and cleared with `active_started_at`. The cap on what
   * that cycle's telemetry may add to a figure another run is judged by — see
   * `inFlightCostForOthers`.
   */
  active_budget_usd: number | null;
  /**
   * Spend recovered from transcripts for cycles killed before Claude Code
   * reported theirs. Never added into `spent_usd`; the two are shown side by
   * side and summed only where a total is wanted.
   */
  spent_usd_est: number;
  spent_tokens_est: number;
  /**
   * The CLI's last `total_cost_usd` for this run, or null — what the next
   * resumed cycle's figure is measured from. See `cycleSpendOf`.
   */
  session_cost_usd: number | null;
  /**
   * The agent this run was started **as**, as the whole JSON definition rather
   * than an id — see the column note in `db.ts`. Null is the ordinary run. Read
   * through `parseRunAgent`, never parsed at a call site.
   */
  agent: string | null;
  /**
   * What a `Read` of this folder's largest files costs, frozen at creation and
   * put on every cycle's `--append-system-prompt` unchanged.
   *
   * Frozen because the appended prompt is part of the cached prefix — see the
   * column note in `db.ts` and `fileCostNotice.ts`. Null on every run created
   * before the column, and on any run whose folder could not be walked, and both
   * mean the same thing: this run's prompt is exactly what it was before.
   */
  file_cost_notice: string | null;
  /**
   * What `$TMPDIR` holds in this run's sandboxed Bash commands, frozen at
   * creation and put on every cycle's `--append-system-prompt` unchanged, after
   * the price list. Null on every run created before the column, a Codex run, and
   * any run for which the value could not be derived — see `tmpdirNotice.ts`,
   * which carries why none of them is given a guess.
   */
  tmpdir_notice: string | null;
  /**
   * A local run's path-scoped operator rules that none of its repository's
   * files matched when it began, as a JSON array of file names; its cycles
   * leave those out of the appended prompt (`piSkippedRules`). Frozen for
   * `file_cost_notice`'s reason. Null on a run that is not local, one created
   * before the column and one that has not started, and null skips nothing.
   */
  pi_skipped_rules: string | null;
  /** `'none'` for a run started without auto-memory, project note or vault pointer; null otherwise. */
  knowledge: string | null;
  /**
   * 1 when this run ended because the server went down under it, rather than
   * for any reason of its own. Cleared when it is picked up again.
   */
  restart_closed: number;
  /**
   * 1 when the shutdown that set `restart_closed` found this run's child still
   * running, so its last cycle was cut off rather than never started. Cleared
   * with `restart_closed`. See the column note in `db.ts`.
   */
  restart_cut_cycle: number;
  /**
   * When an operator set this run aside, or null. Both bulk pick-ups skip a run
   * that carries one; picking it up on its own page clears it. Says nothing
   * about how the run ended — see the column note in `db.ts`.
   */
  set_aside_at: number | null;
  /**
   * Which gate this run came through, recorded rather than deduced. Null only
   * for rows written before the column existed.
   */
  origin: RunOrigin | null;
  /** The record that authorised it: a proposal, an instance, a schedule. */
  origin_ref: string | null;
  /**
   * When an operator last put this terminal run back in the queue, and so the
   * floor below which a task check belongs to an earlier segment — see
   * `verdictsToActOn`.
   */
  reopened_at: number | null;
  /** `gitDirWatch.ts`'s `GitDirBaseline` as JSON, taken once before the first cycle. */
  git_dir_baseline: string | null;
  /** `gitDirWatch.ts`'s `GitDirReport` as JSON, written after each terminal status. */
  git_dir_report: string | null;
}

/**
 * The routes a run can arrive from.
 *
 * Five, and three of them start an agent with nobody at the keyboard — which is
 * the whole reason this is a column. Picking a finished run up again is
 * deliberately *not* a sixth value: `reopenRun` creates nothing, so recording
 * it here would overwrite the one fact the column exists to hold while
 * `created_at` went on pointing at the original creation. It lands on
 * `runs.reopened_at`, and on the request log beside it.
 */
export const RUN_ORIGINS = [
  /** The new-run form: a person filled it in and pressed Start. */
  "form",
  /** An approved chat proposal. `origin_ref` is the proposal. */
  "chat",
  /** A press of Run on a saved workflow. `origin_ref` is the instance. */
  "workflow",
  /** An orchestrator block's own decision. `origin_ref` is the block's node. */
  "orchestrator-block",
  /** A schedule firing with nobody present. `origin_ref` is the schedule. */
  "schedule",
  /**
   * Send back on a rejected review of a local model's branch: a person's press,
   * answered by a run carrying that branch on. `origin_ref` is the review.
   * Read by `sendBackChain` to count a branch's fix rounds.
   */
  "review-fix",
] as const;

export type RunOrigin = (typeof RUN_ORIGINS)[number];

/**
 * Where the agent runs. Older rows predate `work_dir` and never isolated.
 *
 * Typed on the two columns it reads rather than on `RunRow`, so the queue walk
 * — which is pure and has to be constructible in a test without a database —
 * can ask this rather than re-spell the `??`.
 */
export function workDirOf(run: { folder: string; work_dir?: string | null }): string {
  return run.work_dir ?? run.folder;
}

export interface RunEvent {
  runId: string;
  ts: number;
  kind:
    | "status"
    | "log"
    /** The main thread's own words. A delegated turn is `subagent`. */
    | "assistant"
    /** A turn forwarded by `--forward-subagent-text`. See `handleStreamLine`. */
    | "subagent"
    | "tool"
    /** A tool call that came back an error. See `toolResultFailures`. */
    | "tool_error"
    /**
     * A tool call that failed for a sandbox reason. See `sandboxRefusal`, and
     * `RunEventDTO` for why it is beside the `tool_error` rather than on it.
     */
    | "sandbox"
    | "iteration"
    | "budget"
    | "result"
    | "handoff"
    | "land"
    // The other exit. `land` is work entering the operator's own
    // checkout; `deliver` is it leaving the machine for a remote.
    | "deliver"
    | "review"
    | "error";
  payload: Record<string, unknown>;
}

/**
 * An event as it exists once written: the same thing plus the row id.
 *
 * Read history and the live tail are the same type on purpose. The SSE route
 * puts this id on the frame's `id:` line, and a browser's `Last-Event-ID` only
 * advances on frames that carry one — so a live event published without an id
 * leaves the client pinned to the last *replayed* event, and the next reconnect
 * re-sends every live event it already showed.
 */
export type PersistedRunEvent = RunEvent & { id: number };

const bus = ((globalThis as unknown as { __ufBus?: EventEmitter }).__ufBus ??=
  new EventEmitter());
bus.setMaxListeners(0);

/** stdin is "ignore", so the child has readable stdout/stderr and no stdin. */
type AgentProcess = ChildProcessByStdio<null, Readable, Readable>;

const procs = ((globalThis as unknown as {
  __ufProcs?: Map<string, AgentProcess>;
}).__ufProcs ??= new Map<string, AgentProcess>());

/** What `signalTree` needs of a child, and all the registry below keeps. */
type SignalTarget = Parameters<typeof signalTree>[0];

/**
 * Every live `claude` child that is not a work cycle: a review, a conflict
 * resolution or a validation from `review.ts`, and a chat turn or a workflow
 * block's turn from `chat.ts`'s `runOrchestratorChild`.
 *
 * `shutdownRuns` is the reader, and it is the only reason this exists. Each of
 * those modules holds its own handle, but both import this one, so the
 * shutdown could not reach back into them without a cycle; and every one of
 * them is spawned `detached` exactly as a cycle is, so a Ctrl-C on `npm run dev`
 * reached none of them and a server that exited left them running and billed.
 *
 * A set of handles rather than a map keyed by chat or block, because a turn
 * cancelled and re-sent while its old child is still dying has two children at
 * once and the shutdown must reach both. Its own key rather than a second shape
 * on `__ufProcs`, for the reason CLAUDE.md gives about a key whose shape changed.
 */
const assistProcs = ((globalThis as unknown as {
  __ufAssistProcs?: Set<SignalTarget>;
}).__ufAssistProcs ??= new Set<SignalTarget>());

/**
 * Each run's validation child, and whether that run's Stop has reached it.
 *
 * `assistProcs` cannot say which child is which run's, and an operator's Stop
 * has to: a validation outlives the cycle that called `complete_task`, so a
 * Stop that signalled only `procs` left it reading on its own ten-minute clock,
 * billed, and its settle then closed the task in the name of a run the operator
 * had stopped. `stopped` is what `settleValidation` reads to refuse that close,
 * and it is kept here rather than in `validation.ts` because `stopRun` has to
 * set it synchronously and that module imports this one.
 *
 * Keyed by run because a run has one validation in flight at a time: a claim
 * on a second task while one is reading waits in `validation_queue` for it to
 * settle. Its own key for `__ufAssistProcs`' reason.
 */
const validationProcs = ((globalThis as unknown as {
  __ufValidationProcs?: Map<string, { child: SignalTarget; stopped: boolean }>;
}).__ufValidationProcs ??= new Map<string, { child: SignalTarget; stopped: boolean }>());

/**
 * Put a child that is not a work cycle where shutdown will find it, and return
 * what takes it off again.
 *
 * Call it at the spawn and undo it at the settle, the lifetime `procs` gives a
 * cycle's child: the shutdown waits for this set to empty, so that is a wait for
 * the row the child's ending writes (and, for a resolution, for its merge to be
 * aborted) rather than only for the exit. `validationOf` names the run a
 * validation is checking, which is what lets that run's Stop reach it.
 */
export function trackAssistChild(child: SignalTarget, validationOf?: string): () => void {
  assistProcs.add(child);
  if (validationOf !== undefined) validationProcs.set(validationOf, { child, stopped: false });
  return () => {
    assistProcs.delete(child);
    if (validationOf !== undefined && validationProcs.get(validationOf)?.child === child) {
      validationProcs.delete(validationOf);
    }
  };
}

/**
 * Whether this run's Stop reached the validation now settling.
 *
 * Read by `settleValidation`, which runs before the child is untracked, so the
 * entry it asks about is its own.
 */
export function validationStoppedWithRun(runId: string): boolean {
  return validationProcs.get(runId)?.stopped === true;
}

/**
 * Whether this run has been stopped, asked by a check about to start in its name.
 *
 * `validationStoppedWithRun` reaches only a check whose child exists, and
 * `completeTaskWithValidation` awaits a diff read before it spawns one, so a
 * Stop in that window marked nothing. A Stop is recorded in one of two places:
 * on a live loop it is the operator's interrupt, which becomes a row only once
 * the cycle's child has gone, and on a parked run `stopRun` writes the row
 * itself. The row cannot say who stopped it — a guard's stop and a shutdown also
 * write `stopped` — and none of the three is a run a new check should act for.
 */
export function runStoppedBeforeCheck(runId: string): boolean {
  if (interrupts.get(runId)?.kind === "operator") return true;
  return getRun(runId)?.status === "stopped";
}

/**
 * Why a run is being stopped, and whether it may come back.
 *
 * Replaces a reason-less `Set` of cancelled ids: with live guards there are now
 * two distinct callers, and filing a guard-driven kill as "Stopped by operator"
 * would be a lie in the one place the operator most needs the truth.
 *
 * `deadline` is the third caller and the one that is nobody's decision: the
 * cycle stopped producing output and this app ended it. It is kept apart from
 * `guard` rather than folded into it because a guard is a rule a person
 * configured and this is a fault — see `interruptOutcome`, which is where the
 * difference becomes something the operator reads.
 *
 * `shutdown` is the fourth, and it is kept apart from `operator` for the same
 * reason one level over: the process is going down and is signalling every run
 * so each one gets the `SIGINT` that lets its cycle report its own cost. It
 * ends the run `stopped`, because a restart is somebody's decision even when
 * nobody typed it into this run's page, and `runs.restart_closed` beside it is
 * what lets the whole set be picked up together afterwards.
 */
export interface Interrupt {
  kind: "operator" | "guard" | "deadline" | "shutdown";
  reason: string;
  code?: BudgetStopCode;
  /**
   * Who an `operator` stop was, when it was not a person: `stopRun`'s callers
   * include a workflow taking its members down, and that is not this kind's
   * default. Optional so an entry written before it existed still reads.
   */
  ending?: RunEndingCode;
  /** True only for a live-resume step-aside; the run parks rather than ends. */
  pause: boolean;
  resumeAt?: number;
  at: number;
}

// A new globalThis key rather than reusing `__ufCancelled`. `??=` only
// initialises when absent, so on a dev hot reload a pre-upgrade Set sitting at
// the old key would survive and every `.get()` on it would throw.
const interrupts = ((globalThis as unknown as {
  __ufInterrupts?: Map<string, Interrupt>;
}).__ufInterrupts ??= new Map<string, Interrupt>());

/**
 * How a run ends, given why it was interrupted.
 *
 * Pure and tested because it is the whole of what an operator reads off a
 * stopped run, and every way of getting it wrong typechecks and looks like an
 * ordinary ending. A cycle killed on its deadline arrives here as the same
 * shape as an operator's Stop — a dead child, a null exit code, no `result`
 * event — so if this collapsed the four kinds into one status the runs list
 * would say a hung agent had been stopped by somebody, which is the sentence
 * that stops anyone looking for the cause.
 *
 * `failed` for a deadline, and that is the deliberate part: `stopped` is what
 * this app writes when a person or a rule they configured decided, and nobody
 * decided this. It is still terminal and still in `REOPENABLE`, so the run can
 * be picked up by hand exactly as a crashed one can.
 */
export function interruptOutcome(it: Interrupt): {
  status: RunStatus;
  reason: string;
  resumeAt: number | null;
  /** Null on a park, which is not an ending. */
  ending: RunEndingCode | null;
} {
  if (it.pause) {
    return {
      status: "paused",
      reason: it.reason,
      resumeAt: it.resumeAt ?? null,
      ending: null,
    };
  }
  return {
    status: it.kind === "deadline" ? "failed" : "stopped",
    reason: it.reason,
    resumeAt: null,
    ending: interruptEnding(it),
  };
}

function interruptEnding(it: Interrupt): RunEndingCode | null {
  switch (it.kind) {
    case "operator":
      return it.ending ?? "operator_stop";
    case "guard":
      return it.code ? guardEnding(it.code) : null;
    case "deadline":
      return "deadline";
    case "shutdown":
      return "restart";
  }
}

/**
 * Runs with a child in flight that asked for live enforcement.
 *
 * The value closes over `startRun`'s locals. That function is suspended on the
 * `await runIteration(...)` for the whole time an entry is registered, so its
 * `iterations` and the completed cycles' spend are current with no database
 * read and no second copy of the run's progress. The *in-flight* cycle's spend
 * is the one thing those locals cannot supply — it does not exist until the
 * cycle ends — so the closure reads it from telemetry instead.
 */
interface LiveGuard {
  policy: BudgetPolicy;
  progress: () => RunProgress;
}

const liveGuards = ((globalThis as unknown as {
  __ufLiveGuards?: Map<string, LiveGuard>;
}).__ufLiveGuards ??= new Map<string, LiveGuard>());

/**
 * Runs whose in-flight cycle is sampled for the context chart.
 *
 * Separate from `liveGuards` and not a field on it, because the two answer to
 * different things. That map is registered only when `enforcement` is not
 * `between-cycles` — an opt-in the operator makes about *budgets* — and the
 * occupancy series is a reading of every run.
 *
 * Its own `globalThis` key rather than a wider `liveGuards` value, on the rule
 * `__ufInterrupts` records: `??=` only initialises when absent, so a dev hot
 * reload would keep a pre-change value at the old key and every read of the new
 * field would be undefined.
 *
 * `sessionId` is read through a closure rather than stored, because
 * `adoptSession` can move it while the child is running.
 */
interface ContextWatch {
  sessionId: () => string | null;
  /**
   * The work cycle in flight, so a sample can be filed against it. A closure for
   * `sessionId`'s reason — the loop's counter moves between cycles while this
   * entry stays — and the loop's own value rather than the `runs` row, which is
   * written after a cycle ends and would file every live sample one behind.
   */
  iteration: () => number;
}

/**
 * A **new key**, because the value's shape changed when `iteration` was added.
 * `??=` only initialises when absent, so a dev hot reload would keep the old
 * one-field entries at the old key and every read of the new field would be
 * undefined — the trap this file records at `__ufInterrupts`. The cost is one
 * cold rebuild.
 */
const contextWatches = ((globalThis as unknown as {
  __ufContextWatches2?: Map<string, ContextWatch>;
}).__ufContextWatches2 ??= new Map<string, ContextWatch>());

/** Shared empty reading, for a policy whose guards do not need telemetry. */
const NO_TELEMETRY_SPEND: TelemetrySpend = { requests: 0, costUSD: 0, tokens: 0 };

/**
 * What a Codex cycle in flight has used, in `TelemetrySpend`'s shape so the
 * live guard adds it where it adds a Claude cycle's telemetry. Tokens only:
 * `costUSD` is zero because Codex reports none, and nothing reads it as money
 * for a Codex run — `maxRunCostUSD` cannot act on one.
 */
function codexInFlightSpend(runId: string): TelemetrySpend {
  const reading = readCodexCycle(runId);
  return reading
    ? { requests: reading.requests, costUSD: 0, tokens: reading.tokens }
    : NO_TELEMETRY_SPEND;
}

/**
 * The two background timers, and their reentrancy flags.
 *
 * Both are lazily started and stopped when there is nothing left to watch, so
 * an idle server holds no interval at all.
 */
const timers = ((globalThis as unknown as {
  __ufTimers?: {
    live: NodeJS.Timeout | null;
    sweep: NodeJS.Timeout | null;
    ticking: boolean;
    sweeping: boolean;
  };
}).__ufTimers ??= { live: null, sweep: null, ticking: false, sweeping: false });

/** How often a paused run is reconsidered. */
const SWEEP_MS = 60_000;

/** The shortest silence that may end a work cycle. */
const MIN_CYCLE_SILENCE_MS = 5 * 60_000;
/** `DEFAULTS.maxCycleSilenceMinutes`, for a row that says nothing usable. */
const FALLBACK_CYCLE_SILENCE_MINUTES = 120;

/**
 * How long this run's next cycle may be silent, from what is stored.
 *
 * Read-time narrowing, `chatGuards`' rule and for its reason: the settings blob
 * is JSON in a row that outlives the build which wrote it and can be edited by
 * hand, so `PUT /api/settings` flooring what it is *sent* is not enough on its
 * own. Both ways of reading a bad value are silent and each is expensive in the
 * opposite direction — a zero taken at face value switches the deadline off,
 * which is the defect this exists to end, and a zero read as "the shortest
 * allowed" kills healthy cycles, since the stream goes quiet for the whole of
 * one model turn and the whole of one tool call. So off, negative and corrupt
 * take the default, being three ways of saying nothing usable rather than a
 * request for the shortest deadline there is; a positive number below the floor
 * is a request, and gets the floor.
 */
export function cycleSilenceMs(minutes: number): number {
  const asked = Number(minutes);
  const wanted =
    Number.isFinite(asked) && asked > 0 ? asked : FALLBACK_CYCLE_SILENCE_MINUTES;
  return Math.max(MIN_CYCLE_SILENCE_MS, Math.floor(wanted * 60_000));
}

/**
 * How long a cycle may be silent right now, given how many sub-agents the CLI is
 * running for it in the background.
 *
 * **A background sub-agent's tool call prints nothing.** The CLI heartbeats a
 * tool call on the main thread every 30 seconds and skips the timer for a tool
 * running inside an agent, and a background `Agent` call has no heartbeat of its
 * own, so a sub-agent in one 15-minute build is 15 minutes of silence from a
 * healthy cycle. Measured end to end (`docs/verification/run-lifecycle-background-work.md`):
 * a deadline of 20 seconds killed a cycle whose sub-agent was blocked in a
 * `Read`, and the same cycle finished normally given a longer one. Taken at
 * face value, a deadline an operator set to ten minutes for a main thread that
 * heartbeats files every such build as a hang.
 *
 * So while one is running the deadline is raised to the default, 120 minutes,
 * and never lowered: an operator who asked for longer keeps it. It is raised
 * rather than switched off because a sub-agent can be hung too — blocked on a
 * read with no timeout is what this deadline exists for — and a sub-agent that
 * is working still resets the clock itself, with a `task_progress` for each tool
 * call and a line for each message it forwards. Foreground delegations do not
 * count: the main thread's heartbeat covers them.
 */
export function quietDeadlineMs(
  silenceMs: number,
  backgroundAgents: number,
): number {
  return backgroundAgents > 0
    ? Math.max(silenceMs, FALLBACK_CYCLE_SILENCE_MINUTES * 60_000)
    : silenceMs;
}

/* ------------------------------------------------------------------ */
/* Persistence helpers                                                 */
/* ------------------------------------------------------------------ */

function emit(e: RunEvent) {
  // Persist first, then publish — that ordering is what makes a reconnect and
  // a late page load lossless. It is also where the id comes from: the row is
  // what orders the log, so the subscriber is handed the id the insert just
  // assigned rather than a number invented before the write.
  const written = db()
    .prepare(
      "INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, ?, ?)",
    )
    .run(e.runId, e.ts, e.kind, JSON.stringify(e.payload));
  const published: PersistedRunEvent = { ...e, id: Number(written.lastInsertRowid) };
  bus.emit(e.runId, published);
  bus.emit("*", published);
  logLifecycle(published);
  // Third sink, same event, same position: after the publish and never before
  // it. It reads what `logLifecycle` reads on purpose — that projection is an
  // already-reviewed decision about what may leave this container — and it
  // starts no request at all unless `UF_WEBHOOK_URL` is set. **It must never
  // become an `await`.** This function is synchronous from the INSERT to here,
  // and a run ending waiting on a receiver's socket is the one way an outbound
  // notification can break the loop it reports on.
  notifyLifecycle(published);
}

/**
 * The statuses whose stdout line routes at `warn`, and its own constant.
 *
 * Deliberately **not** `TERMINAL_STATUSES`: that list carries `completed`,
 * which is the success nobody should be woken for, and it has five readers
 * deciding whether a dependency chain may start — a level is not one of them,
 * and joining the two is how the next person starts paging on success.
 *
 * `stopped` is deliberately absent. An operator's own cancel arrives as
 * `stopped`, and a run a guard took down already has its own `warn` line in
 * `run.guard_tripped` naming the code and the reason, so levelling this one up
 * would page a person for a press they had just made. Typed `RunStatus` at the
 * literal so a renamed member is a compile error here rather than a condition
 * that quietly stops being routed.
 */
const WARN_STATUSES: ReadonlySet<string> = new Set<RunStatus>([
  "needs-review",
  "blocked",
  "failed",
]);

/**
 * A second sink, after the publish and never before it.
 *
 * Persist-then-publish is what makes an SSE reconnect lossless, so this is an
 * addition at the end rather than a reordering. What it adds is a machine-
 * readable line for the handful of events that describe a run's *life* — it
 * started a cycle, a guard refused it, it finished, it broke — because at
 * twenty-five unattended runs the run page is not where anyone finds that out.
 *
 * It **projects** rather than serialising the payload, and that is the whole of
 * why it is a function and not `JSON.stringify(e)`: `iteration` carries the
 * entire prompt, the creation `status` carries the folder, and `assistant`
 * carries the model's own output. Container stdout is a different audience with
 * a different lifetime from `run_events`, and every one of those would be on it.
 *
 * The kinds left out are the noisy ones — `log`, `assistant`, `subagent`,
 * `tool` — which at this scale would be a stream nobody can read, defeating the
 * point. `run_events` still has all of them.
 *
 * Exported for `orchestrator.test.ts` and for nothing else, `tickSchedules`'
 * reason: what a line carries and what level it arrives at are two decisions
 * no pure function beside this one can be asked about, and both are silent.
 */
export function logLifecycle(e: PersistedRunEvent): void {
  const p = e.payload;
  const num = (k: string): number | null =>
    typeof p[k] === "number" ? (p[k] as number) : null;
  const str = (k: string): string | null =>
    typeof p[k] === "string" ? (p[k] as string).slice(0, 300) : null;
  // Same shape as the two above, and `null` means there what it means there:
  // the field is absent, which is not `false`. The `error` case below needs
  // all three — a refusal being retried, one that is not, and an event that is
  // not about a refusal at all and carries neither field.
  const bool = (k: string): boolean | null =>
    typeof p[k] === "boolean" ? (p[k] as boolean) : null;

  switch (e.kind) {
    case "status": {
      // Level is a *routing* decision — the field a shipper filters on to
      // decide whether a person is woken — and one `info` line for all nine
      // statuses makes an ending that asks for somebody indistinguishable
      // from an ordinary completion. Field set and event name unchanged.
      const status = str("status");
      const level = status !== null && WARN_STATUSES.has(status) ? "warn" : "info";
      opsLog(level, "run.status", { run_id: e.runId, status });
      return;
    }
    case "iteration":
      opsLog("info", "run.cycle_started", { run_id: e.runId, cycle: num("n") });
      return;
    case "budget":
      if (p.allowed === true) return; // an allowed guard is the ordinary case
      // A refusal nothing ended the run on. `warn` and `run.guard_tripped` are
      // what a shipper routes to a person and what an alert counts, and this
      // one stopped nothing: the run's next cycle started. On a stock install
      // whose provider percentage is unavailable it fires every cycle, so left
      // as a tripped guard it is a stopped fleet reported for as long as the
      // outage lasts, against a fleet that is working. Its own name rather than
      // a level change, so the two are separable by an alert rule; and no
      // `disposition`, because there was no disposition anything acted on.
      // `!== false` rather than `=== true` for `notifiableEvent`'s reason: two
      // of the three stop emits omit the field entirely.
      if (p.enforceable === false) {
        opsLog("info", "run.guard_unreadable", {
          run_id: e.runId,
          code: str("code"),
          reason: str("reason"),
        });
        return;
      }
      opsLog("warn", "run.guard_tripped", {
        run_id: e.runId,
        code: str("code"),
        disposition: str("disposition"),
        reason: str("reason"),
      });
      return;
    case "result":
      opsLog("info", "run.cycle_finished", {
        run_id: e.runId,
        subtype: str("subtype"),
        cost_usd: num("costUSD"),
        duration_ms: num("durationMs"),
      });
      return;
    case "error":
      // The 429 ladder is the most expensive wait in the app — roughly 17-26
      // minutes holding the folder, the worktree slot and one of
      // `maxConcurrentRuns` — and it changes no status, so the run reads
      // `running` everywhere state is read and every rung arrives here at the
      // same level as a run that has actually died. These two are what tell
      // the two apart. Two *named* booleans and not a spread of the payload,
      // for the docblock's reason: `apiError`, `exitCode` and `waiting` sit
      // beside them and a spread is how the next field added to an emit site
      // reaches stdout without anybody deciding it should.
      opsLog("error", "run.error", {
        run_id: e.runId,
        message: str("message"),
        retrying: bool("retrying"),
        usage_limit: bool("usageLimit"),
      });
      return;
    case "sandbox":
      // The one tool failure that reaches stdout, and it is here for the
      // reason a tripped guard is: a policy that refuses the work fails inside
      // tool calls, and at twenty-five unattended runs the run page is not
      // where anyone finds that out. Ordinary `tool_error` rows stay off, which
      // is what keeps this line worth reading.
      opsLog("warn", "run.sandbox_refusal", {
        run_id: e.runId,
        sandbox: str("kind"),
        tool: str("name"),
        matched: str("matched"),
        reason: str("reason"),
      });
      return;
    default:
      return;
  }
}

function log(runId: string, message: string, extra: Record<string, unknown> = {}) {
  // Bounded before it is stored, never after: this is where an agent's whole
  // build output arrives, one stderr chunk per row. `truncatedFrom` rides
  // alongside so the line can say it was cut — a shortened message that reads
  // as a short one is the failure the read-side `dropped` count already avoids.
  const cut = message.length > MAX_LOG_CHARS;
  emit({
    runId,
    ts: Date.now(),
    kind: "log",
    payload: {
      message: cut ? `${message.slice(0, MAX_LOG_CHARS)}…` : message,
      ...(cut ? { truncatedFrom: message.length } : {}),
      ...extra,
    },
  });
}

/**
 * Write to a run's log from outside the loop.
 *
 * Landing a branch and reviewing a diff are operator actions that happen after
 * a run is over, and both belong in that run's history rather than only in the
 * response to the request that triggered them. Persist-then-publish is what
 * makes the stream lossless for a page that reconnects, so it stays the one
 * write path.
 */
export function emitRunEvent(e: RunEvent): void {
  emit(e);
}

export function getRun(id: string): RunRow | null {
  return (db().prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow) ?? null;
}

export function listRuns(limit = 50): RunRow[] {
  return db()
    // No `rowid` tiebreak: the MCP `list_runs` tool is the only reader, a model,
    // and the plan's `idx_runs_created` scan already returns a tie in one order.
    .prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?")
    .all(limit) as RunRow[];
}

/**
 * Every status a run may be in, keyed rather than listed.
 *
 * A `Record<RunStatus, true>` because a member added to the union and forgotten
 * here is then a compile error. That is the trap `TERMINAL_STATUSES` records the
 * cost of, one constant over and with a milder ending: a status missing from the
 * set a route narrows against is a filter that refuses a state the app itself
 * writes, so the list it names looks empty rather than wrong.
 */
const RUN_STATUS_KEYS: Record<RunStatus, true> = {
  waiting: true,
  queued: true,
  running: true,
  paused: true,
  "waiting-for-stack": true,
  completed: true,
  "needs-review": true,
  stopped: true,
  failed: true,
  blocked: true,
  "not-needed": true,
};

const RUN_STATUSES = Object.keys(RUN_STATUS_KEYS) as readonly RunStatus[];

/**
 * Whether a value off a query string names a status.
 *
 * `includes` rather than `in`, which walks the prototype chain and would answer
 * yes to `constructor`.
 */
export function isRunStatus(value: unknown): value is RunStatus {
  return RUN_STATUSES.includes(value as RunStatus);
}

/** Rows a run-list request gets when it names no size, or names an unreadable one. */
const DEFAULT_RUN_PAGE = 100;
/**
 * Rows one request may take, whatever it asks for.
 *
 * A hundred clipped rows measured at 698,620 bytes before the prompt clip and
 * 175KB gzipped after it, and this is the response the runs page polls every
 * four seconds. Twice the default is room for a caller that wants a longer page
 * on purpose; a ceiling is what stops `?limit=100000` being one request that
 * serialises the whole table.
 */
const MAX_RUN_PAGE = 200;
/**
 * Characters of the operator's text a search matches on.
 *
 * `LIKE '%…%'` cannot use an index whatever the needle is, so the cost is one
 * scan either way — what this bounds is the per-row comparison, and a needle
 * longer than a couple of lines is a paste rather than a search.
 */
const MAX_RUN_QUERY = 200;

/**
 * The orders a run list can be asked for.
 *
 * `newest` is creation order, newest first, and what every list here was until
 * the queue band. `queue` is `queueCompare`'s order — priority, then age — and
 * exists because a capped page keeps whatever sorts first: over a queue longer
 * than a page, newest-first keeps the runs that start *last* and drops the ones
 * that start next.
 */
export const RUN_LIST_ORDERS = ["newest", "queue"] as const;
export type RunListOrder = (typeof RUN_LIST_ORDERS)[number];

/** Whether a value off a query string names an order. `isRunStatus`' shape. */
export function isRunListOrder(value: unknown): value is RunListOrder {
  return RUN_LIST_ORDERS.includes(value as RunListOrder);
}

export interface RunListQuery {
  /** Rows to skip. Clamped into the list rather than refused. */
  offset?: number;
  /** Rows to take. Absent, zero, negative or unreadable is `DEFAULT_RUN_PAGE`. */
  limit?: number;
  /**
   * The statuses to keep, or null or empty for every status. Narrowed by the
   * caller.
   *
   * A set rather than one status because the runs page's "In flight" band is
   * four of them, and asking for each band in its own query is the whole fix
   * for the band that used to be cut out of the newest hundred rows in the
   * browser — where a running run created before a large enough queue was on
   * no page at all.
   */
  statuses?: readonly RunStatus[] | null;
  /** Free text, matched against the task, the folder and the id. */
  q?: string | null;
  /**
   * Settled runs that ended strictly before this instant, in ms.
   *
   * "Settled" is `TERMINAL_STATUSES` and is part of the filter rather than
   * something a caller adds on top: a `queued` run created three days ago has
   * no end instant at all, and `COALESCE(finished_at, started_at, created_at)`
   * would answer for it with the moment it was *made* — filing a run that has
   * not happened yet under what has.
   */
  settledBefore?: number | null;
  /**
   * Settled runs that ended at or after this instant, in ms.
   *
   * `settledBefore`'s exact complement over settled runs — the same statuses,
   * the same end instant, `>=` against its `<` — so one boundary handed to both
   * files a run that ended on it in exactly one list rather than in neither.
   */
  settledAfter?: number | null;
  /** Absent or null is `newest`. Narrowed by the caller, as `statuses` is. */
  order?: RunListOrder | null;
}

/** A run-list request in the terms the query below is written in. */
export interface RunListFilters {
  offset: number;
  limit: number;
  /** Never empty: an empty set is null, which is every status. */
  statuses: readonly RunStatus[] | null;
  /** A `LIKE` pattern with `\` as its escape, or null for no text filter. */
  like: string | null;
  settledBefore: number | null;
  settledAfter: number | null;
  order: RunListOrder;
}

export interface RunListPage {
  rows: RunRow[];
  /** Runs matching the filter, counted over the table rather than the page. */
  total: number;
  /** Where this page starts, after the clamp below. */
  offset: number;
  /** The page size actually applied, after the cap above. */
  limit: number;
}

/**
 * The operator's text as a `LIKE` needle.
 *
 * The escape is the whole of why this is not an interpolation: `%` and `_` are
 * wildcards, so a search for `50%` or `a_b` typed into the box would silently
 * match rows that hold neither. Both are ordinary characters in a task prompt
 * and in a folder name.
 */
function likeNeedle(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * What a run-list request actually asks for.
 *
 * Pure, and separated from the query below for the reason
 * `selectBranchCandidates` is separated from the git work: the failure mode is
 * silent. Every value here arrives off a query string, so every one of them can
 * be missing, blank, a word or a negative number, and each wrong answer is a
 * list that looks like an answer — a one-row page for a typo'd `limit`, an
 * unescaped wildcard matching rows that hold no such text, an epoch of 0 read as
 * a real boundary and hiding every settled run there is.
 *
 * A limit that is missing, zero, negative or unreadable is the default page
 * rather than the smallest legal one, which is `selectBranchCandidates`'
 * reasoning verbatim: these arrive off a query string and a one-row page is a
 * far worse answer to a typo than the ordinary one.
 */
export function normalizeRunListQuery(query: RunListQuery = {}): RunListFilters {
  const askedLimit = Math.floor(Number(query.limit));
  const limit =
    Number.isFinite(askedLimit) && askedLimit > 0
      ? Math.min(MAX_RUN_PAGE, askedLimit)
      : DEFAULT_RUN_PAGE;

  const askedOffset = Math.floor(Number(query.offset));
  const offset = Number.isFinite(askedOffset) && askedOffset > 0 ? askedOffset : 0;

  const text = (query.q ?? "").trim().slice(0, MAX_RUN_QUERY);

  // A boundary at or before the epoch is nobody's boundary: it is what
  // `Number(null)`, `Number("")` and a blank parameter all come to, and read as
  // a real instant it would answer every history request with an empty page.
  const boundary = (value: number | null | undefined): number | null => {
    const at = Math.floor(Number(value));
    return Number.isFinite(at) && at > 0 ? at : null;
  };

  // `IN ()` is a syntax error in SQLite, and an empty set read as "no status
  // matches" would answer with an empty list that reads as "nothing is running".
  const statuses = [...new Set(query.statuses ?? [])];

  return {
    offset,
    limit,
    statuses: statuses.length ? statuses : null,
    like: text ? likeNeedle(text) : null,
    settledBefore: boundary(query.settledBefore),
    settledAfter: boundary(query.settledAfter),
    order: query.order ?? "newest",
  };
}

/**
 * Where a page starts, once the total is known.
 *
 * Clamped rather than refused, which is `selectBranchCandidates`' reasoning
 * again: an offset past the end is what pressing Next on a list that shrank
 * under you produces, and a short last page with an honest total is a better
 * answer than a 400 or an empty list that reads as "nothing matches".
 */
export function clampRunOffset(offset: number, total: number): number {
  return Math.min(Math.max(0, Math.floor(offset) || 0), Math.max(0, total - 1));
}

/**
 * One page of runs, newest first or in `RUN_LIST_ORDERS`' queue order, with the
 * count the page is a slice of.
 *
 * `total` is counted over every matching row rather than over the page, for the
 * reason `branchInventory` counts over every branch-bearing run: a count that is
 * itself truncated cannot say a run has fallen out of reach, and the hundred-row
 * ceiling this replaces was invisible for the first ninety-nine runs.
 *
 * `rowid DESC` behind `created_at DESC` is not decoration. `created_at` is a
 * millisecond stamp and a fleet admits several runs inside one, so without a
 * tiebreak two rows with the same stamp may order differently between two
 * requests — which on a paged list means one of them appears twice and the other
 * never appears at all. It was `id DESC`, which is as stable, but `id` is a
 * random UUID: a batch `createRun` wrote under a held clock was listed in UUID
 * order, and `rowid` is the order it was written in. SQLite may renumber
 * `rowid` on a `VACUUM` or a table rebuild; nothing in `src/` runs either, and a
 * `VACUUM` on 3.53.2 kept every one (measured 2026-11-08).
 *
 * It also needs no index of its own, which was measured rather than assumed:
 * against 50,000 rows in groups of 25 sharing a millisecond, the plan is `SCAN
 * runs USING INDEX idx_runs_created` plus `USE TEMP B-TREE FOR LAST TERM OF
 * ORDER BY` — SQLite sorts only within each equal-`created_at` group — and the
 * unfiltered first page costs 0.23ms against 0.14ms without the tiebreak. A
 * dedicated `(created_at DESC, id DESC)` index removes the B-tree and brings it
 * to 0.15ms, which is not worth a migration. The two slower shapes are 7.8ms for
 * a status page at offset 20,000 and 4.1ms for a `LIKE` over `prompt`, and
 * neither is on the four-second poll. Re-measured for `rowid` on 2026-11-08 on
 * the same fixture with 250 queued beside it, median of 101: the same plan, and
 * 0.240ms against 0.239ms for `id` and 0.186ms for neither. The index does not
 * serve `rowid DESC` either, since it carries `rowid` ascending behind a
 * descending key.
 *
 * That poll used to be the unfiltered first page, and the runs page cut its two
 * bands out of it — which lost every active run older than the newest hundred.
 * It is three narrower pages now. The settled-since-the-boundary one used to be
 * the page that scanned, 1.07ms against 5,000 runs and 9.3ms against 50,000 on
 * the first fixture that measured it, and since nothing prunes this table that
 * grew with history on every poll of every open tab. It seeks
 * `idx_runs_settled_at` now, an index on exactly the `COALESCE` below. Measured
 * through this function, median of 101 calls, runs spread over 180 days in
 * groups of 25 sharing a millisecond plus 250 queued, without the index and then
 * with it:
 *
 *   5,000 runs, 25 settled in the day   recent band (200)  0.80ms -> 0.15ms
 *                                        older-runs fold    0.61ms -> 0.61ms
 *   50,000 runs, 276 settled in the day recent band (200)  3.50ms -> 0.63ms
 *                                        older-runs fold    3.46ms -> 3.46ms
 *
 * The fold matches most rows, so the planner keeps it on `idx_runs_created`
 * and it does not move; with all 5,000 settled inside the day, the case that
 * inverts the selectivity, the recent band held at 0.77ms and the fold fell to
 * 0.06ms. The two status sets seek `idx_runs_status`: 0.07ms for what is
 * executing and 0.49ms for the 250 queued.
 */
export function listRunsPage(query: RunListQuery = {}): RunListPage {
  const filters = normalizeRunListQuery(query);

  const where: string[] = [];
  const args: unknown[] = [];
  if (filters.statuses) {
    where.push(`status IN (${filters.statuses.map(() => "?").join(",")})`);
    args.push(...filters.statuses);
  }
  if (filters.settledBefore !== null || filters.settledAfter !== null) {
    where.push(`status IN (${TERMINAL_STATUSES.map(() => "?").join(",")})`);
    args.push(...TERMINAL_STATUSES);
  }
  // Both spelled exactly as `idx_runs_settled_at` is in `db.ts`. SQLite matches
  // an expression index on its text, so a respelling here scans the whole table
  // again and still returns the right rows.
  if (filters.settledBefore !== null) {
    where.push("COALESCE(finished_at, started_at, created_at) < ?");
    args.push(filters.settledBefore);
  }
  if (filters.settledAfter !== null) {
    where.push("COALESCE(finished_at, started_at, created_at) >= ?");
    args.push(filters.settledAfter);
  }
  if (filters.like) {
    where.push(
      "(prompt LIKE ? ESCAPE '\\' OR folder LIKE ? ESCAPE '\\'" +
        " OR id LIKE ? ESCAPE '\\')",
    );
    args.push(filters.like, filters.like, filters.like);
  }
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";

  const total = (
    db()
      .prepare(`SELECT COUNT(*) AS n FROM runs${clause}`)
      .get(...args) as { n: number }
  ).n;
  const offset = clampRunOffset(filters.offset, total);

  // `queueCompare` in SQL, down to `rowid` last, which is its `seq`. A
  // different comparator here would be a band listing the queue in an order
  // `promoteQueued` does not start it in, and `id ASC` was one: same plan,
  // 0.476ms against 0.497ms over the fixture above.
  const order =
    filters.order === "queue"
      ? "priority DESC, created_at ASC, rowid ASC"
      : "created_at DESC, rowid DESC";
  const rows = db()
    .prepare(`SELECT * FROM runs${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...args, filters.limit, offset) as RunRow[];

  return { rows, total, offset, limit: filters.limit };
}

/**
 * Events for a run, oldest first.
 *
 * `limit` keeps the *newest* rows and reports how many were dropped. A run that
 * works for days across hundreds of cycles accumulates tens of thousands of
 * events, and both the detail route and the SSE replay would otherwise serialise
 * every one of them on every request. Callers that pass a limit must surface
 * `dropped` — a truncated log that does not say it is truncated is worse than a
 * slow one.
 */
export function runEvents(
  runId: string,
  afterId = 0,
  limit?: number,
): { events: PersistedRunEvent[]; dropped: number } {
  const total = limit
    ? (
        db()
          .prepare(
            "SELECT COUNT(*) AS n FROM run_events WHERE run_id = ? AND id > ?",
          )
          .get(runId, afterId) as { n: number }
      ).n
    : 0;

  // Newest N, then flipped back into chronological order — SQLite has no
  // "last N rows ascending" without the subquery, and the log reads forwards.
  const rows = (
    limit
      ? db()
          .prepare(
            "SELECT * FROM (SELECT id, run_id, ts, kind, payload FROM run_events" +
              " WHERE run_id = ? AND id > ? ORDER BY id DESC LIMIT ?) ORDER BY id",
          )
          .all(runId, afterId, limit)
      : db()
          .prepare(
            "SELECT id, run_id, ts, kind, payload FROM run_events WHERE run_id = ? AND id > ? ORDER BY id",
          )
          .all(runId, afterId)
  ) as Array<{
    id: number;
    run_id: string;
    ts: number;
    kind: RunEvent["kind"];
    payload: string;
  }>;

  return {
    events: rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      ts: r.ts,
      kind: r.kind,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    })),
    dropped: limit ? Math.max(0, total - rows.length) : 0,
  };
}

/**
 * What the run's previous work cycle ended with that its next one has to be
 * told: background tasks the CLI stopped, from `stoppedTasksNotice`.
 *
 * Read off the log rather than carried in the loop's frame, which is how
 * `pendingPushback` travels and is the wrong shape here. A verdict is produced
 * at a boundary and consumed at the very next spawn, so dropping it with the
 * frame costs nothing; this is a fact about work that is gone, and the frame is
 * exactly what a park, a refusal's wait or a restart between two cycles
 * discards while the agent's conversation, which still believes the tasks are
 * running, survives.
 *
 * The previous cycle is everything after the run's latest `iteration` event,
 * which is written when a cycle's prompt is built and before it spawns, so at
 * the call that builds the next prompt it is still the cycle that just ended.
 * The same boundary is what delivers a note once: the next `iteration` event
 * moves it. `ORDER BY id DESC LIMIT 1` rather than `MAX(id)`, because with a
 * `kind` filter beside the index's `run_id` SQLite reads every event the run
 * has ever written for the answer, and the reverse walk stops at the last
 * cycle's.
 *
 * Only the four subtypes `runTasks` reads, so a cycle's thousands of other rows
 * are never parsed. A reader that throws here would end a run over a note, so
 * a row that does not parse is skipped and the run is told nothing — the state
 * it was in before this existed.
 */
export function previousCycleStoppedTasksNotice(runId: string): string | null {
  const last = db()
    .prepare(
      "SELECT id FROM run_events WHERE run_id = ? AND kind = 'iteration' ORDER BY id DESC LIMIT 1",
    )
    .get(runId) as { id: number } | undefined;
  const rows = db()
    .prepare(
      "SELECT id, ts, payload FROM run_events WHERE run_id = ? AND id > ? AND kind = 'log'" +
        " AND json_extract(payload, '$.message') IN (" +
        TASK_LIFECYCLE_MESSAGES.map(() => "?").join(", ") +
        ") ORDER BY id",
    )
    .all(runId, last?.id ?? 0, ...TASK_LIFECYCLE_MESSAGES) as {
    id: number;
    ts: number;
    payload: string;
  }[];
  const events: RunEventDTO[] = [];
  for (const row of rows) {
    try {
      events.push({
        id: row.id,
        runId,
        ts: row.ts,
        kind: "log",
        payload: JSON.parse(row.payload) as Record<string, unknown>,
      });
    } catch {
      continue;
    }
  }
  return stoppedTasksNotice(events);
}

/**
 * A follow-up this app wrote, with the previous cycle's stopped-tasks note
 * ahead of it.
 *
 * `nextPrompt` sends a follow-up alone. That is right for the operator's own
 * words, which are promised verbatim and were typed by somebody who picked the
 * run up from a log that names the tasks, and wrong for text nobody typed: a
 * pick-up with no note and a stack resume both open a resumed turn into a
 * conversation that still believes its tasks are running, and the `iteration`
 * event that turn writes moves the boundary, so no later cycle is told either.
 * Resolved at the door that writes the text, `reopenRun`'s rule for the rest of
 * that message, and the boundary is the one the spawn would have read: nothing
 * writes an `iteration` event between a cycle's end and its pick-up.
 *
 * Not without a session, where `nextPrompt` sends the task, the follow-up after
 * it and the note after both, so prepending it here would say it twice. Not for
 * Codex, whose stream has no such events — the loop's own rule.
 */
function withStoppedTasksNotice(runId: string, followUp: string): string {
  const run = db()
    .prepare("SELECT provider, session_id FROM runs WHERE id = ?")
    .get(runId) as Pick<RunRow, "provider" | "session_id"> | undefined;
  if (!run?.session_id || run.provider === "codex" || run.provider === "local") return followUp;
  const note = previousCycleStoppedTasksNotice(runId);
  return note ? `${note}\n\n${followUp}` : followUp;
}

export function subscribe(
  runId: string,
  fn: (e: PersistedRunEvent) => void,
): () => void {
  bus.on(runId, fn);
  return () => void bus.off(runId, fn);
}

/**
 * Every run's events, on the `"*"` topic `emit` already publishes to.
 *
 * For the one reader that follows a set of runs which changes under it —
 * `/api/runs/live/stream`. One listener for the whole set, rather than one per
 * run, is what lets it notice a run it was not following: the `status` event
 * that starts one arrives here before anything has subscribed to its topic.
 */
export function subscribeAll(fn: (e: PersistedRunEvent) => void): () => void {
  bus.on("*", fn);
  return () => void bus.off("*", fn);
}

/**
 * `onlyFrom` is for a writer that read the row before an `await`: the write
 * lands only while the row still holds that status, and on a miss nothing is
 * emitted and `false` comes back. The emit is skipped as well as the write
 * because an event announcing a status the row does not hold is the same false
 * statement, and it is the one that reaches a webhook. Without `onlyFrom` the
 * write is unconditional and always emits, as it always has.
 */
function setStatus(
  id: string,
  status: RunStatus,
  patch: Partial<RunRow> = {},
  onlyFrom?: RunStatus,
): boolean {
  const fields: string[] = ["status = ?"];
  const values: unknown[] = [status];
  for (const [k, v] of Object.entries(patch)) {
    fields.push(`${k} = ?`);
    values.push(v);
  }
  values.push(id);
  let where = "id = ?";
  if (onlyFrom !== undefined) {
    where += " AND status = ?";
    values.push(onlyFrom);
  }
  const written = db()
    .prepare(`UPDATE runs SET ${fields.join(", ")} WHERE ${where}`)
    .run(...values);
  if (onlyFrom !== undefined && written.changes !== 1) return false;
  emit({ runId: id, ts: Date.now(), kind: "status", payload: { status, ...patch } });
  // Every ending a run with a git baseline can reach comes through here — the
  // loop's own, a Stop or a sweep ending a parked run, the boot closing one
  // out — so this is the one place its comparison starts. The rows that end by
  // a raw UPDATE are `waiting` ones, which never started and have no baseline.
  if (TERMINAL_STATUSES.includes(status)) settleGitDirInBackground(id);
  return true;
}

/**
 * Compare a finished run's repository git directory with its start, without
 * holding the caller.
 *
 * Not awaited because `setStatus`'s callers are synchronous by requirement:
 * the loop's ending runs `releaseDependents` and `promoteQueued` in the same
 * turn as its status write, and the folder claim is only atomic that way. A
 * comparison that throws is said on the run's log; when even that cannot be
 * written the run page still says the end was not compared, from the baseline
 * standing with no report beside it.
 */
function settleGitDirInBackground(id: string): void {
  void settleGitDirWatch(id).catch((err: unknown) => {
    try {
      log(
        id,
        `This run's repository git directory could not be compared with its start: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } catch {
      // The database is what failed, and the page reads the missing report.
    }
  });
}

/**
 * The `setStatus` patch that closes an open park, for a run leaving `paused`
 * for a status it will not resume from.
 *
 * Every terminal write reachable from a parked row needs it. Left half-open,
 * `paused_ms` is short by the park the run died in — so the run page's time bar
 * would draw those hours as worked minutes, on a row where the figure is now
 * final and nothing will ever correct it. `paused_at` is nulled beside it
 * because past that write the row is no longer in a park, and `installSpend`
 * reads the column against exactly that question.
 */
function pauseClosedAt(run: RunRow, at: number): Partial<RunRow> {
  return { paused_ms: pausedMsAt(run, at), paused_at: null };
}

/* ------------------------------------------------------------------ */
/* Folder validation                                                   */
/* ------------------------------------------------------------------ */

/**
 * Confine a run to one workspace mount.
 *
 * The folder arrives from an HTTP request and is handed to a process that can
 * write files and run shell commands, so it is resolved to canonical form and
 * checked for containment rather than string-prefixed. `..`, symlinks out of
 * the tree, and absolute escapes all fail this check.
 *
 * Containment is per mount, never against the union: a path being inside *some*
 * mount is checked explicitly by the caller below, and each check still runs
 * both phases against that mount's own root.
 */
function resolveInMount(
  mount: WorkspaceMount,
  input: string,
): { path: string } | { error: string } {
  let root: string;
  try {
    root = fs.realpathSync(mount.path);
  } catch {
    return { error: `Mount "${mount.label}" is not available at ${mount.path}.` };
  }

  const contained = (p: string) => {
    const rel = path.relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  // Check containment on the lexically resolved path first. Doing this before
  // touching the filesystem means an escape attempt reports "outside the
  // workspace" rather than whatever ENOENT the bogus path happens to produce.
  const candidate = path.resolve(root, input);
  if (!contained(candidate)) {
    return { error: `Folder is outside the "${mount.label}" mount: ${input}` };
  }

  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (error) {
    // Only these two mean nothing is there. A directory on the path that this
    // server may not search is a folder that may well exist, and "No such
    // folder" sent the operator looking for one that was where they left it.
    // The sentences name the input and the errno and never the path the error
    // carries, which past a link inside the mount is somewhere outside it.
    const code = error instanceof Error && "code" in error ? String(error.code) : "no errno";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { error: `No such folder in the "${mount.label}" mount: ${input}` };
    }
    if (code === "EACCES") {
      return {
        error:
          `Folder in the "${mount.label}" mount cannot be read by this server: ${input} ` +
          "(permission denied on a directory along its path)",
      };
    }
    return {
      error: `Folder in the "${mount.label}" mount could not be resolved: ${input} (${code})`,
    };
  }

  // Re-check after resolving symlinks: a symlink inside the root can still
  // point outside it, and only the resolved path reveals that.
  if (!contained(real)) {
    return {
      error: `Folder resolves outside the "${mount.label}" mount: ${input}`,
    };
  }

  if (!fs.statSync(real).isDirectory()) {
    return { error: `Not a directory: ${input}` };
  }
  return { path: real };
}

/**
 * Resolve a folder the UI selected, optionally scoped to a named mount.
 *
 * With a `mountId` the folder must live in that mount and nowhere else. Without
 * one — an absolute path, or a caller that predates mounts — the folder is
 * accepted if any single mount contains it; the per-mount check is unchanged,
 * so this widens *which* roots are legal, not what counts as contained.
 */
export function resolveWorkspaceFolder(
  input: string,
  mountId?: string | null,
): string {
  if (mountId) {
    const mount = mountById(mountId);
    if (!mount) throw new Error(`No such workspace mount: ${mountId}`);
    const res = resolveInMount(mount, input);
    if ("error" in res) throw new Error(res.error);
    return res.path;
  }

  let firstError = "";
  for (const mount of WORKSPACE_MOUNTS) {
    const res = resolveInMount(mount, input);
    if (!("error" in res)) return res.path;
    if (!firstError) firstError = res.error;
  }
  throw new Error(firstError || `No such folder in the workspace: ${input}`);
}

// Mount paths are compared against stored run folders, which were canonicalised
// at creation time — so the mount side has to be canonical too or a mount
// reached through a symlink never matches. Only successes are cached: a mount
// that is temporarily absent should resolve once it appears.
const realMountPaths = new Map<string, string>();

function realMountPath(mount: WorkspaceMount): string {
  const cached = realMountPaths.get(mount.id);
  if (cached !== undefined) return cached;
  try {
    const real = fs.realpathSync(mount.path);
    realMountPaths.set(mount.id, real);
    return real;
  } catch {
    return mount.path;
  }
}

/** Split a stored absolute run folder back into (mount, path within it). */
export function describeFolder(folder: string): {
  mountId: string | null;
  mountLabel: string | null;
  relPath: string;
} {
  for (const mount of WORKSPACE_MOUNTS) {
    const rel = path.relative(realMountPath(mount), folder);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return { mountId: mount.id, mountLabel: mount.label, relPath: rel };
    }
  }
  // A run from a mount that has since been removed or renamed.
  return { mountId: null, mountLabel: null, relPath: folder };
}

/* ------------------------------------------------------------------ */
/* Folder identity for collision detection                             */
/* ------------------------------------------------------------------ */

/**
 * Which folders count as "the same place" for the purpose of keeping two
 * agents apart.
 *
 * Comparing stored folder strings is wrong three ways, and all three are
 * reachable from the shipped configuration:
 *
 *  - The picker offers the mount root itself, so a run there and a run on any
 *    subfolder are the same working tree.
 *  - Two mounts can be the same host directory. `docker-compose.yml` defaults
 *    `UF_WORKSPACE_2..4` to `${UF_WORKSPACE}`, so `/workspace` and `/workspace3`
 *    routinely alias, and `realpathSync` does not collapse a bind mount.
 *  - macOS is case-insensitive by default, so `Repo` and `repo` are one folder.
 *
 * Resolving mount identity once, at first use, keeps the per-check cost at pure
 * string comparison — `/api/folders` annotates up to 400 folders per request and
 * cannot afford a `stat` per candidate. It also means a `stat` failure is
 * absorbed once, into a deterministic fallback, rather than being retried per
 * check where it would fail *open* and permit exactly the collision this
 * prevents.
 */
export interface ConflictKey {
  /** Identifies the physical tree: `dev:ino` when known, else the real path. */
  rootKey: string;
  /** Path segments from that tree's root down to the folder. */
  segs: string[];
}

interface MountKey {
  rootKey: string;
  prefix: string[];
}

function segmentsOf(rel: string): string[] {
  return rel.split(path.sep).filter((s) => s !== "" && s !== ".");
}

function within(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

let topology: Map<string, MountKey> | null = null;

function mountTopology(): Map<string, MountKey> {
  if (topology) return topology;

  const built = new Map<string, MountKey>();
  // Keyed by inode to the *whole* MountKey, not just the rootKey: a mount can
  // alias a nested mount, and dropping its prefix would make the two views of
  // one directory compare as different folders.
  const byInode = new Map<string, MountKey>();
  const roots: Array<{ real: string; rootKey: string; prefix: string[] }> = [];
  const aliases: string[][] = [];

  // Shallowest first, so a mount nested inside another is always resolved
  // after the mount it sits in and can inherit its identity.
  const ordered = [...WORKSPACE_MOUNTS].sort(
    (a, b) => realMountPath(a).length - realMountPath(b).length,
  );

  for (const mount of ordered) {
    const real = realMountPath(mount);

    let inode: string | null = null;
    try {
      const st = fs.statSync(real);
      inode = `${st.dev}:${st.ino}`;
    } catch {
      inode = null;
    }

    if (inode) {
      const shared = byInode.get(inode);
      if (shared) {
        built.set(mount.id, { rootKey: shared.rootKey, prefix: [...shared.prefix] });
        const group = aliases.find((g) => g[0] === shared.rootKey);
        if (group) group.push(mount.label);
        else aliases.push([shared.rootKey, mount.label]);
        continue;
      }
    }

    const parent = roots.find((r) => within(r.real, real));
    if (parent) {
      const prefix = [...parent.prefix, ...segmentsOf(path.relative(parent.real, real))];
      const key: MountKey = { rootKey: parent.rootKey, prefix };
      built.set(mount.id, key);
      if (inode) byInode.set(inode, key);
      roots.push({ real, rootKey: parent.rootKey, prefix });
      continue;
    }

    // A tree in its own right. Prefer the inode so aliasing mounts agree; the
    // path fallback is deterministic and cannot collide with another mount's.
    const rootKey = inode ?? `path:${real}`;
    const key: MountKey = { rootKey, prefix: [] };
    built.set(mount.id, key);
    if (inode) byInode.set(inode, key);
    roots.push({ real, rootKey, prefix: [] });
  }

  for (const group of aliases) {
    const labels = group.slice(1).join(", ");
    console.warn(
      `[usagefoundry] Workspace mounts point at the same directory (${labels}). ` +
        "Runs started through either will be treated as the same folder.",
    );
  }

  topology = built;
  return built;
}

/** Reduce an absolute run folder to (physical tree, path within it). */
export function conflictKey(folder: string): ConflictKey {
  const topo = mountTopology();
  for (const mount of WORKSPACE_MOUNTS) {
    const key = topo.get(mount.id);
    if (!key) continue;
    // Both forms of the root, because callers disagree: a stored run folder is
    // canonical, while the folder listing builds paths from the configured
    // mount path. When that path is a symlink the two differ, and matching only
    // the canonical one would silently mark every folder in the mount free.
    for (const root of new Set([realMountPath(mount), mount.path])) {
      if (!within(root, folder)) continue;
      return {
        rootKey: key.rootKey,
        segs: [...key.prefix, ...segmentsOf(path.relative(root, folder))],
      };
    }
  }
  // A run whose mount has since been removed. Keying on itself keeps it
  // conflicting with an identical path and with nothing else.
  return { rootKey: `path:${folder}`, segs: [] };
}

/**
 * True when one folder contains the other, or they are the same folder.
 *
 * Segments are compared exactly *and* case-folded, and either match counts as a
 * conflict. On a case-sensitive filesystem holding two folders that differ only
 * in case this over-blocks — which is the direction to be wrong in, and rarer
 * than the case-insensitive host it protects.
 */
export function overlaps(a: ConflictKey, b: ConflictKey): boolean {
  if (a.rootKey !== b.rootKey) return false;
  const [short, long] =
    a.segs.length <= b.segs.length ? [a.segs, b.segs] : [b.segs, a.segs];
  for (let i = 0; i < short.length; i++) {
    if (short[i] !== long[i] && short[i].toLowerCase() !== long[i].toLowerCase()) {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Provider refusals                                                   */
/* ------------------------------------------------------------------ */

/**
 * Whether a refusal is the 5-hour or weekly allowance running out.
 *
 * Text matching, because the CLI exposes no machine-readable marker for it:
 * `result.subtype` has no limit member (`success`, `error_during_execution`,
 * `error_max_turns`, `error_max_structured_output_retries`,
 * `error_max_budget_usd`), and the refusal arrives as an ordinary sentence in
 * a `<synthetic>` assistant turn.
 *
 * Both shapes are matched on purpose. `usage limit reached` is the wording in
 * the CLI's own error taxonomy; `You've hit your <label> limit` is what it
 * renders, where <label> comes from its own table. The label is matched
 * loosely rather than enumerated, because that table is per-window *and* per
 * model — "session limit", "weekly limit", "Opus limit" — so a model shipped
 * next year would fall out of any list written today, and falling out means
 * the wall stops being recognised.
 *
 * Money is the exception, and it is excluded by name. A spend cap or a credit
 * balance is not an allowance that refills on a schedule; waiting for one
 * holds a folder for hours to arrive at the same answer. Those must end the
 * run, which is the same reasoning that keeps the weekly window terminal.
 *
 * The widely-copied `Claude AI usage limit reached|<epoch>` form appears
 * nowhere in the shipped binary, so nothing here parses a reset instant out of
 * the message: the reset time comes from the window model, which the operator
 * can correct with `sessionResetOverrideAt`.
 *
 * Transient failures are excluded too. A 429 burst, an overloaded upstream and
 * a dropped connection all clear in seconds; waiting hours for one turns a
 * retryable blip into a stalled run.
 */
export function isUsageLimit(text: string): boolean {
  if (/\b(spend|credit|credits|balance)\b/i.test(text)) return false;
  return (
    /usage limit reached/i.test(text) ||
    /\b(?:hit|reached) your\s+(?:[\w-]+\s+){0,2}limit/i.test(text)
  );
}

/**
 * The Codex CLI's wall, which `isUsageLimit` cannot read for it.
 *
 * Every variant the pinned 0.153.4 prints opens "You've hit your usage limit"
 * (read out of the binary), and one of them goes on "Visit …/codex/settings/usage
 * to purchase more credits" — an upsell on an allowance that refills, which the
 * credit exclusion above would file as a spend cap and end the run over. So the
 * Codex test is the opening sentence alone. The Claude predicate is untouched:
 * its credit exclusion is about Claude's own spend-cap wording.
 */
export function isCodexUsageLimit(text: string): boolean {
  return /you(?:'|’)?ve hit your usage limit/i.test(text);
}

/**
 * OpenAI refusing a Codex request on content policy, which no retry or wait
 * clears.
 *
 * Measured on a real run, 2026-10-07: "This content was flagged for possible
 * cybersecurity risk…", `codex_error_info` `cyber_policy` in the session file,
 * on a bug-hunting brief. Named so the run ends with a sentence about what to
 * change rather than "refused the request".
 */
export function isCodexPolicyRefusal(text: string): boolean {
  return /flagged for possible cybersecurity risk|cyber_policy|misalignment_policy/i.test(text);
}

/**
 * Whether a refusal is a transport or upstream failure that clears by itself.
 *
 * The third answer to a refusal, and the one this app used to be missing: a
 * cycle can die because the connection dropped mid-response or the upstream
 * was briefly overloaded, which says nothing about the run, the allowance or
 * the task. Filing that as `failed` ends a run for a fault that fixes itself,
 * and does it in the state where stopping costs most — a live session, a held
 * folder, an agent part-way through the work.
 *
 * The stream-truncation sentences are the CLI's own, read out of the shipped
 * binary rather than guessed. It renders `API Error: ` followed by one of
 * `Connection closed mid-response…`, `Server error mid-response…`, `Response
 * stalled mid-stream…`, or the two `…while thinking, before producing a
 * response. Try again.` variants — so they are matched on the fragments the
 * five share rather than as whole sentences, which is what keeps a reworded
 * sixth one from falling out of the set.
 *
 * The rest is the SDK's own error text arriving by the same route: a status
 * for each code Anthropic documents as retryable, the `error.type` names those
 * bodies carry, and the socket failures that never reach a status at all.
 *
 * Narrow in three deliberate ways. It never sees an allowance refusal, because
 * `isUsageLimit` is tested first and a wall is not a blip. It matches no 4xx
 * but 408 and 429 — a malformed request, a revoked key or an exhausted credit
 * balance fails identically however many times it is retried. And the status
 * match is anchored to the `API Error:` prefix, because a bare `429` or `500`
 * is ordinary text.
 */
export function isTransientApiError(text: string): boolean {
  if (!text) return false;
  return (
    /mid-response|mid-stream|before producing a response/i.test(text) ||
    /\bAPI Error:\s*(?:408|429|500|502|503|504|529)\b/i.test(text) ||
    /\b(?:overloaded_error|api_error|rate_limit_error|timeout_error)\b/i.test(
      text,
    ) ||
    /\bconnection error\b|\bunable to connect to api\b/i.test(text) ||
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b/.test(
      text,
    ) ||
    /socket hang up|fetch failed/i.test(text)
  );
}

/**
 * Whether a transient failure is the provider refusing this app's request rate.
 *
 * A **strict subset** of `isTransientApiError`, and deliberately nothing more:
 * both patterns here already match there, so this widens nothing about what is
 * retried at all. All it decides is which ladder and which sentence, and that
 * distinction is the whole of why it exists. A dropped connection is a blip
 * that clears in seconds whatever this app does; a 429 at twenty-five
 * concurrent runs against one account is the provider describing *this app's
 * own steady-state request rate*, so it persists for exactly as long as the
 * fleet keeps asking — and the three fast retries written for a dropped socket
 * then become three synchronised twenty-five-wide waves into the condition
 * that caused it, followed by the whole fleet `failed` inside ninety seconds.
 *
 * `isTransientApiError` is untouched: it is unit-tested against sentences read
 * out of the shipped binary, and the classification was never what was wrong.
 */
export function isRateLimited(text: string): boolean {
  if (!text) return false;
  return /\bAPI Error:\s*429\b/i.test(text) || /\brate_limit_error\b/i.test(text);
}

/** Which of the five things a refused work cycle actually was. */
export type RefusalKind =
  /** The subscription allowance is used up. It refills on its own. */
  | "allowance"
  /** The provider refused the content itself. Nothing here clears it. */
  | "policy"
  /** The provider is refusing this app's request rate. Its own ladder. */
  | "rate-limit"
  /** A transport or upstream fault that clears by itself in seconds. */
  | "transient"
  /** Neither: the CLI refused the request for a reason of its own. */
  | "other";

/**
 * Name the refusal, once, so every decision below reads the same answer.
 *
 * The classifiers were called inline and in this order, with `retryable`
 * carrying a `!limited` of its own to keep them apart. Naming the answer is
 * what lets the decision beside it be pure and tested: the predicates are regex
 * matches over sentences read out of the shipped binary, and the thing that
 * goes wrong is not the matching but what is done with it.
 *
 * The order is load-bearing. A wall is tested first, because no backoff refills
 * an allowance and `isTransientApiError` would otherwise claim a 429 the
 * provider meant as a wall. A rate limit is tested before the general transient
 * case for the narrower reason that it *is* one — the wider predicate matches
 * every 429 too, so asking it first would file every rate limit under the
 * ladder written for a dropped socket.
 */
export function refusalKind(
  refusal: string,
  provider: RunProviderDTO | null = null,
): RefusalKind {
  // Codex's own wording first, for that CLI only: a Claude refusal that
  // happened to quote one of these sentences is not Codex's wall.
  if (provider === "codex") {
    if (isCodexUsageLimit(refusal)) return "allowance";
    if (isCodexPolicyRefusal(refusal)) return "policy";
  }
  if (isUsageLimit(refusal)) return "allowance";
  if (isRateLimited(refusal)) return "rate-limit";
  if (isTransientApiError(refusal)) return "transient";
  return "other";
}

/**
 * An allowance refusal that only ever reached stderr.
 *
 * Deliberately narrower than the `<synthetic>` path: stderr carries build
 * noise, deprecation warnings and whatever the agent's own tooling printed, so
 * only a line that classifies as an allowance refusal is promoted to one.
 * Anything else stays an ordinary log line and the exit code decides, exactly
 * as it does today. `isTransientApiError` is deliberately *not* consulted here:
 * an agent's own build output says "connection error" all the time, and a run
 * must not re-spawn because its test suite could not reach a registry.
 */
function refusalInStderr(tail: string): string | null {
  if (!tail) return null;
  return (
    tail
      .split("\n")
      .filter(Boolean)
      .reverse()
      .find((line) => isUsageLimit(line)) ?? null
  );
}

/**
 * How wide a wait is spread, as a fraction of the wait itself.
 *
 * One design for every wait in this file, because they all fail the same way.
 * Nothing here was randomised, and every input to the arithmetic is shared: the
 * ladders are module constants, and the boundary comes from a `currentSnapshot()`
 * whose file scan is *coalesced* across concurrent callers, so twenty-five runs
 * refused inside the same minute read one block boundary and compute one answer
 * between them. Reproduced by the budgets sweep at exactly that: one distinct
 * `resume_at` across twenty-five runs. They then wake together, spawn together
 * and — because the boundary is approximate in both directions — are refused
 * together, three times, at which point `MAX_PAUSES_PER_RUN` ends the fleet.
 *
 * Half the wait, so the band is wide enough to matter and the ladder still
 * climbs strictly: each rung's floor stays above the one below's ceiling, which
 * is what keeps "the second failure in a row waits longer" true of every pair
 * rather than only on average.
 */
const JITTER_FRACTION = 0.5;

/**
 * The most any one wait is lengthened by the spread.
 *
 * A parked run is holding a checkout and a folder, so the spread has to be paid
 * for out of somebody's throughput. A quarter of an hour is enough to put
 * twenty-five wakes about half a minute apart — the point being that the first
 * few discover the true boundary and the rest re-park with fresh information —
 * and small enough beside a five-hour window to be worth that.
 */
const MAX_JITTER_MS = 15 * 60_000;

/**
 * The narrowest useful spread on a wait the *sweeper* serves.
 *
 * A parked run does not wake at its `resume_at`; it wakes at the first sweep
 * after it, and `SWEEP_MS` is 60 seconds. So a band narrower than a tick is
 * invisible — every run in it is due in the same pass whatever the arithmetic
 * said. Three ticks is the floor, and it is a property of the sweeper rather
 * than of the jitter, which is why the caller passes it and the in-process
 * retry ladder does not.
 */
const REFUSAL_JITTER_FLOOR_MS = 3 * SWEEP_MS;

/**
 * How much to add to one wait so a fleet computing one answer does not act on
 * it as one.
 *
 * Uniform over `[0, width]` and **never negative**: jitter may only ever delay.
 * Both callers have a floor underneath them that exists for its own reason —
 * `MIN_REFUSAL_WAIT_MS` so nothing re-spawns straight back into a wall, and the
 * ladder's own rung so a retry is not a hot loop — and a spread that could
 * shorten a wait would quietly undo either.
 *
 * `random` is a parameter rather than a call to `Math.random` inside, so the
 * determinism the existing cases pin stays reachable: passed `() => 0` this
 * contributes nothing and every wait is exactly what it was before.
 */
export function jitterMs(
  wait: number,
  random: () => number,
  floorMs = 0,
): number {
  const width = Math.min(
    Math.max(wait * JITTER_FRACTION, floorMs),
    MAX_JITTER_MS,
  );
  if (width <= 0) return 0;
  return Math.round(random() * width);
}

/** How long a refused run waits when the boundary it can see has already passed. */
const REFUSAL_BACKOFF_MS = [20 * 60_000, 40 * 60_000, 60 * 60_000];
/** Never re-spawn into the same wall immediately, whatever the arithmetic says. */
const MIN_REFUSAL_WAIT_MS = 5 * 60_000;
/** Never hold a folder longer than one window plus slack on a refusal. */
const MAX_REFUSAL_WAIT_MS = 6 * 3_600_000;
/**
 * How many times one run may wait out a refusal, and how many work cycles a
 * live guard may cut short and have refunded. Two counts on two columns, and
 * the one number bounds each.
 *
 * Refusals are counted on `runs.refusal_pauses`, and not on `pause_count`. A
 * refusal is someone else's claim about someone else's counter, and a misread
 * one must not re-park forever. Only the refusal branch advances the count: a
 * run that stepped aside at its own 5-hour guard has not waited out a refusal,
 * and charging it one failed the run at its first real wall. `reopenRun` zeroes
 * it, because a run failed `pauses-spent` and picked up by hand is the fresh
 * attempt this cap was not meant to span — carried, the count failed it again
 * at the next wall without one wait.
 *
 * Guard refunds are counted on `runs.guard_refunds`. A `live-resume` cycle the
 * live guard cut is refunded to `iterations`, and unbounded that refund stops
 * `maxIterations` from advancing: a run whose cycle is longer than the share of
 * a window its guard allows never completes one, so the cycle cap never ends
 * it and a run with no time limit parks for ever. Past this many a cut cycle
 * stays charged. Nothing resets the count, `reopenRun` included: it corrects
 * `iterations`, and a pick-up carries `iterations`.
 *
 * `pause_count` counts every park of either kind and is never reset, because
 * `ensureWorktree` reads it as "this run has worked before".
 */
export const MAX_PAUSES_PER_RUN = 3;

/**
 * How long a run waits before re-spawning after a transient API failure.
 *
 * Seconds, not minutes: these are dropped connections and overload bursts, and
 * the whole point of separating them from an allowance refusal is that there
 * is no window to wait out. The ladder still climbs, because the second
 * failure in a row is evidence the first was not a one-off.
 *
 * Retried in place rather than parked. `resume_at` and `sweepPaused` exist to
 * wait out a five-hour window, and parking a run for a 20-second fault would
 * yield its folder to whatever is queued behind it — for a run whose session
 * is intact and whose next cycle is seconds away.
 */
const TRANSIENT_BACKOFF_MS = [5_000, 20_000, 60_000];

/**
 * How long a run waits before re-spawning after the provider refused its rate.
 *
 * Minutes, where the ladder above is seconds, and the difference is what the
 * two faults are. A dropped socket clears in seconds whatever this app does. A
 * 429 at twenty-five concurrent runs against one account *is* this app's own
 * request rate, so it lasts as long as the fleet keeps asking — and 5/20/60
 * seconds against it is three twenty-five-wide waves into the condition that
 * produced it, then the whole fleet `failed` inside ninety seconds with every
 * dependent chain `blocked` behind it.
 *
 * The wait is the back-pressure, and it is the only lever this path has: a run
 * that is sleeping is a run that is not asking. Ordinary jitter spreads the
 * waves on top of it, so twenty-five runs stop arriving as one.
 *
 * ~17 minutes of tolerance at the floor of the spread and ~26 at its ceiling.
 * That bounds the tolerance; it does not promise the fleet survives, and the
 * stop reason at the end says so and names the lever that actually fixes it —
 * `maxConcurrentRuns`, which is the N this whole failure is proportional to.
 * The run's own time limit still bounds the ladder from the other side: a retry
 * re-enters the loop at the top, so `evaluateBudget` reads `maxDurationMinutes`
 * before every one of these re-spawns — and this wait counts against it, unlike
 * a park, because the run sleeps in its own frame rather than yielding the row.
 * `paused_at` is what `maxDurationMinutes` now subtracts, and nothing here sets
 * it.
 */
const RATE_LIMIT_BACKOFF_MS = [30_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];

/** Which ladder a retryable refusal climbs. */
const RETRY_LADDERS: Record<"transient" | "rate-limit", readonly number[]> = {
  transient: TRANSIENT_BACKOFF_MS,
  "rate-limit": RATE_LIMIT_BACKOFF_MS,
};

/**
 * How many transient failures **in a row** one run may retry.
 *
 * Counted consecutively and reset by any cycle that gets through, so a long
 * run that meets one blip an hour is never terminated by the total, while an
 * upstream that is actually down ends the run inside ~85 seconds and says so.
 * Held in `startRun`'s own frame rather than on the row, like `resumeRetried`
 * and unlike `pause_count`: a restart hours later is not "in a row".
 */
export const MAX_TRANSIENT_RETRIES = TRANSIENT_BACKOFF_MS.length;

/** The same count for a rate limit, whose ladder is its own. */
export const MAX_RATE_LIMIT_RETRIES = RATE_LIMIT_BACKOFF_MS.length;

/** How many retries in a row a refusal of this kind is allowed. */
export function maxRetriesFor(kind: "transient" | "rate-limit"): number {
  return RETRY_LADDERS[kind].length;
}

/**
 * How long to wait before re-spawning, for one attempt of one kind.
 *
 * A pure function of the attempt index and a randomness source, which is the
 * whole point: it was `TRANSIENT_BACKOFF_MS[transientRetries]`, a constant
 * lookup, so twenty-five runs meeting one failure at one instant retried at
 * exactly t+5s, t+25s and t+85s together — each wave twenty-five simultaneous
 * spawns, which is the condition a rate limit is describing.
 *
 * Jitter is the shared `jitterMs`, so this and `refusalResumeAt` spread the
 * same way for the same reason: additive only, and half the rung wide. Half is
 * what keeps the ladder *strictly* climbing — every rung's floor stays above
 * the one below it at the top of its band, so "the second failure in a row
 * waits longer" is true of every pair rather than true on average. No floor is
 * passed: this wait is slept in-process rather than served by the 60-second
 * sweeper, so any spread at all is real.
 */
export function transientBackoffMs(o: {
  attempt: number;
  kind: "transient" | "rate-limit";
  random?: () => number;
}): number {
  const ladder = RETRY_LADDERS[o.kind];
  const base = ladder[Math.min(Math.max(o.attempt, 0), ladder.length - 1)];
  return base + jitterMs(base, o.random ?? Math.random);
}

/** Why a refused run is being ended rather than retried or parked. */
export type RefusalCause =
  /** A wall, met as often as one run may wait one out. */
  | "pauses-spent"
  /** Transport faults in a row, with the ladder spent. */
  | "retries-spent"
  /** The provider refusing this app's request rate, with its ladder spent. */
  | "rate-limited"
  /** The provider refusing the content on policy. */
  | "content-policy"
  /** Not a wall and not a blip — nothing here would clear. */
  | "other";

/** What the loop does about a work cycle the provider refused. */
export type RefusalPlan =
  /** Sleep the ladder's entry for `attempt` and re-spawn into the same session. */
  | { action: "retry"; attempt: number; kind: "transient" | "rate-limit" }
  /** Park and wait the window out. */
  | { action: "park" }
  /** End the run, and say which of the four endings it was. */
  | { action: "fail"; cause: RefusalCause };

/**
 * What to do about a refused work cycle.
 *
 * Extracted from `startRun` and pure for `releasableRuns`' reason: every way of
 * being wrong here is silent and expensive in one direction or the other — a
 * blip that ends a run holding a live session, or a wall re-spawned into three
 * more times, or a fleet ended for a condition that refills on its own.
 *
 * **There is no `enforcement` argument, and its absence is the fix.** The gate
 * used to be `limited && policy.enforcement === "live-resume"`, so on the
 * default `between-cycles` — which is what the run form starts from, what
 * `DEFAULT_CHAT_GUARDS` carries, and therefore what every untemplated chat
 * proposal, orchestrator-block emission and workflow node runs under — a wall
 * ended the run. That coupled two unrelated facts: `enforcement` is the
 * operator's answer to *when guards are read*, where the 5-hour window
 * refilling on its own is a fact about the provider, and the one quantity this
 * app already reasons about as waitable. Twenty-five runs sharing one account
 * meet that wall as a matter of course, so the ordinary outcome was a fleet
 * written `failed`, terminally, needing a run page opened per run. Nothing on
 * the enforcement control said so, because the control is not about this.
 *
 * What still bounds it is unchanged. `MAX_PAUSES_PER_RUN` caps how often one
 * run may wait — a refusal is someone else's claim about someone else's
 * counter, and a misread one must not park for ever — and the run's wall clock
 * is still a terminus it cannot wait out, checked ahead of the window by
 * `evaluateBudget` at the pre-cycle guard and again by `sweepPaused`, which
 * ends a parked run on a verdict that can never clear rather than leaving it
 * holding a folder.
 */
export function refusalDisposition(o: {
  kind: RefusalKind;
  pauseCount: number;
  transientRetries: number;
}): RefusalPlan {
  if (o.kind === "allowance") {
    return o.pauseCount < MAX_PAUSES_PER_RUN
      ? { action: "park" }
      : { action: "fail", cause: "pauses-spent" };
  }
  if (o.kind === "transient" || o.kind === "rate-limit") {
    return o.transientRetries < maxRetriesFor(o.kind)
      ? { action: "retry", attempt: o.transientRetries, kind: o.kind }
      : {
          action: "fail",
          // Two endings, not one. "The upstream is down" and "we were rate
          // limited and gave up" call for opposite responses — wait, versus
          // reduce how many runs share this account — and a single sentence
          // about "a transient API error" tells the operator neither.
          cause: o.kind === "rate-limit" ? "rate-limited" : "retries-spent",
        };
  }
  if (o.kind === "policy") return { action: "fail", cause: "content-policy" };
  return { action: "fail", cause: "other" };
}

/**
 * What a run's row says when a refusal ended it for good.
 *
 * A `switch` rather than the conditional chain this was, because the four
 * sentences are four different instructions to the operator and the chain's
 * final arm was also its fallback: a fifth `RefusalCause` added upstream would
 * have silently rendered as "refused the request", losing the one line telling
 * a person what to do about it. The `never` arm makes that a build failure.
 */
export function refusalStopReason(
  cause: RefusalCause,
  refusal: string,
  provider: RunProviderDTO | null = null,
): string {
  // The CLI that refused, by name: a Codex run's refusal reported as Claude's
  // sends the operator to the wrong account and the wrong status page, and a
  // local run's to an account it never used.
  const cli = provider === "codex" ? "Codex" : provider === "local" ? "Pi" : "Claude Code";
  const vendor = provider === "codex" ? "Codex" : provider === "local" ? "the local server" : "Claude";
  switch (cause) {
    // Named as attempts rather than as the wall, because those are different
    // facts and the operator's next move differs. The allowance may well have
    // refilled by now; what has run out is how often one run may wait for it
    // without anybody looking.
    case "pauses-spent":
      return `${vendor} refused the work cycle for want of allowance again, after this run had already waited out ${MAX_PAUSES_PER_RUN} windows. Out of waits rather than out of allowance: ${refusal}`;
    // Reached only with the retries spent, so say that rather than reporting
    // the last attempt as if it were the only one.
    case "retries-spent":
      return `${cli} hit a transient API error on ${MAX_TRANSIENT_RETRIES + 1} attempts in a row: ${refusal}`;
    // A different sentence from the one above, because the operator's response
    // is the opposite. An upstream that is down clears on its own and waiting
    // is right; a rate limit at this concurrency is the account describing how
    // much of it this app is using, and waiting changes nothing that lowering
    // the cap would not change faster.
    case "rate-limited":
      return `${cli} was rate limited on ${MAX_RATE_LIMIT_RETRIES + 1} attempts in a row, over ${Math.round(
        RATE_LIMIT_BACKOFF_MS.reduce((a, b) => a + b, 0) / 60_000,
      )} minutes or more of backing off. This is the account refusing this app's own request rate rather than being unreachable, so lower the concurrent-run limit rather than waiting: ${refusal}`;
    // What the operator can change, because the run cannot: the provider's
    // filter read the brief, and the same brief re-spawned is refused again.
    case "content-policy":
      return `OpenAI's content filter refused this ${cli} run's request, which is OpenAI's decision rather than this app's. Rephrase the brief — a bug hunt reads less like security research as "write a failing test for each defect" than as "demonstrate each one" — pick another Codex model, or run it on Claude: ${refusal}`;
    case "other":
      return `${cli} refused the request: ${refusal}`;
  }
  const unreachable: never = cause;
  throw new Error(`Unhandled refusal cause: ${String(unreachable)}`);
}

/**
 * The two sentences a 2.1.319 `--resume` answers with for a transcript that is
 * on disk and that the CLI will not continue: an empty, non-JSON or unreadable
 * file ("No conversation found with session ID: <id>") and one ending in the
 * line the CLI appends when the model ends the conversation ("Claude ended this
 * conversation."). The hand command is no way back from either, measured:
 * `claude --resume` on an empty transcript printed the first and exited 1, and
 * on an ended one answered its first prompt with the second. So for these
 * `exitStopReason` points at the new-run form instead, whose link text is in
 * `src/app/runs/[id]/page.tsx`.
 *
 * Matched on the text because the CLI gives no code for either: the result is a
 * zeroed `error_during_execution` whose only distinguishing field is `errors`.
 */
const SESSION_CANNOT_CONTINUE = [
  "No conversation found with session ID",
  "Claude ended this conversation.",
] as const;

/**
 * The command that picks a run's recorded session back up by hand.
 *
 * One place for the rule because two stop reasons name it — `exitStopReason`
 * for a cycle that could not resume, and `reconcileOnBoot` for a run a crash
 * left `running` — and a Codex run's `runs.session_id` is a Codex thread id,
 * so "claude --resume <thread id>" sends the operator to a command that has
 * never heard of it. `codex resume` is the subcommand the pinned 0.153.4 lists
 * for picking a recorded session back up by hand (`codex exec resume` is the
 * non-interactive one this app spawns). A local run is Claude Code.
 *
 * So is a NULL provider. The run page still says "not recorded", because nobody
 * chose a CLI for it, but `session_id` holds whatever the run's own spawn
 * reported and `selectCycleAdapter` spawns a NULL row as Claude Code. A row
 * older than the column cannot be a Codex run either: the column arrived
 * refusing Codex at the door (26ec909d), before any cycle could be spawned as
 * Codex (d91c2cc31).
 */
function handResumeCommand(provider: RunProviderDTO | null, sessionId: string): string {
  if (provider === "codex") return `codex resume ${sessionId}`;
  // A local session is a Pi session file in its run's own directory of the
  // local store, named by a glob a shell expands to it. A cycle's own config
  // directory is gone once it ends, so a resume by hand names the file and
  // leaves the server and model to whoever types it.
  if (provider === "local") return `pi --session ${PI_SESSIONS_DIR}/*/*_${sessionId}.jsonl`;
  return `claude --resume ${sessionId}`;
}

/**
 * What a run's row says when its CLI exited non-zero with no refusal sentence,
 * or could not resume the session it was handed (`resumeTarget` non-null).
 *
 * Named for the CLI that exited, `refusalStopReason`'s rule; the hand command
 * follows the same rule through `handResumeCommand`.
 *
 * `cliSentence` is the CLI's own account of why, when it gave one — a startup
 * failure's stderr line, or the text or `errors` of a result that said
 * `is_error: true`. On the plain exit it is the whole account. A cycle that
 * could not resume its session leads with the hand command, which is what the
 * operator can do, and quotes the sentence after it as a second sentence, which
 * is why: the command answers a different question and must not be displaced.
 * Except for `SESSION_CANNOT_CONTINUE`'s sentences, where the command is no
 * answer and the reason leads with how to start the task over.
 */
export function exitStopReason(
  provider: RunProviderDTO | null,
  exitCode: number,
  resumeTarget: string | null,
  cliSentence: string | null = null,
): string {
  const codex = provider === "codex";
  const cli = provider === "local" ? "Pi" : RUN_PROVIDER_LABEL[codex ? "codex" : "claude"];
  if (resumeTarget === null) {
    // Quoted, because the sentence can end in a path or a flag and a full stop
    // after it would read as part of one.
    return cliSentence
      ? `${cli} exited with code ${exitCode} and said: “${cliSentence}”.`
      : `${cli} exited with code ${exitCode}.`;
  }
  if (!codex && provider !== "local" && cliSentence !== null && SESSION_CANNOT_CONTINUE.some((s) => cliSentence.includes(s))) {
    return `${cli} cannot resume this run's session ${resumeTarget} (exit ${exitCode}), and picking the run up again or resuming it by hand would end the same way. Its work is still on disk. To start the task over, use “Start another like this” on this run's page: it opens the new-run form with the same task, folder and limits. ${cli} said: “${cliSentence}”.`;
  }
  const command = handResumeCommand(provider, resumeTarget);
  const pickUp = `Could not resume this run's ${cli} session (exit ${exitCode}). Its work is still on disk; pick it up by hand with: ${command}`;
  return cliSentence ? `${pickUp}. ${cli} said: “${cliSentence}”.` : pickUp;
}

/**
 * The log line for a resume that came back under a different session id.
 *
 * Named for the CLI that reported the id, `exitStopReason`'s rule: the
 * `onSession` callback is shared by both providers and `handleCodexStreamLine`
 * calls it with the Codex thread id, so a Codex cycle whose `thread.started`
 * names another thread was logged as Claude Code's doing. A local run is still
 * Claude Code.
 */
export function changedSessionNotice(
  provider: RunProviderDTO | null,
  resumeTarget: string,
  reportedSessionId: string,
): string {
  const cli = provider === "local" ? "Pi" : RUN_PROVIDER_LABEL[provider === "codex" ? "codex" : "claude"];
  return `This work cycle asked to resume session ${resumeTarget}, and ${cli} reported session ${reportedSessionId}. Later cycles will continue ${reportedSessionId}.`;
}

/**
 * Sleep, unless the run is interrupted first.
 *
 * The loop's `cancelled` checkpoints only run between cycles, so sleeping
 * straight through a backoff would leave `stopRun` unacknowledged for its whole
 * length — the operator presses stop and watches the row sit `running`. Polled
 * rather than event-driven because `interruptRun` is the single kill path, and
 * a second notification channel into it is a second thing to keep in sync.
 */
async function waitUnlessInterrupted(id: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (interrupts.has(id)) return;
    const slice = Math.min(500, until - Date.now());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, slice).unref?.();
    });
  }
}

/**
 * When a run refused for want of allowance should try again.
 *
 * `boundary` is the end of the window the refusal belongs to, as far as this
 * app can tell, or null when it cannot tell. Two things make it unreliable,
 * and both are why this is a backoff rather than a single computed instant:
 *
 * A derived boundary is approximate in both directions. It runs late by the
 * opening turn's latency, because a block is anchored on the response we can
 * see rather than the request that actually opened the window; and it runs
 * early whenever the window was really opened by work this app cannot see at
 * all — claude.ai, Desktop and Cowork spend the same allowance and write no
 * local transcript. Only an operator-supplied `sessionResetOverrideAt` is
 * exact.
 *
 * And once that early boundary passes, the derived one becomes actively
 * misleading: a refusal writes a zero-token `<synthetic>` record into the
 * transcript, which opens a *fresh* block, so `session.endsAt` jumps five
 * hours into the future for a window that reopens in minutes. Hence the
 * caller's boundary is drawn from the last block with real spend in it, and a
 * boundary in the past falls through to the backoff instead of being trusted.
 *
 * All of which is a statement about *one* run, and every input to it is shared
 * by the fleet — so the answer is spread before it is returned. See
 * `jitterMs`: the reasoning behind `RESUME_MARGIN_MS`, that waking exactly at a
 * boundary is risky, is the same reasoning at a fleet's scale. The spread lands
 * *after* the floor and the cap, so `MIN_REFUSAL_WAIT_MS` still holds and no
 * run waits past `MAX_REFUSAL_WAIT_MS`; the band collapses only at that cap,
 * which a real 5-hour boundary cannot reach (`lastSpendingWindowEnd` is at most
 * five hours out, and the longest rung of the ladder is one).
 */
export function refusalResumeAt(o: {
  boundary: number | null;
  pauseCount: number;
  now: number;
  /** Injected so the determinism the cases beside this one pin stays reachable. */
  random?: () => number;
}): number {
  const backoff =
    REFUSAL_BACKOFF_MS[Math.min(o.pauseCount, REFUSAL_BACKOFF_MS.length - 1)];
  const target =
    o.boundary !== null && o.boundary > o.now
      ? o.boundary + RESUME_MARGIN_MS
      : o.now + backoff;
  const settled = Math.min(
    Math.max(target, o.now + MIN_REFUSAL_WAIT_MS),
    o.now + MAX_REFUSAL_WAIT_MS,
  );
  const spread = jitterMs(
    settled - o.now,
    o.random ?? Math.random,
    REFUSAL_JITTER_FLOOR_MS,
  );
  return Math.min(settled + spread, o.now + MAX_REFUSAL_WAIT_MS);
}

/**
 * End of the newest window that actually holds spend, or null if none does.
 *
 * `snapshot.session.endsAt` is the wrong input for a refusal: the refusal's own
 * zero-token record opens a block of its own, and an empty block's boundary
 * describes nothing. Blocks arrive newest first.
 */
export function lastSpendingWindowEnd(snapshot: UsageSnapshot): number | null {
  return snapshot.blocks.find((b) => b.agg.costGuardUSD > 0)?.endsAt ?? null;
}

/* ------------------------------------------------------------------ */
/* Git                                                                 */
/* ------------------------------------------------------------------ */

export interface IsolationPlan {
  mode: "worktree" | "none";
  /** Why isolation was not used. Surfaced so a silent downgrade is impossible. */
  reason?: string;
  /** The repository a checkout is cut from. Set only in `mode: "worktree"`. */
  repoRoot?: string;
  /**
   * The repository the folder is in, in either mode, whenever git could say.
   * Separate from `repoRoot` because most refusals are made *about* a
   * repository — a subfolder of one, one at the mount root — and the run is
   * still in it, which is what repository spend files it under.
   */
  repository?: string;
  base?: string;
  /** Branch the base commit was taken from — where this work lands. */
  baseBranch?: string;
  worktreePath?: string;
  branch?: string;
}

/**
 * The predecessor's side of a continued branch, as the decision below reads it.
 *
 * A projection of `RunRow` rather than the row itself, so the resolution stays
 * a function of six recorded facts and can be tested without a database.
 */
export interface ContinuedBranch {
  runId: string;
  isolation: RunRow["isolation"];
  repoRoot: string | null;
  branch: string | null;
  /** The chain's original base commit, not this predecessor's tip. */
  base: string | null;
  baseBranch: string | null;
  /** The checkout it worked in, which this run reuses when it is free. */
  worktreePath: string | null;
}

/**
 * Where a run works, on what branch, and measured from where.
 *
 * Three modes, and the third is why this is pure and separated from every
 * syscall around it. `isolate: false` works in the operator's folder;
 * `continueFrom: null` cuts a fresh branch from the folder's HEAD; and a
 * continuation adopts the predecessor's branch *and its base*, which is the
 * whole point — `worktree_base` is what `diff.ts`, `review.ts`, `emitHandoff`
 * and the merge itself measure from, so taking the predecessor's tip instead
 * would show and land only the last link and leave the earlier agents' commits
 * invisible in every one of them.
 *
 * A continuation that cannot be honoured **throws**, and so does an ordinary
 * isolated run on a repository whose checkout slots have run out. What still
 * degrades to `mode: "none"` with a reason is isolation being *unavailable* —
 * not a git repository, a bare one, submodules, isolation switched off — where
 * working in the folder is still the work the operator asked for. Running out
 * of slots is not one of those: isolation is available and used up, and putting
 * the run in the folder instead means an agent editing the operator's own
 * checkout on whatever branch it is standing on, which is the failure isolation
 * exists to prevent rather than a lesser form of it. So both are a sentence and
 * a refusal, never a downgrade.
 */
export function resolveIsolation(o: {
  runId: string;
  isolate: boolean;
  /** `probeIsolation`'s answer for the folder. Ignored when not isolating. */
  probe: IsolationPlan;
  continueFrom: ContinuedBranch | null;
  /**
   * The predecessor's own checkout, when no active run holds it. Null means it
   * has been taken over, and a fresh slot is used instead — see the note on
   * slot choice in `planWorkspace`.
   */
  inheritedSlot: string | null;
  /** The next free checkout slot for this repository, or null when none is. */
  freeSlot: string | null;
  /**
   * What the allocator saw when `freeSlot` is null, for the refusal to name.
   *
   * Required rather than optional so a caller cannot drop it by omission and
   * silently turn a sentence that says which of the three causes took the slots
   * into one that says nothing. Null is legitimate and means no allocation was
   * attempted — a continuation working in the checkout it inherited, or a
   * folder that cannot be isolated at all.
   */
  slotCensus: SlotCensus | null;
}): IsolationPlan {
  const cont = o.continueFrom;

  if (!o.isolate) {
    if (cont) {
      throw new Error(
        `This run is set to continue run ${shortId(cont.runId)}'s branch, which it cannot do ` +
          "without a checkout of its own. Turn isolation back on, or drop the dependency's branch hand-over.",
      );
    }
    return { mode: "none", reason: "Isolation was turned off for this run." };
  }

  if (!cont) {
    if (o.probe.mode !== "worktree" || !o.probe.repoRoot) return o.probe;
    if (!o.freeSlot) {
      // The one downgrade that was never an answer. Every other `mode: "none"`
      // here is isolation being *unavailable* — not a repository, a bare repo,
      // submodules — where working in the folder is still the work the operator
      // asked for. This one is isolation being available and used up, and
      // absorbing it puts an agent in the operator's own checkout on whatever
      // branch it is standing on, unable even to commit. Same reasoning as the
      // continuation refusal below, which has said so since it was written.
      throw new Error(slotExhaustionRefusal(o.probe.repoRoot, o.slotCensus));
    }
    return {
      ...o.probe,
      worktreePath: o.freeSlot,
      // Per run, not per slot: a slot is reused by later runs, and a reused
      // branch name would move the ref off the previous run's commits. It is
      // also what makes a branch unclaimable by anyone else — no other run can
      // ever mint this name, and a continuation only ever adopts one it was
      // explicitly pointed at.
      branch: `uf/${path.basename(o.freeSlot)}-${o.runId.slice(0, 8)}`,
    };
  }

  const name = `run ${shortId(cont.runId)}`;
  if (cont.isolation !== "worktree" || !cont.branch) {
    throw new Error(
      `Set to continue ${name}'s branch, but that run has no branch of its own — it worked directly in the folder.`,
    );
  }
  if (!cont.base || !cont.repoRoot) {
    throw new Error(
      `Set to continue ${name}'s branch (${cont.branch}), but that run never recorded where the branch started, ` +
        "so there is no range for a diff or a merge to measure from.",
    );
  }
  if (o.probe.mode !== "worktree" || !o.probe.repoRoot) {
    throw new Error(
      `Set to continue ${name}'s branch (${cont.branch}), but this folder cannot be given a checkout: ${
        o.probe.reason ?? "isolation is unavailable here."
      }`,
    );
  }
  if (o.probe.repoRoot !== cont.repoRoot) {
    throw new Error(
      `Set to continue ${name}'s branch (${cont.branch}), which is in ${cont.repoRoot}, but this run is on ` +
        `${o.probe.repoRoot}. A branch cannot be carried between repositories.`,
    );
  }

  const slot = o.inheritedSlot ?? o.freeSlot;
  if (!slot) {
    // Its own sentence rather than `slotExhaustionRefusal`, which is worded for
    // a run that merely asked for a checkout: this one names the predecessor,
    // because what is lost is that run's commits and not just the isolation.
    // Both refuse — this branch always did, and the ordinary one now does too.
    throw new Error(
      `Set to continue ${name}'s branch (${cont.branch}), but every isolated checkout for this ` +
        "repository still holds uncommitted work and there is nowhere to put this one. Commit or " +
        "delete what is left in the checkout store, then start this run again.",
    );
  }

  return {
    mode: "worktree",
    repoRoot: o.probe.repoRoot,
    // The predecessor's, not the probe's. `probeIsolation` reports the folder's
    // HEAD, which has moved on since the chain started — measuring from it
    // would drop every commit made before this link.
    base: cont.base,
    baseBranch: cont.baseBranch ?? undefined,
    worktreePath: slot,
    branch: cont.branch,
  };
}

/** Path-safe, readable name for a directory. Anything else becomes a dash. */
function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
}

/**
 * The name one repository's checkouts are stored under, unique per repository.
 *
 * `slugify` alone is lossy, and the collision that follows is silent and
 * permanent: the path separator and the substitution character are both `-`, so
 * `acme/web` and `acme-web` reduce to one slug and `allocateSlotPath` hands both
 * repositories the same directory. Neither of its two escapes catches it — the
 * other repository's checkout is a clean tree, so it is never `dirty`, and once
 * its run is terminal it is not `taken` either — so every isolated run on the
 * second repository dies at `git worktree add` with `already exists`,
 * deterministically, on the lowest slot, for ever.
 *
 * So the readable part is kept for the operator and a digest of the exact
 * mount-relative path is appended to carry the identity. Escaping the
 * substitution character (`-` → `--`, `/` → `-`) was the alternative and it
 * does not actually work: a run of three dashes has two preimages (`a-/b` and
 * `a/-b` both encode to `a---b`), and `slugify` also lower-cases and collapses
 * runs, so `my  project` and `My project` would go on meeting. A digest is over
 * the string itself, so none of that reaches it, and no later edit to the
 * readable half can quietly reintroduce a collision.
 *
 * It is fixed-width and sits immediately before the caller's own `-<slot>` or
 * `-<suffix>`, which is what keeps the whole directory name unambiguous: the
 * trailing field is the slot, the field before it is the identity.
 */
export function worktreeSlug(relPath: string): string {
  // 48 bits, over the path as it stands on disk — case included, since a path
  // that differs only in case is the same directory on a case-insensitive
  // filesystem and so cannot be a second repository.
  const digest = createHash("sha256").update(relPath).digest("hex").slice(0, 12);
  return `${slugify(relPath)}-${digest}`;
}

/** `worktreeSlug` for a repository, however it is named inside its mount. */
export function repoSlug(repoRoot: string): string {
  return worktreeSlug(describeFolder(repoRoot).relPath || path.basename(repoRoot));
}

/**
 * A `[submodule "…"]` section in git's config format.
 *
 * Its own function, pure and tested, because both ways of being wrong are
 * silent: too lax and a superproject gets the second checkout git says it must
 * not have; too greedy and a repository loses isolation for good, which is what
 * an existence check did here for five days — an unattended run's `git add -A`
 * committed an empty `.gitmodules` along with ten other stray dotfiles, and
 * every run on this repository afterwards worked in the operator's own checkout
 * on whatever branch it was standing on. Nothing threw: a folder run is a
 * legitimate degrade, so the only symptom was a scheduling note.
 *
 * Section names are case-insensitive in that format, and a header may be
 * indented. Read rather than asked of `git config -f`, which would put a fifth
 * subprocess inside `createRun`'s no-`await` window — see `slotProbes.test.ts`.
 */
export function declaresSubmodule(gitmodules: string): boolean {
  return /^[ \t]*\[[ \t]*submodule\b/im.test(gitmodules);
}

/**
 * Whether `repoRoot` is a superproject, by what its `.gitmodules` declares.
 *
 * A file that exists and cannot be read counts as one: that is the case git's
 * multiple-checkout warning is actually about, and refusing isolation is the
 * half of the answer that is only ever slower.
 */
function usesSubmodules(repoRoot: string): boolean {
  try {
    return declaresSubmodule(fs.readFileSync(path.join(repoRoot, ".gitmodules"), "utf8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * Decide whether a run can be given its own checkout.
 *
 * Every gate here exists because failing it would put a checkout somewhere it
 * does not belong, or hand the agent a tree git cannot maintain. A failure is
 * never fatal — the run falls back to working directly in the folder, which the
 * folder claim then serialises — but the reason is always recorded, because
 * silently running in the live tree when the operator asked for isolation is
 * the one outcome that would surprise in the dangerous direction.
 */
export function probeIsolation(folder: string): IsolationPlan {
  const found = findRepository(folder);
  if ("reason" in found) return { mode: "none", reason: found.reason };
  const repoRoot = found.root;

  // Anything but an exact match means the operator picked a subdirectory (or a
  // path inside someone else's repo). Branching the whole enclosing repository
  // for it would check out far more than was asked for — a $HOME that happens
  // to be a dotfiles repo is the case that makes this non-theoretical.
  if (repoRoot !== folder) {
    return {
      mode: "none",
      repository: repoRoot,
      reason: `Folder is inside the repository at ${repoRoot}, not its root.`,
    };
  }

  if (gitSync(folder, ["rev-parse", "--is-bare-repository"]).stdout === "true") {
    return {
      mode: "none",
      repository: repoRoot,
      reason: "Bare repository — nothing to check out.",
    };
  }

  // git's own documentation warns against multiple checkouts of a superproject.
  if (usesSubmodules(repoRoot)) {
    return {
      mode: "none",
      repository: repoRoot,
      reason: "Repository uses submodules.",
    };
  }

  const head = gitSync(folder, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout) {
    return {
      mode: "none",
      repository: repoRoot,
      reason: "Repository has no commits yet.",
    };
  }

  const { mountId } = describeFolder(folder);
  const mount = mountId ? mountById(mountId) : null;
  if (!mount) {
    return {
      mode: "none",
      repository: repoRoot,
      reason: "Folder is not inside a configured workspace.",
    };
  }
  const mountRoot = realMountPath(mount);

  // The worktree store is `<mount root>/.uf-worktrees`, so for a repository at
  // the mount root it is inside the working tree it serves. That is allowed only
  // while the repository's own rules ignore it: otherwise every slot is a full
  // copy of the repository in the operator's `git status`, Land refuses the
  // checkout as dirty, and a plain `git add -A` there commits each slot as a
  // gitlink.
  if (repoRoot === mountRoot && !storeIgnoredBy(repoRoot)) {
    return {
      mode: "none",
      repository: repoRoot,
      reason:
        `Repository is the workspace root, so its checkouts would go inside it, in ${WORKTREE_STORE_DIR}/, ` +
        `and its .gitignore does not ignore that directory. Add the line "${WORKTREE_STORE_DIR}/" to ` +
        `${path.join(repoRoot, ".gitignore")} and commit it, and runs here get checkouts of their own.`,
    };
  }

  // The same store seen from the repository nested below a mount root that is
  // itself a repository: the store is outside the nested one and inside the
  // outer one, with the same three consequences, and it is the outer repository's
  // rules that decide them. Refused rather than isolated anyway because one line
  // in the outer `.gitignore` clears the refusal, where slots already made
  // clear only by emptying the store.
  if (repoRoot !== mountRoot && isRepositoryRoot(mountRoot) && !storeIgnoredBy(mountRoot)) {
    return {
      mode: "none",
      repository: repoRoot,
      reason:
        `The workspace root ${mountRoot} is itself a repository, so checkouts of this one would go inside it, ` +
        `in ${WORKTREE_STORE_DIR}/, and its .gitignore does not ignore that directory. Add the line ` +
        `"${WORKTREE_STORE_DIR}/" to ${path.join(mountRoot, ".gitignore")} and commit it, and runs here get ` +
        `checkouts of their own.`,
    };
  }

  // Recorded alongside the commit, because the commit alone cannot say where
  // this work is supposed to end up. A detached HEAD answers the literal string
  // "HEAD", which names no branch — stored as null so the landing path refuses
  // rather than merging into something it guessed.
  const headBranch = gitSync(folder, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseBranch =
    headBranch.ok && headBranch.stdout && headBranch.stdout !== "HEAD"
      ? headBranch.stdout
      : undefined;

  return {
    mode: "worktree",
    repoRoot,
    repository: repoRoot,
    base: head.stdout,
    baseBranch,
  };
}

/**
 * Whether a repository's own ignore rules keep the checkout store out of it.
 *
 * Asked only of a repository at the mount root, the one whose working tree the
 * store sits in, whether the run is on that repository or on one nested below
 * it. The user-level excludes file is switched off for the question:
 * it is this container's, the operator's git on the host reads its own, and an
 * answer that leaned on it would hold here and not at the operator's terminal.
 * `.gitignore` and `info/exclude` are in the repository, so every git that
 * opens it reads them.
 *
 * It asks about the directory, which is the rule an operator writes. A pattern
 * that re-includes one slot by name under a `.uf-worktrees/*` rule would still
 * pass; that is a rule written to defeat this, not one written by mistake.
 */
function storeIgnoredBy(repoRoot: string): boolean {
  return gitSync(repoRoot, [
    "-c",
    "core.excludesFile=",
    "check-ignore",
    "-q",
    "--",
    `${WORKTREE_STORE_DIR}/`,
  ]).ok;
}

/**
 * Whether `dir` is itself a repository's working tree, by git's own answer.
 *
 * For a mount root that may or may not be one, and never more than a `stat`
 * when it is not. Asked of git alone, a mount root that is not a repository
 * climbs out of the mount to whatever repository is above it, which the
 * checkout store is not inside and which this app has no business refusing
 * over. So `.git` is looked for at `dir` itself first, and git's answer is
 * accepted only when it names `dir`: an empty `.git` directory is skipped by
 * git's discovery and would answer with the repository above. A `.git` git
 * cannot use, such as a host checkout's gitdir that does not exist under the
 * mount, is not a repository here, because the refusal this feeds names a
 * `.gitignore` line that no edit would make git able to read.
 */
function isRepositoryRoot(dir: string): boolean {
  if (!fs.existsSync(path.join(dir, ".git"))) return false;
  const top = gitSync(dir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return false;
  try {
    return fs.realpathSync(top.stdout) === dir;
  } catch {
    return false;
  }
}

/**
 * The repository `folder` is in, as git sees it, or why that cannot be said.
 *
 * Its own function because a run with isolation off asks it too, and asks
 * nothing else: the run is in its repository whether or not it gets a checkout,
 * and one `rev-parse` is the whole of what that costs inside `createRun`'s
 * no-`await` window.
 */
function findRepository(folder: string): { root: string } | { reason: string } {
  const top = gitSync(folder, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) {
    // git's own words when it has any, because "not a git repository" is a
    // conclusion this call cannot actually reach. A checkout made on the host
    // records an absolute host gitdir that does not exist under the mount, and
    // git reports exactly that — while the directory is plainly a repository
    // to the operator looking at it.
    const detail = top.stderr.split("\n")[0]?.replace(/^fatal:\s*/, "") ?? "";
    return {
      reason: detail
        ? `git cannot use this folder (${detail}) — runs here are serialised.`
        : "Not a git repository — runs here are serialised.",
    };
  }

  try {
    return { root: fs.realpathSync(top.stdout) };
  } catch {
    return { reason: "Repository root could not be resolved." };
  }
}

/**
 * Where a repo's isolated checkouts live: a hidden directory at the mount root.
 *
 * Read-only, unlike `prepareWorktreeStore`, which validates and creates — this
 * is for a caller that wants to look at the store rather than write into it.
 */
export function worktreeStore(repoRoot: string): string | null {
  const { mountId } = describeFolder(repoRoot);
  const mount = mountId ? mountById(mountId) : null;
  if (!mount) return null;
  // Dotfile-prefixed so `/api/folders` never offers a checkout as a run target.
  // For a repository below the mount root it is outside the repo, so it cannot
  // show up in `git status` or be swept into a commit as a gitlink. For one at
  // the mount root it is inside, and only the repository's ignore rule keeps it
  // out of both, which is why `probeIsolation` asks for that rule first. It asks
  // the same of a mount-root repository when the run is on one nested below it,
  // because the store is then inside that outer repository instead.
  return path.join(realMountPath(mount), WORKTREE_STORE_DIR);
}

/** Every mount's checkout store, deduplicated by the tree it really names. */
export function worktreeStores(): Array<{
  mountId: string;
  label: string;
  path: string;
}> {
  const seen = new Set<string>();
  const stores: Array<{ mountId: string; label: string; path: string }> = [];
  for (const mount of WORKSPACE_MOUNTS) {
    // Two mounts can be one host directory — compose defaults `UF_WORKSPACE_2..4`
    // to `${UF_WORKSPACE}` — and a figure that counted such a store twice would
    // report double the bytes an operator can actually reclaim.
    const store = path.join(realMountPath(mount), WORKTREE_STORE_DIR);
    if (seen.has(store)) continue;
    seen.add(store);
    stores.push({ mountId: mount.id, label: mount.label, path: store });
  }
  return stores;
}

/**
 * The checkout store, validated and created — the one place that is checked.
 *
 * Extracted so that every caller which is about to let git write a full
 * checkout somewhere gets the same three guarantees: the store is not a
 * symlink (a symlinked `.uf-worktrees` would put a checkout wherever it
 * points), it is a directory, and it still resolves inside the workspace mount.
 * Validating *before* git writes is the whole point — checking afterwards is
 * checking too late.
 */
export function prepareWorktreeStore(repoRoot: string): string {
  const store = worktreeStore(repoRoot);
  if (!store) throw new Error("Workspace mount for this repository is gone.");

  let storeStat: fs.Stats | null = null;
  try {
    storeStat = fs.lstatSync(store);
  } catch {
    storeStat = null;
  }
  if (storeStat?.isSymbolicLink()) {
    throw new Error(`Refusing to use ${store}: it is a symlink.`);
  }
  if (storeStat && !storeStat.isDirectory()) {
    throw new Error(`Refusing to use ${store}: it is not a directory.`);
  }
  if (storeStat) {
    // `lstat` and `realpath` of the store itself need nothing on the store, so a
    // mode-000 directory passes everything above and below; it is the `lstat` of
    // `<store>/<slug>-N` in `ensureWorktree` that then throws a bare `EACCES`.
    // Search is what that needs; read is asked as well because "unreadable" is
    // what the refusal says, and a store that cannot be listed is not one the
    // operator meant the server to use.
    try {
      fs.accessSync(store, fs.constants.R_OK | fs.constants.X_OK);
    } catch (error) {
      const mode = (storeStat.mode & 0o777).toString(8).padStart(4, "0");
      throw new Error(
        `Refusing to use ${store}: it is unreadable (mode ${mode}), so no checkout in it can be ` +
          "looked at or made. Give the server's user read and search permission on it, then " +
          "start this run again.",
        { cause: error },
      );
    }
  }
  if (!storeStat) {
    fs.mkdirSync(store, { recursive: true });
    // Created by the server, used by the child: under privilege separation this
    // process is root and everything it writes into a bind mount lands
    // root-owned, so a checkout store left alone would refuse the very
    // `worktree add` it exists for. Only on the creating pass — a store an
    // earlier release made already belongs to the right uid.
    chownForChild(store);
  }

  const realStore = fs.realpathSync(store);
  const { mountId } = describeFolder(repoRoot);
  const mount = mountId ? mountById(mountId) : null;
  if (!mount || !within(realMountPath(mount), realStore)) {
    throw new Error(`Refusing to use ${store}: it resolves outside the workspace.`);
  }
  return store;
}

/**
 * A path in the store for a checkout that is not a run's own slot.
 *
 * Named from the repository's path within its mount, exactly as
 * `allocateSlotPath` is, so two repositories with the same basename cannot
 * collide on one directory.
 */
export function auxWorktreePath(repoRoot: string, suffix: string): string {
  const store = prepareWorktreeStore(repoRoot);
  return path.join(store, `${repoSlug(repoRoot)}-${slugify(suffix)}`);
}

/**
 * The git directory a checkout is attached to, realpath'd.
 *
 * `--git-common-dir` rather than `--show-toplevel`, which inside a linked
 * checkout answers with the checkout itself and so can never say who owns it.
 * The answer is relative when git is run at the top of an ordinary repository,
 * so it is resolved here rather than asked for with `--path-format=absolute`,
 * which is git 2.31 and buys nothing this cannot do.
 */
function gitCommonDir(dir: string): string | null {
  const out = gitSync(dir, ["rev-parse", "--git-common-dir"]);
  if (!out.ok || !out.stdout) return null;
  try {
    return fs.realpathSync(path.resolve(dir, out.stdout));
  } catch {
    return null;
  }
}

/**
 * The repository a directory in the store belongs to, when it is not this one.
 *
 * `worktreeSlug` is what keeps two repositories out of one directory, so this
 * should now find nothing. It is here because the cost of being wrong is not a
 * bad merge but a run that fails at setup on every attempt, and because a
 * directory in the store can arrive from outside that guarantee: left by hand,
 * or by a build of this app that named slots the lossy way.
 *
 * Null for a path that is not a readable checkout — `slotIsDirty` already
 * refuses one of those, and answering "foreign" about an unreadable directory
 * would name an owner this cannot actually see.
 *
 * `ownGitDir` is the repository's own answer, for a caller in a loop: it is the
 * same value on every iteration and asking git for it again is another
 * subprocess on the admission path. `undefined` means "not supplied"; `null` is
 * a repository git could not read, which is a real answer and must not be
 * mistaken for one.
 */
function foreignSlotOwner(
  slotPath: string,
  repoRoot: string,
  ownGitDir?: string | null,
): string | null {
  if (!fs.existsSync(slotPath)) return null;
  const owner = gitCommonDir(slotPath);
  if (!owner) return null;
  const mine = ownGitDir === undefined ? gitCommonDir(repoRoot) : ownGitDir;
  if (!mine || owner === mine) return null;
  return path.basename(owner) === ".git" ? path.dirname(owner) : owner;
}

/**
 * `worktree add` failed — say whose directory it hit, when that is why.
 *
 * git's own words are `fatal: '<path>' already exists`, which names a path and
 * not the repository the path belongs to, and the operator reading it is
 * looking at a run that failed at setup for a reason nothing on the page
 * explains. Allocation skips such a directory now, so this is the sentence for
 * a slot that became somebody else's between the two.
 */
function checkoutFailure(repoRoot: string, slotPath: string, reason: string): Error {
  const owner = foreignSlotOwner(slotPath, repoRoot);
  if (!owner) return new Error(`Could not create a checkout: ${reason}`);
  const name = describeFolder(owner).relPath || owner;
  return new Error(
    `Could not create a checkout: ${reason} — ${path.basename(slotPath)} is a checkout of ${name}, ` +
      "not of this repository. Remove it once that repository is done with it, then start this run again.",
  );
}

/** True when a checkout exists and has work in it that must not be clobbered. */
function slotIsDirty(slotPath: string): boolean {
  if (!fs.existsSync(slotPath)) return false;
  const st = gitSync(slotPath, ["status", "--porcelain"]);
  // Unreadable counts as dirty: refusing to reuse is the recoverable mistake.
  return !st.ok || st.stdout !== "";
}

/**
 * How many checkouts one admission may ask git about.
 *
 * `createRun` runs from entry to INSERT with no `await`, which is what makes its
 * folder claim atomic — and what makes every subprocess it spawns a hold on the
 * one event loop that also drains every agent's stdout, feeds every SSE stream
 * and beats the server lock's heartbeat. `git status --porcelain` walks the
 * working tree with `core.fsmonitor` cleared, so on a large checkout it is
 * hundreds of milliseconds rather than the single digits the rest of the
 * admission path costs.
 *
 * Nothing bounded that walk before: dirty slots are left behind deliberately
 * (see the loop below), they are never `taken`, and so every admission
 * re-examined every one of them, for ever — 64 slots at git's own 20-second
 * ceiling in the limit. The bound is now this constant and not the repository's
 * history: at most four checkouts inspected, each costing one `status` and, only
 * when that comes back clean, one `rev-parse --git-common-dir`, plus one more
 * for the repository's own git directory. Nine git subprocesses, on top of
 * `probeIsolation`'s four.
 */
export const MAX_SLOT_PROBES_PER_ADMISSION = 4;

/**
 * How long a "this slot is not usable" answer is believed.
 *
 * Only the negative verdicts are remembered, and that asymmetry is the whole
 * safety argument: acting on a stale *dirty* reading costs a slot number, where
 * acting on a stale *clean* one hands a run a checkout `ensureWorktree` then
 * refuses by name — a run that fails at setup rather than one that takes the
 * next number. So a slot is only ever returned after this admission has seen it
 * clean for itself.
 *
 * The window exists because a dirty slot can be cleaned by something this
 * process cannot see: the operator committing or deleting the leftovers by hand.
 * The two buttons that do it from inside this app say so directly
 * (`forgetSlotVerdict`), so what this covers is only the out-of-process case,
 * and five minutes of not reusing one checkout is cheaper than re-walking the
 * whole store on every admission.
 */
const SLOT_VERDICT_TTL_MS = 5 * 60_000;

/**
 * What earlier admissions learned about each checkout slot.
 *
 * `globalThis`-pinned for the reason every other long-lived map here is: a fresh
 * Map per module evaluation silently resets on every request in dev, which would
 * make the bound above the *only* thing keeping the walk cheap and so degrade
 * every admission on a repository with a few dirty slots.
 */
const globalSlots = globalThis as unknown as {
  __ufSlotVerdicts?: Map<string, { verdict: "dirty" | "foreign"; at: number }>;
};
const slotVerdicts: Map<string, { verdict: "dirty" | "foreign"; at: number }> =
  globalSlots.__ufSlotVerdicts ?? (globalSlots.__ufSlotVerdicts = new Map());

/** A remembered refusal, or null when there is none worth believing. */
function recentSlotVerdict(slotPath: string, now: number): "dirty" | "foreign" | null {
  const seen = slotVerdicts.get(slotPath);
  if (!seen) return null;
  if (now - seen.at > SLOT_VERDICT_TTL_MS) {
    slotVerdicts.delete(slotPath);
    return null;
  }
  return seen.verdict;
}

/**
 * Forget what was learned about a checkout this app has just changed.
 *
 * Called by the two controls that exist to make a slot reusable again —
 * committing what an agent left behind, and purging a branch and its checkout
 * together. Both would otherwise be undone by the memo above for up to
 * `SLOT_VERDICT_TTL_MS`, which is the one wait an operator who has just pressed
 * the button would read as the button not having worked.
 */
export function forgetSlotVerdict(slotPath: string | null | undefined): void {
  if (slotPath) slotVerdicts.delete(slotPath);
}

/**
 * Slots a land's, a delivery's or a review block's verify command is running
 * in, with how many holds each has.
 *
 * Counted rather than a set so that one holder's release can never end
 * another's hold. The `landing` claim keeps two lands out of one folder, but a
 * review block takes no landing claim, so Land pressed on a branch a review
 * block is checking is a second holder of the same slot — and a silently lost
 * hold would hand the slot to a new run under the check still running.
 * `globalThis` for the reason `slotVerdicts` gives.
 */
const slotsUnderCheck = ((globalThis as unknown as {
  __ufSlotsUnderCheck?: Map<string, number>;
}).__ufSlotsUnderCheck ??= new Map<string, number>());

/**
 * Keep `slotPath` out of `allocateSlotPath` until the returned release is
 * called, or return null when an active run already holds it.
 *
 * Synchronous, and the test and the claim are one step, for `createRun`'s
 * reason: allocation is itself synchronous, so nothing can be given this slot
 * between the `activeRuns()` read here and the hold being visible to it.
 */
export function holdSlot(slotPath: string): (() => void) | null {
  if (activeRuns().some((r) => r.worktree_path === slotPath)) return null;
  // A borrowed slot's branch is changed by its borrower, so a check that read
  // the slot before the borrow would run on a tree that moves under it.
  if (slotsBorrowed.has(slotPath)) return null;
  slotsUnderCheck.set(slotPath, (slotsUnderCheck.get(slotPath) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (slotsUnderCheck.get(slotPath) ?? 1) - 1;
    if (left > 0) slotsUnderCheck.set(slotPath, left);
    else slotsUnderCheck.delete(slotPath);
  };
}

/**
 * Slots a review block is switching to another branch for its verify command.
 *
 * `globalThis` for the reason `slotsUnderCheck` gives, and a set beside it
 * rather than a state of its own, because a borrowed slot is also held there.
 */
const slotsBorrowed = ((globalThis as unknown as {
  __ufSlotsBorrowed?: Set<string>;
}).__ufSlotsBorrowed ??= new Set<string>());

/** Whether a review block has this slot switched to another run's branch. */
export function isSlotBorrowed(slotPath: string): boolean {
  return slotsBorrowed.has(slotPath);
}

/** `borrowSlot`'s answer: the release, or which kind of holder refused. */
export type SlotBorrow =
  | { ok: true; release: () => void }
  | {
      ok: false;
      /**
       * `check` is another verify command already running in the slot, which
       * ends within `VERIFY_TIMEOUT_MS` and is worth waiting for. `run` is an
       * active run working in it, which may be hours.
       */
      holder: "check" | "run";
    };

/**
 * Who would refuse `borrowSlot` right now, taking nothing: what the Land card
 * asks at every poll, where claiming the slot to find out would hold it for
 * the length of a read nobody is waiting on. The answer is a moment old by the
 * time anyone acts on it, so a press asks `borrowSlot` itself.
 */
export function slotHolder(slotPath: string): "check" | "run" | null {
  if (slotsUnderCheck.has(slotPath)) return "check";
  if (activeRuns().some((r) => r.worktree_path === slotPath)) return "run";
  return null;
}

/**
 * Take a slot for the length of one verify command that will switch it to a
 * different branch, or say who has it.
 *
 * Exclusive where `holdSlot` is shared. A verify command already running here
 * saw a particular branch checked out, and `verifyInSlot` compares the branch's
 * ref afterwards, not the tree the command ran in, so a switch under it would
 * pass a check run half on one branch and half on another. The converse is
 * `holdSlot` refusing a borrowed slot, and `planWorkspace` not handing it to a
 * continuation: each is another writer that would move the checkout from
 * under the command. Synchronous, for `holdSlot`'s reason.
 */
export function borrowSlot(slotPath: string): SlotBorrow {
  const holder = slotHolder(slotPath);
  if (holder) return { ok: false, holder };
  const release = holdSlot(slotPath);
  if (!release) return { ok: false, holder: "run" };
  slotsBorrowed.add(slotPath);
  return {
    ok: true,
    release: () => {
      slotsBorrowed.delete(slotPath);
      release();
    },
  };
}

/**
 * The clock for a git call that reads or writes a whole working tree while a run
 * is being given its checkout.
 *
 * Not `git()`'s 20 seconds, which is a `SIGKILL` in the middle of a call that is
 * making progress: a full checkout is minutes on a large repository, and a
 * `status` or a `checkout` of a tree whose files are slow to read (an iCloud
 * Drive folder with most of its files evicted, each read waiting on a download)
 * is slower than that without being stuck. A run killed there failed at setup
 * with nothing after the colon, and every later run reusing the slot met the
 * lock the kill left behind. Thirty minutes is the figure the `worktree add`
 * calls already used, kept as the one number for this whole path; what is left
 * to it is a call that is really hung, which it ends rather than waits on for
 * ever.
 *
 * Only for the calls that walk the tree. A `worktree unlock` or a `rev-parse`
 * stays on the default, because for those twenty seconds already means hung and
 * a longer clock would only make a hung one slower to report.
 */
const CHECKOUT_GIT_TIMEOUT_MS = 30 * 60_000;

/**
 * One tree-walking git call of the start path, under `CHECKOUT_GIT_TIMEOUT_MS`,
 * with the sentence for why it failed — never an empty one, and naming the
 * clock when the clock is what ended it. See `gitFailureReason`.
 */
async function checkoutGit(cwd: string, args: string[]) {
  const res = await git(cwd, args, { timeoutMs: CHECKOUT_GIT_TIMEOUT_MS });
  return { ...res, why: res.ok ? "" : gitFailureReason(res, cwd, args) };
}

/**
 * Create or reuse this run's checkout and return the directory to work in.
 *
 * Reuse is what keeps isolation practical. A slot is reusable only when
 * `git status --porcelain` is clean, and that command ignores gitignored paths
 * — so `node_modules` and friends survive from the previous run while any
 * leftover source change blocks reuse instead of being silently destroyed.
 *
 * A run continuing another's branch never *creates* one: the branch is already
 * in the repository with the predecessor's commits on it, and every `-b` here
 * would either fail outright or, worse, move the name off those commits. So it
 * takes the third path at each of the three forks below — `checkout` rather
 * than `checkout -b`, `worktree add <path> <branch>` rather than `worktree add
 * -b`, and past the orphaned-branch guard rather than into it.
 *
 * `repoRoot` is `run.repo_root` as the caller proved it again for this segment,
 * never the row's own value: every git call below runs in it and seeding copies
 * from it, and a link planted at it since creation would have them do both in
 * whichever repository it points at.
 */
async function ensureWorktree(run: RunRow, repoRoot: string): Promise<string> {
  const slotPath = run.worktree_path!;
  const branch = run.worktree_branch!;
  const base = run.worktree_base ?? "HEAD";
  const continuing = run.continues_run !== null;

  // Validated before git writes into it — see `prepareWorktreeStore`.
  prepareWorktreeStore(repoRoot);

  // Drop registrations for checkouts that were deleted from disk, so a stale
  // entry does not make `worktree add` refuse a path that is actually free.
  //
  // Bracketed with the read that decides against it, because `prune` is the one
  // operation here that is repository-wide rather than scoped to a named entry:
  // `land.ts`'s three doors mutate the same registry, and reading the list
  // outside the section that prunes it would decide from a list that another
  // caller has since changed. The `worktree add` below is deliberately **not**
  // in here — it is minutes on a large repository, and serialising it would
  // make concurrent run starts in one repository sequential for no registry
  // reason. See `repoLock.ts` for what this claims and what it does not.
  const registered = await withRepoAdmin(repoRoot, async () => {
    await git(repoRoot, ["worktree", "prune"]);
    return registeredCheckouts(
      (await git(repoRoot, ["worktree", "list", "--porcelain"])).stdout,
    );
  });

  // The slot's own leaf, as `prepareWorktreeStore` checks the store's, and
  // asked here because admission's `lstat` (`allocateSlotPath`) can be long
  // before this: a queued run, or a resuming one whose checkout was replaced.
  // Every branch below runs git in `slotPath` or hands it to `worktree add`,
  // which follows a link to a directory and writes the checkout wherever it
  // points; a registered slot replaced by a link to the operator's checkout
  // would get `checkout -b` there (read, not driven). Taken as late as the
  // registry read allows, and still a check rather than a guarantee: whatever
  // can write the store can plant one between this and git, which the first
  // cycle's `resolveWorkspaceFolder` then refuses before an agent is spawned.
  const slotEntry = fs.lstatSync(slotPath, { throwIfNoEntry: false });
  if (slotEntry?.isSymbolicLink()) {
    throw new Error(
      `Refusing to use ${slotPath}: it is a symbolic link, and a checkout is never made or ` +
        "reused through one. Remove the link, then start this run again.",
    );
  }

  // `addWorktree` asks this before `reset --hard` in the new tree and before
  // `worktree unlock`, and `finishCutOffCheckout` before its own pair of them,
  // with nothing awaited between the ask and either: the
  // `lstat` above came before `worktree add`, and through a link planted at
  // the slot as the add exited, the reset checked the branch out into the
  // link's target, over whatever that checkout had uncommitted
  // (`slotLinkBeforeSpawn.test.ts`). What it refused with is thrown as it
  // stands, since `checkoutFailure` would run `rev-parse` through the link.
  // `diff.ts` is imported here for the run loop's reason, and before the add,
  // so that both this and the proofs before the seed can be synchronous.
  const { repoPathFor } = await import("./diff");
  const refused: { sentence: string | null } = { sentence: null };
  const whatMoved = () =>
    !isSlotDirectory(slotPath)
      ? `the checkout at ${slotPath} is no longer a directory in its checkout store (a symbolic link stands there, or it was moved)`
      : repoPathFor(repoRoot) !== repoRoot
        ? `the repository at ${repoRoot} is no longer the folder this run recorded inside its workspace mount`
        : null;
  const movedRefusal = () => {
    const moved = whatMoved();
    refused.sentence = moved === null ? null : unfinishedCheckoutRefusal(moved, repoRoot, slotPath, branch);
    return refused.sentence;
  };

  if (registered.has(slotPath)) {
    // Registered with nothing on disk is git's lock outliving the directory,
    // since the `prune` above drops every unlocked registration whose directory
    // is gone; a refused `addWorktree` with its link since removed leaves it.
    // No git is run in a directory that is not there — the `status` below did,
    // and refused over "uncommitted work" nobody could have left — and the lock
    // is not cleared here: it is git's record that something may yet be made or
    // moved back there, and `prune` without it forgets where.
    if (slotEntry === undefined) {
      const lockReason = registered.get(slotPath) ?? null;
      throw new Error(
        `Checkout ${path.basename(slotPath)} is not on disk, but git still holds it as a checkout` +
          (lockReason === null ? "" : lockReason === "" ? ", locked" : `, locked "${lockReason}"`) +
          ", so it is neither reused nor made again. If nothing should be at " +
          `${slotPath}, run ` +
          (lockReason === null ? "" : `\`git worktree unlock ${slotPath}\` and then `) +
          `\`git worktree prune\` in ${repoRoot}, and pick this run up again.`,
      );
    }
    const head = await git(slotPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    // The checkout already holds this branch. Adopt it exactly as it stands:
    // `checkout -b` would fail on an existing branch, the dirty check below
    // would reject work in progress that was legitimately left there, and
    // re-seeding would overwrite files that have since been edited.
    //
    // Two ways to arrive here now. Either this is the run's own checkout coming
    // back from a pause, or it is the predecessor's, handed over. `iterations`
    // and `pause_count` are what tell them apart — a continuing run that has
    // worked is resuming its own tree, whatever it started from.
    if (head.ok && head.stdout === branch) {
      const handover =
        continuing && run.iterations === 0 && (run.pause_count ?? 0) === 0;
      // A `worktree add` cut off before it wrote the files leaves exactly this
      // too, so that is ruled out first.
      const finishedHere = await finishCutOffCheckout(
        run,
        repoRoot,
        slotPath,
        branch,
        registered.get(slotPath) ?? null,
        handover,
        movedRefusal,
      );
      if (!finishedHere && handover) {
        // Whatever the predecessor left uncommitted is in this tree, on this
        // chain's branch. `commitRefusal` already settled whose work that is:
        // it belongs to the run whose branch the slot has checked out, and here
        // that is this chain. So it is kept rather than refused — the
        // alternative strands a chain on a directory the operator has a button
        // for and no reason to look at — and the count is said out loud,
        // because inheriting someone else's half-finished edits silently is the
        // part that would be surprising. The agent is told too, by
        // `continuedWorkNotice`.
        const leftover = await checkoutGit(slotPath, ["status", "--porcelain"]);
        const paths = leftover.ok
          ? leftover.stdout.split("\n").filter(Boolean).length
          : null;
        const from = `run ${shortId(run.continues_run!)}`;
        log(
          run.id,
          paths === null
            ? `Taking over ${from}'s checkout on branch ${branch}. Its status could not be read (${leftover.why}), so it may still hold uncommitted work.`
            : paths === 0
              ? `Taking over ${from}'s checkout on branch ${branch}, with nothing left uncommitted in it.`
              : `Taking over ${from}'s checkout on branch ${branch}, which still holds ${paths} uncommitted path(s) from that run. They are left exactly as they are, as work in progress this run inherits.`,
          { worktree: slotPath, branch, continuesRun: run.continues_run },
        );
        return slotPath;
      }
      if (!finishedHere) {
        log(run.id, `Resuming in the existing checkout on branch ${branch}.`, {
          worktree: slotPath,
          branch,
        });
        return slotPath;
      }
      // Finished just now, so it is a new checkout and is seeded and announced
      // as one below.
    } else {
      const status = await checkoutGit(slotPath, ["status", "--porcelain"]);
      // Unreadable still refuses — reusing a tree nobody could read is the
      // unrecoverable mistake — but it is not "uncommitted work", and saying so
      // sent an operator to clean a checkout that was never dirty.
      if (!status.ok) {
        throw new Error(
          `Could not tell whether checkout ${path.basename(slotPath)} has uncommitted work, so it is not reused: ${status.why}`,
        );
      }
      if (status.stdout !== "") {
        throw new Error(
          `Checkout ${path.basename(slotPath)} still has uncommitted work. Commit or remove it first.`,
        );
      }
      // The slot and the root asked again immediately before the checkout, with
      // nothing awaited between the ask and it, as `addWorktree` asks before its
      // reset: the `lstat` above came before the awaited `rev-parse` and
      // `status`, and a continuing run's `requireBranch`, and through a link
      // planted at the slot as the `status` exited, the checkout would move
      // whatever checkout the link names onto this run's branch, carrying its
      // uncommitted changes (`slotLinkBeforeSpawn.test.ts`).
      const movedBeforeCheckout = () => {
        const moved = whatMoved();
        return moved === null ? null : reusedCheckoutRefusal(moved, slotPath, branch, continuing);
      };
      if (continuing) {
        await requireBranch(repoRoot, run, branch);
        const moved = movedBeforeCheckout();
        if (moved !== null) throw new Error(moved);
        const co = await checkoutGit(slotPath, ["checkout", branch]);
        if (!co.ok) {
          throw new Error(`Could not check out branch ${branch}: ${co.why}`);
        }
      } else {
        const moved = movedBeforeCheckout();
        if (moved !== null) throw new Error(moved);
        const co = await checkoutGit(slotPath, ["checkout", "-b", branch, base]);
        if (!co.ok) throw new Error(`Could not start branch ${branch}: ${co.why}`);
      }
    }
  } else if (continuing) {
    // Straight past the orphaned-branch guard below, and it loses nothing by
    // it: that guard exists because `worktree add -b` would create a *second*
    // branch at the base and leave the run's commits on a ref nothing points
    // at. Attaching to the branch that already exists cannot orphan anything —
    // the predecessor's commits and this run's own are the same ref, and that
    // ref is what is being checked out. The half of the guard that is a real
    // fact is kept: a branch that has been deleted is refused by name.
    await requireBranch(repoRoot, run, branch);
    const add = await addWorktree(repoRoot, slotPath, branch, { timeoutMs: CHECKOUT_GIT_TIMEOUT_MS, movedRefusal });
    if (!add.ok) {
      throw refused.sentence !== null
        ? new Error(refused.sentence)
        : checkoutFailure(repoRoot, slotPath, gitFailureReason(add, add.cwd, add.args));
    }
  } else if (run.iterations > 0 || (run.pause_count ?? 0) > 0) {
    // A resuming run whose checkout has been removed from under it. Creating a
    // fresh one would silently orphan every commit it already made, so name the
    // branch and stop — the work is still in the repository.
    //
    // `pause_count` and not `iterations` alone: a cycle the live guard cut
    // short is refunded to the counter below, so a run parked during its first
    // cycle is back at zero while its branch very much exists.
    //
    // Unless it does not: `purgeBranch` deletes the branch and the checkout
    // together, and a reopen after that would otherwise be sent to `git log` on
    // a ref that is gone. Both sentences refuse; only one of them is true at a
    // time, and being sure which is the whole reason to look.
    const onDisk = await git(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    throw new Error(
      onDisk.ok
        ? `The isolated checkout for this run is gone, but its work is still on branch ${branch}. ` +
          `Inspect it with: git log ${branch}`
        : `Branch ${branch} and its checkout have both been deleted, so there is nothing for ` +
          "this run to carry on from. Start it again as a new run.",
    );
  } else {
    // `-b` makes the branch before anything can refuse the checkout, and a
    // refused or failed one leaves it behind (`addWorktree`); a second `-b`
    // then fails on the name, so a run stopped there could not be started
    // again until the operator deleted a branch nothing had told them about
    // (measured, git 2.39.5). One still at the commit this run started from
    // has nothing on it, and is checked out as a continuing run's is.
    const reuse = await reusableFreshBranch(repoRoot, run, branch);
    // A full checkout, and a big repository legitimately takes minutes.
    const add = await addWorktree(repoRoot, slotPath, reuse ? branch : base, {
      ...(reuse ? {} : { newBranch: branch }),
      timeoutMs: CHECKOUT_GIT_TIMEOUT_MS,
      movedRefusal,
    });
    if (!add.ok) {
      throw refused.sentence !== null
        ? new Error(refused.sentence)
        : checkoutFailure(repoRoot, slotPath, gitFailureReason(add, add.cwd, add.args));
    }
    if (reuse) {
      log(
        run.id,
        `Branch ${branch} already existed, still at the commit this run started from, so it was checked out rather than made again.`,
        { worktree: slotPath, branch },
      );
    }
  }

  // The slot and the repository root asked again after the checkout and before
  // the seed, with no `await` between these and the copy. The `lstat` above
  // came before `worktree add`, which is minutes on a large repository, and the
  // seed runs as root: through a link planted at the slot meanwhile, it copied
  // the operator's ignored files into the link's target and handed each one to
  // the agent uid, and through one at the root it copied another repository's
  // (`slotLinkAfterCycle.test.ts`).
  if (!isSlotDirectory(slotPath)) {
    throw new Error(
      `Refusing to seed the checkout at ${slotPath}: it is no longer a directory in its checkout store ` +
        "(a symbolic link stands there, or it was moved), so nothing was copied into it. " +
        "Remove what stands there, then start this run again.",
    );
  }
  if (repoPathFor(repoRoot) !== repoRoot) {
    throw new Error(`Repository root changed underneath the run: ${repoRoot}`);
  }

  const settings = getSettings();
  const seeding = copyGlobsFor(
    repoRoot,
    settings.isolationCopyGlobs,
    settings.isolationCopyGlobsByRepo,
    WORKSPACE_MOUNTS,
  );
  const { copied, throughLink, throughRepositoryLink, failed, unreadable } = seedWorktree(
    repoRoot,
    slotPath,
    seeding.globs,
  );
  const leftOut = [
    ...throughLink,
    ...throughRepositoryLink,
    ...failed.map(({ file }) => file),
    ...unreadable.map(({ file }) => file),
  ];
  // Only asked when nothing was copied: it is a git spawn, and the question it
  // answers — "did this repository have something to seed?" — has no reader
  // once something was seeded.
  const unseeded = copied.length === 0 ? withoutLeftOut(await unseededIgnoredFiles(repoRoot), leftOut) : [];
  log(
    run.id,
    (continuing
      ? `Working in an isolated checkout, carrying on run ${shortId(run.continues_run!)}'s branch ${branch}`
      : `Working in an isolated checkout on branch ${branch}`) +
      seedReport(copied, unseeded, seeding.globs, leftOut.length),
    {
      worktree: slotPath,
      branch,
      ...(seeding.key !== null ? { seedingKey: seeding.key } : {}),
      ...(continuing ? { continuesRun: run.continues_run } : {}),
    },
  );
  if (throughLink.length > 0) {
    log(
      run.id,
      `Not seeded, because a symbolic link stands at or above it in the checkout: ${throughLink.join(", ")}. ` +
        "A seed file is never copied through one.",
      { worktree: slotPath, notSeeded: throughLink },
    );
  }
  if (throughRepositoryLink.length > 0) {
    log(
      run.id,
      `Not seeded, because a symbolic link stands at or above it in the repository: ${throughRepositoryLink.join(", ")}. ` +
        "A seed file is never read through one.",
      { worktree: slotPath, repo: repoRoot, notSeeded: throughRepositoryLink },
    );
  }
  if (failed.length > 0) {
    log(
      run.id,
      `Not seeded, because copying it failed: ${failed.map(({ file, reason }) => `${file} (${reason})`).join(", ")}. ` +
        "The run carries on without it.",
      { worktree: slotPath, notSeeded: failed.map(({ file }) => file) },
    );
  }
  if (unreadable.length > 0) {
    log(
      run.id,
      `Not seeded, because the directory could not be read: ${unreadable.map(({ file, reason }) => `${file} (${reason})`).join(", ")}. ` +
        "No seed file under it was looked for, and the run carries on without them.",
      { worktree: slotPath, repo: repoRoot, notSeeded: unreadable.map(({ file }) => file) },
    );
  }

  return slotPath;
}

/**
 * Every checkout `git worktree list --porcelain` names, with the reason it is
 * locked: null when it is not, "" when it is locked without one.
 */
function registeredCheckouts(porcelain: string): Map<string, string | null> {
  const checkouts = new Map<string, string | null>();
  let current: string | null = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = line.slice("worktree ".length);
      checkouts.set(current, null);
    } else if (current !== null && (line === "locked" || line.startsWith("locked "))) {
      checkouts.set(current, line.slice("locked".length).trim());
    }
  }
  return checkouts;
}

/**
 * Rule out a registered checkout on this run's branch being one git never
 * finished writing, before `ensureWorktree` adopts it as it stands. True when it
 * was finished here; throws, naming the slot, when it cannot safely be.
 *
 * `git worktree add` points the new checkout's HEAD at the branch *before* its
 * `reset --hard` writes the files and the index, and cleans up only from a
 * signal handler. A SIGKILL in between — a container stopped past its grace, an
 * OOM kill, a host restart — therefore leaves a registered checkout on exactly
 * this branch with few or none of its files, where `git status` reports every
 * tracked file deleted and an agent's ordinary `git add -A && git commit`
 * commits the deletion of the repository onto a branch an unattended merge can
 * land. Git's own record of the cut is the lock it writes before it starts and
 * unlinks once it is done, whose reason is "initializing" — a translated
 * string, read here as every git this image ships writes it.
 *
 * Finishing it means running git's own last two steps, and that overwrites the
 * tree, so it is done only where nothing in the tree can be anybody's work: a
 * run with no cycle counted and no park, whose child never named a session —
 * the test the counters alone fail, because a transient retry refunds a cycle
 * that may have worked — and that is not taking over a predecessor's checkout. Anyone else may have worked in it since, and is refused with the
 * commands rather than having that work reset away.
 */
async function finishCutOffCheckout(
  run: RunRow,
  repoRoot: string,
  slotPath: string,
  branch: string,
  lockReason: string | null,
  handover: boolean,
  movedRefusal: () => string | null,
): Promise<boolean> {
  const name = path.basename(slotPath);
  const untouched =
    !handover && run.iterations === 0 && (run.pause_count ?? 0) === 0 && !run.session_id;

  if (lockReason === "initializing") {
    if (!untouched) {
      const since = handover
        ? `run ${shortId(run.continues_run!)}, whose branch this run carries on, may have worked in it since`
        : "this run may have worked in it since";
      throw new Error(
        `Checkout ${name} was never finished: git's lock on it still reads "initializing", so a ` +
          `\`git worktree add\` was cut off before it wrote the files, and ${since}. It is not ` +
          `adopted, because committing in it would commit the deletion of every file git never wrote. ` +
          `Branch ${branch} is intact. Save anything in ${slotPath} worth keeping, then run ` +
          `\`git -C ${slotPath} reset --hard\` and \`git worktree unlock ${slotPath}\`, and pick this run up again.`,
      );
    }
    // The slot and the root asked again before each of the two writes, with
    // nothing awaited between the ask and the call, as `addWorktree` asks them:
    // `ensureWorktree`'s `lstat` came before the `rev-parse` that brought this
    // here, and through a link planted at the slot as that exited, the reset
    // ran in the link's target, over whatever that checkout had uncommitted,
    // and the unlock named it (`slotLinkBeforeSpawn.test.ts`). A refusal leaves
    // the lock, so the next pick-up asks all of this again.
    const movedBeforeReset = movedRefusal();
    if (movedBeforeReset !== null) throw new Error(movedBeforeReset);
    // Writes the whole tree, so it is on the add's clock.
    const reset = await checkoutGit(slotPath, ["reset", "--hard", "--quiet"]);
    if (!reset.ok) {
      throw new Error(`Checkout ${name} was never finished, and finishing it failed: ${reset.why}`);
    }
    // After the reset and never before it, as git orders them: cut off in
    // between, the lock is still there and the next pick-up finishes it again.
    const movedBeforeUnlock = movedRefusal();
    if (movedBeforeUnlock !== null) throw new Error(movedBeforeUnlock);
    const unlock = await git(repoRoot, ["worktree", "unlock", slotPath]);
    if (!unlock.ok) {
      throw new Error(
        `Checkout ${name} was finished, but git would not unlock it: ${gitFailureReason(unlock, repoRoot, ["worktree", "unlock", slotPath])}`,
      );
    }
    log(
      run.id,
      `Checkout ${name} was left half-made by a \`git worktree add\` that was cut off before it wrote the files, so it was finished before any work cycle was given it.`,
      { worktree: slotPath, branch },
    );
    return true;
  }

  if (!untouched) return false;
  // Tracked paths only. An untracked one is what seeding copies in, and a run
  // refused before its first child — a signed-out local provider, its own
  // guard — comes back to exactly that.
  const changed = await checkoutGit(slotPath, ["status", "--porcelain", "--untracked-files=no"]);
  if (!changed.ok) {
    throw new Error(`Could not read the status of checkout ${name}: ${changed.why}`);
  }
  const paths = changed.stdout.split("\n").filter(Boolean).length;
  if (paths === 0) return false;
  throw new Error(
    `Checkout ${name} is on this run's branch ${branch} with ${paths} tracked path(s) changed, ` +
      "although this run has never had a work cycle, so none of it is this run's — most likely a " +
      "checkout git never finished writing. It is not adopted, because committing in it would " +
      `commit those changes as this run's work. Look at \`git -C ${slotPath} status\`; if nothing ` +
      `there is worth keeping, \`git -C ${slotPath} reset --hard\` finishes it, and pick this run up again.`,
  );
}

/**
 * Why `ensureWorktree` stopped a checkout `addWorktree` had registered, and
 * what the next start of the run does with it.
 *
 * A refusal there leaves the tree registered and locked "initializing", the
 * record `finishCutOffCheckout` reads as a `worktree add` cut off before it
 * wrote the files; so the sentence states that function's rule rather than
 * leaving the operator to wonder whether starting again would adopt it.
 */
function unfinishedCheckoutRefusal(moved: string, repoRoot: string, slotPath: string, branch: string): string {
  return (
    `Refusing to finish the checkout at ${slotPath}: ${moved}, so no more git was run there and nothing ` +
    `was copied into it. Git still holds ${path.basename(slotPath)} as a checkout of ${branch}, locked ` +
    `"initializing". The next start of this run reads that lock as a checkout git never finished: with the ` +
    "checkout and the repository back where this run recorded them, it finishes the checkout if this run has " +
    "never had a work cycle and carries on no other run's branch, and otherwise refuses it with the commands " +
    "to finish it by hand. If the checkout's directory is gone instead, " +
    `\`git worktree unlock ${slotPath}\` and then \`git worktree prune\` in ${repoRoot} clear git's record ` +
    `of it, and the next start checks ${branch} out there again; a branch this run made, only while it still ` +
    "points at the commit the run started from."
  );
}

/**
 * Why `ensureWorktree` stopped before checking a run's branch out in a slot an
 * earlier run left behind. Not `unfinishedCheckoutRefusal`'s sentence: that one
 * describes the "initializing" lock a refused `worktree add` leaves, and this
 * start has taken no lock and made no branch, so there is nothing to describe
 * but the slot and what to put right before starting again.
 */
function reusedCheckoutRefusal(moved: string, slotPath: string, branch: string, continuing: boolean): string {
  return (
    `Refusing to reuse the checkout at ${slotPath} for branch ${branch}: ${moved}, so no git was run there and ` +
    (continuing ? `${branch} was not checked out. ` : `${branch} was neither made nor checked out. `) +
    "Put the checkout and the repository back where this run recorded them, or remove what stands at " +
    `${slotPath}, and start this run again.`
  );
}

/**
 * Whether a fresh run's branch already exists and may be checked out as it
 * stands, rather than made with `worktree add -b`; throws, naming the branch
 * and `git branch -D`, when it exists and may not.
 *
 * At `worktree_base` it holds nothing the run was not created on, which is what
 * a `-b` add refused or failed after making it leaves. Anywhere else it has
 * commits this start cannot prove are its own — another start's, the
 * operator's — and a fresh start neither builds on them nor deletes them, so
 * the operator decides. A row with no `worktree_base` cannot be compared, and
 * is refused the same way.
 */
async function reusableFreshBranch(repoRoot: string, run: RunRow, branch: string): Promise<boolean> {
  const tip = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  // Not there, or unreadable: `-b` then makes it, or says why it could not.
  if (!tip.ok) return false;
  const base = run.worktree_base;
  if (base !== null && tip.stdout === base) return true;

  const ahead = base === null ? null : await git(repoRoot, ["rev-list", "--count", `${base}..${tip.stdout}`]);
  const count = ahead?.ok ? Number(ahead.stdout) : 0;
  const where =
    base === null
      ? "and this run recorded no commit it started from to compare it with"
      : count > 0
        ? `with ${count} commit(s) that ${base.slice(0, 12)}, the commit this run started from, does not have`
        : `but no longer points at ${base.slice(0, 12)}, the commit this run started from`;
  throw new Error(
    `Branch ${branch} already exists ${where}, so this run's fresh start neither checks it out nor makes it ` +
      `again over it. Look at \`git log ${base === null ? "" : `${base.slice(0, 12)}..`}${branch}\`; if nothing ` +
      `there is worth keeping, run \`git branch -D ${branch}\` in ${repoRoot} and pick this run up again.`,
  );
}

/**
 * Refuse a continuation whose branch has gone, naming what is missing.
 *
 * `purgeBranch` destroys a branch and its checkout together, and a chain link
 * released afterwards would otherwise be handed a `worktree add` that quietly
 * created a fresh branch at the chain's base — a run that looks like it is
 * continuing the work and is in fact starting it over.
 */
async function requireBranch(
  repoRoot: string,
  run: RunRow,
  branch: string,
): Promise<void> {
  const onDisk = await git(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  if (onDisk.ok) return;
  throw new Error(
    `Branch ${branch} is gone, so there is nothing of run ${shortId(run.continues_run!)}'s work left to carry on. ` +
      "Start this run again without the branch hand-over if it should begin from scratch.",
  );
}

/** One path segment of a pattern, as a regex; `*` and `?` never cross a `/`. */
function segmentMatcher(segment: string): RegExp {
  // `?` is a glob wildcard and has to be *translated*, not merely escaped:
  // left alone it reached the regex meaning "the previous token is optional",
  // so `.env?` matched `.env` and rejected `.envx` — the opposite of both.
  // Both wildcards are decided in the same pass that escapes everything else,
  // because a second sweep rewriting `\?` would also catch a literal
  // backslash standing in front of one.
  const source = segment.replace(/[.+^${}()|[\]\\?*]/g, (c) =>
    c === "*" ? "[^/]*" : c === "?" ? "[^/]" : `\\${c}`,
  );
  return new RegExp(`^${source}$`);
}

/**
 * A copy pattern split into segments, or `null` if it cannot be honoured.
 *
 * `..` and a leading `/` are refused rather than resolved: this walks the
 * operator's own checkout and copies into an agent's, and a pattern that climbs
 * out of the repository is either a typo or the one thing a seeding list must
 * not be able to express. Refusing costs the pattern; resolving it costs the
 * containment argument every other path in this file makes.
 */
function parseCopyGlob(raw: string): { negate: boolean; segments: string[] } | null {
  const negate = raw.startsWith("!");
  const pattern = negate ? raw.slice(1) : raw;
  if (!pattern || pattern.startsWith("/")) return null;

  const segments = pattern.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return { negate, segments };
}

/**
 * Match a repository-relative path against the settings glob list; later
 * patterns win.
 *
 * A pattern with no `/` still matches a top-level filename and nothing else —
 * segment counts must agree — so `.env` does not suddenly reach
 * `apps/web/.env`, which would silently widen every existing install's list.
 * Naming that file takes writing the path out.
 */
export function matchesCopyGlobs(relPath: string, globs: string[]): boolean {
  const parts = relPath.split("/");
  let hit = false;
  for (const raw of globs) {
    const parsed = parseCopyGlob(raw);
    if (!parsed || parsed.segments.length !== parts.length) continue;
    if (parsed.segments.every((s, i) => segmentMatcher(s).test(parts[i]))) {
      hit = !parsed.negate;
    }
  }
  return hit;
}

/**
 * A repository as this walk needs to see it: one directory's entries.
 *
 * An argument rather than a `readdirSync` inside `planSeedCopies`, for
 * `normalizeWorkflowInput`'s reason — the decision is which paths get copied,
 * every way of getting it wrong is a checkout that silently starts without its
 * configuration, and a decision that reads the disk cannot be pinned.
 */
export interface SeedDirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
}

/**
 * How many directories one seeding pass may open.
 *
 * The walk is driven by the patterns rather than by the tree — it descends only
 * where a pattern's own segments say to — so a list of literal paths costs one
 * `readdir` per directory named. A wildcard *directory* segment (`apps/=*=/.env`)
 * is what makes that unbounded in principle, and this is what bounds it in
 * practice: it runs before every isolated checkout, against a repository this
 * app did not write.
 */
const MAX_SEED_DIRS = 200;

/**
 * Which paths a glob list selects from a repository, relative to its root.
 *
 * Paths, not filenames. The walk used to be one `readdirSync` of the repository
 * root with `isFile()`, so `apps/web/.env` could not be named by any pattern at
 * all — the setting's name says globs and what it matched was a bare filename in
 * one directory. A monorepo's isolated checkout therefore started without its
 * configuration whatever the operator typed, and the only signal was the
 * *absence* of a clause in one log line.
 *
 * It descends only into directories some pattern's next segment matches, so the
 * default list still costs exactly one `readdir` and no repository is ever
 * walked whole. Symlinks are neither files nor directories to `readdir`'s own
 * lstat semantics, so they are skipped here as they were before — a link is a
 * way out of the tree, and this copies into a checkout an agent then owns.
 */
export function planSeedCopies(
  globs: string[],
  readDir: (relDir: string) => SeedDirEntry[],
): string[] {
  const parsed = globs.map(parseCopyGlob).filter((p) => p !== null);
  // A negated pattern excludes; it never justifies opening a directory.
  const descend = parsed.filter((p) => !p.negate);
  const copied: string[] = [];

  let opened = 0;
  const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { rel, depth } = queue.shift()!;
    if (opened >= MAX_SEED_DIRS) break;
    opened += 1;

    for (const entry of readDir(rel)) {
      // A repository at the mount root holds the checkout store at its own root,
      // and a pattern like `*/*/.env` would otherwise copy every other run's
      // `.env` out of its slot into this one.
      if (depth === 0 && entry.name === WORKTREE_STORE_DIR) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile) {
        if (matchesCopyGlobs(relPath, globs)) copied.push(relPath);
        continue;
      }
      if (!entry.isDirectory) continue;
      const worthOpening = descend.some(
        (p) => p.segments.length > depth + 1 && segmentMatcher(p.segments[depth]).test(entry.name),
      );
      if (worthOpening) queue.push({ rel: relPath, depth: depth + 1 });
    }
  }

  // Sorted so the log line reads the same twice, whatever order the filesystem
  // handed the entries back in.
  return copied.sort();
}

/**
 * The seeding list for one repository: its own if the operator wrote one, the
 * install-wide list otherwise.
 *
 * One global list is correct for one repository and cannot be correct for
 * fifteen — a Next.js app's `.env.local`, an Azure Functions app's
 * `local.settings.json` and a Rails app's `config/master.key` have to be
 * described at once, and every repository then gets every pattern. A key here
 * *replaces* the global list rather than adding to it, which is what lets one
 * repository be told to copy nothing at all.
 *
 * A key is a folder, written either absolute as the container sees it
 * (`/workspace/acme/web`) or relative to any mount (`acme/web`), because both
 * are what the operator is looking at when they write it. The longest match
 * wins, so a key on a parent directory is a default for everything under it and
 * a key on the repository itself still overrides that.
 *
 * Mounts are an argument for `matchesCopyGlobs`' reason, and the key matching
 * itself is `matchFolderKey` in `config.ts` rather than a copy here: the GitHub
 * credential is configured per repository the same way, and two answers to
 * "does this key name this folder" would be two rules to keep in step.
 */
export function copyGlobsFor(
  repoRoot: string,
  globs: string[],
  byRepo: Record<string, string[]>,
  mounts: WorkspaceMount[],
): { globs: string[]; key: string | null } {
  const key = matchFolderKey(repoRoot, Object.keys(byRepo), mounts);
  return key !== null ? { globs: byRepo[key], key } : { globs, key: null };
}

/**
 * Copy the gitignored files an agent needs to run anything at all.
 *
 * Only files, and only where a pattern names them. A checkout carries committed
 * work, so the environment file that every command depends on is exactly what is
 * missing; dependency trees and build output are left for the agent to
 * regenerate.
 *
 * Never through a symbolic link in the checkout, at the file or at any
 * directory above it, and those are returned apart as `throughLink`. This runs
 * as root and the checkout is the branch's: a branch that tracks `config` as a
 * link to `/somewhere` had `mkdirSync` and `copyFileSync` write `config/.env`
 * there, and `chownForChild` hand it to the agent uid (`slotLinkAfterCycle.test.ts`).
 *
 * Nor read through one in the repository, above the file, and those are
 * returned as `throughRepositoryLink`: a directory there swapped for a link
 * after the walk listed it had root read `<link target>/.env` and hand the copy
 * to the agent. `repoRoot` is its own realpath, which `repoPathFor` proved just
 * before, so it is what each directory's realpath is compared against.
 *
 * A file whose copy fails — a chown that took the copy back out, a source that
 * is no longer a regular file, a directory that is not one — does not fail the
 * run, and is returned as `failed` with what the failure said, for the same
 * reason the links are: its absence from the `(copied …)` clause was the only
 * trace, and the run then spends a billed cycle on a checkout the operator
 * believes is configured.
 *
 * A directory of the repository the walk could not read is returned as
 * `unreadable`, written with its `/` as a refused one is, for that reason
 * again: the walk saw it as empty, so every seed file under it was never
 * planned, and nothing else would name it.
 */
function seedWorktree(
  repoRoot: string,
  slotPath: string,
  globs: string[],
): {
  copied: string[];
  throughLink: string[];
  throughRepositoryLink: string[];
  failed: SeedFailure[];
  unreadable: SeedFailure[];
} {
  const copied: string[] = [];
  const throughLink: string[] = [];
  const throughRepositoryLink: string[] = [];
  const failed: SeedFailure[] = [];
  const unreadable: SeedFailure[] = [];
  const realSlot = fs.realpathSync(slotPath);

  const planned = planSeedCopies(globs, (relDir) => {
    try {
      // Named as a directory, because what was in it was never read.
      if (!isRepositoryDirectory(repoRoot, relDir)) {
        throughRepositoryLink.push(`${relDir || "."}/`);
        return [];
      }
      return fs
        .readdirSync(path.join(repoRoot, relDir), { withFileTypes: true })
        .map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory() }));
    } catch (err) {
      // ENOENT is a directory gone since the walk listed it, which has nothing
      // left to seed. Anything else — EACCES, EIO, ENOTDIR — is one that is
      // there and could not be read.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        unreadable.push({ file: `${relDir || "."}/`, reason: seedFailureReason(err) });
      }
      return [];
    }
  });

  for (const rel of planned) {
    const target = path.join(slotPath, rel);
    try {
      // Before the checkout side, so a file refused here leaves no directory
      // made for it in the slot.
      if (!isRepositoryDirectory(repoRoot, path.posix.dirname(rel))) {
        throughRepositoryLink.push(rel);
        continue;
      }
      // `lstat` and not `existsSync`, which follows a link: a dangling one at
      // the file read as nothing there, and the copy then wrote its target.
      const dir = seedDirectory(slotPath, realSlot, path.posix.dirname(rel));
      const leaf = dir === null ? undefined : fs.lstatSync(target, { throwIfNoEntry: false });
      if (dir === null || leaf?.isSymbolicLink()) {
        throughLink.push(rel);
        continue;
      }
      if (leaf !== undefined) continue;
      copySeedFile(path.join(repoRoot, rel), target);
      copied.push(rel);
    } catch (err) {
      // Not worth failing the run over, and not worth dropping unnamed either.
      failed.push({ file: rel, reason: seedFailureReason(err) });
    }
  }
  return { copied, throughLink, throughRepositoryLink, failed, unreadable };
}

/** A seed file the copy gave up on, and what the failure said. */
interface SeedFailure {
  file: string;
  reason: string;
}

/**
 * What a failed seed copy says, led by its errno code when the message does not
 * already: Node's own messages start with it ("EPERM: operation not permitted,
 * fchown"), and the ones this module throws — "is not a directory", "is not a
 * regular file" — carry none.
 */
function seedFailureReason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // Node attaches `code` to its system errors, and `Error` does not declare it.
  const code = (err as NodeJS.ErrnoException).code;
  return code !== undefined && !err.message.startsWith(code) ? `${code}: ${err.message}` : err.message;
}

/**
 * Whether a directory of the repository is where its path says, with no
 * symbolic link at it or above it.
 *
 * The realpath compared with the root's plus the relative directory, which
 * catches a link at any component at once; `readdir` follows one, and the
 * source's `O_NOFOLLOW` governs only the file's own name. A check and not a
 * guarantee, as on the checkout side: a link swapped in between this and the
 * `readdir` or the `open` after it is followed.
 */
function isRepositoryDirectory(repoRoot: string, relDir: string): boolean {
  return fs.realpathSync(path.join(repoRoot, relDir)) === path.join(repoRoot, relDir);
}

/**
 * The directory under the slot a seed file goes in, made one component at a
 * time, or null when a symbolic link stands at any component.
 *
 * Per component because `mkdirSync({ recursive: true })` follows a link at any
 * component above its last, and then the realpath compared with the slot's as
 * well, for a component swapped between its `lstat` and the next. Still a
 * check and not a guarantee: a link planted between the comparison and the
 * copy's `open` is followed at every component but the file's own.
 *
 * A component it makes is handed to the agent uid, as everything git checked
 * out here already is: made root's 0755, it let the agent rewrite the seed file
 * in it but not create, rename or delete one beside it, which is
 * `copySeedFile`'s unwritable `.env` one level up, and taken back out for that
 * reason when the chown fails. One that was already there is left alone.
 */
function seedDirectory(slotPath: string, realSlot: string, relDir: string): string | null {
  let dir = slotPath;
  for (const name of relDir === "." ? [] : relDir.split("/")) {
    dir = path.join(dir, name);
    if (fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
      fs.mkdirSync(dir);
      try {
        handDirectoryToChild(dir);
      } catch (err) {
        fs.rmdirSync(dir);
        throw err;
      }
    }
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) return null;
    if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  }
  return fs.realpathSync(dir) === path.join(realSlot, relDir) ? dir : null;
}

/**
 * Copy one seed file to a path nothing stands at, and hand it to the agent uid.
 *
 * The target is created exclusively, which fails on a link even a dangling one,
 * and re-owned through the descriptor that created it: `chownForChild` takes a
 * path and follows a link swapped in after the copy, and as root that hands the
 * agent whatever the link names. `childCredentials` is the same decision
 * `chownForChild` reads. The source is opened without following a link at its
 * own leaf, which `planSeedCopies` already skips by `readdir`'s type, and
 * without blocking, so a FIFO swapped in for it is refused rather than holding
 * the server's event loop on an `open` that waits for a writer.
 */
function copySeedFile(source: string, target: string): void {
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const from = fs.openSync(source, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(from);
    if (!stat.isFile()) throw new Error(`${source} is not a regular file`);
    // Without the set-id bits, which a copy re-owned to another uid must not carry.
    const mode = stat.mode & 0o777;
    const to = fs.openSync(target, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
    let complete = false;
    try {
      // The copy is the server's, the checkout is the child's. An `.env` the
      // agent cannot rewrite is worse than one it never had, because it reads
      // as a configured worktree right up until the first write — so a chown
      // that fails takes the file with it rather than leaving one behind that
      // `copied` claims is there and usable.
      const { uid, gid } = childCredentials();
      if (uid !== undefined && gid !== undefined) fs.fchownSync(to, uid, gid);
      fs.fchmodSync(to, mode);
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (let read = fs.readSync(from, buffer); read > 0; read = fs.readSync(from, buffer)) {
        for (let written = 0; written < read; ) written += fs.writeSync(to, buffer, written, read - written);
      }
      complete = true;
    } finally {
      fs.closeSync(to);
      if (!complete) fs.rmSync(target, { force: true });
    }
  } finally {
    fs.closeSync(from);
  }
}

/** How many unseeded gitignored paths the log line names before counting. */
const SEED_REPORT_NAMED = 3;

/**
 * Gitignored files the repository has and no pattern reached.
 *
 * Only ever asked when nothing was copied, and only to tell two things apart
 * that used to read identically: a repository that needs no seeding, and a
 * repository that needed it and got none. Both were the same log line with the
 * `(copied …)` clause missing, and the second one costs a billed cycle that
 * fails on a file the operator believes is there — or worse, an agent under
 * `acceptEdits` writing a placeholder config and committing it onto the branch.
 *
 * `--directory` is what keeps this cheap: a wholly-ignored tree comes back as
 * one entry ending in `/` rather than every file under it, so `node_modules` is
 * one line. Those are dropped — a directory is not something a pattern here
 * copies — and what is left is the ignored *files*, at whatever depth, which is
 * exactly the vocabulary a pattern can now name.
 */
async function unseededIgnoredFiles(repoRoot: string): Promise<string[]> {
  const listed = await git(repoRoot, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "--no-empty-directory",
  ]);
  if (!listed.ok) return [];
  return listed.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.endsWith("/"))
    .sort();
}

/**
 * `ignored` without the files the seed matched and then left out — refused for a
 * link, failed to copy, or under a directory it could not read — each of which
 * the log names in a line of its own.
 *
 * A directory the seed refused or could not read is an entry ending in `/` (`"./"` for the
 * repository root itself), and takes every file under it, because the walk
 * never listed them.
 */
export function withoutLeftOut(ignored: string[], leftOut: string[]): string[] {
  return ignored.filter(
    (file) =>
      !leftOut.some(
        (entry) => entry === file || (entry.endsWith("/") && file.startsWith(entry === "./" ? "" : entry)),
      ),
  );
}

/**
 * The clause the checkout's log line ends with.
 *
 * Four outcomes, and the distinction between the last three is the whole point —
 * it is the same one `regionsRead: false` makes in `land.ts` and `notShown`
 * makes on the branch inventory. "Nothing to seed" is a fact about the
 * repository; "nothing matched" is a fact about the list, and only one of them
 * is something the operator can fix. A third thing is true of a file the list
 * did match and the seed then left out, for a link, a failed copy or a
 * directory it could not read: neither of those, and the lines after this one
 * name it. `leftOut` is how many such
 * entries there are, and `unseeded` must not contain them, or the clause tells
 * the operator their list is wrong when it matched.
 */
export function seedReport(
  copied: string[],
  unseeded: string[],
  globs: string[],
  leftOut: number,
): string {
  if (copied.length > 0) return ` (copied ${copied.join(", ")})`;
  if (unseeded.length === 0 && leftOut === 0) return " (nothing to seed)";

  const parts: string[] = [];
  if (leftOut > 0) parts.push(`${leftOut} left out, named below`);
  if (unseeded.length > 0) {
    const named = unseeded.slice(0, SEED_REPORT_NAMED).join(", ");
    const rest = unseeded.length - SEED_REPORT_NAMED;
    parts.push(
      `${unseeded.length} gitignored file${unseeded.length === 1 ? "" : "s"} here — ` +
        `${named}${rest > 0 ? ` and ${rest} more` : ""} — matched none of ${globs.join(", ")}`,
    );
  }
  return ` (nothing seeded: ${parts.join("; ")})`;
}

/**
 * Why the handoff offers no merge of `branch` because its history carries a
 * file seeding copied in — `seededRefusal`'s land sentence — or null.
 *
 * The third door beside Land and Deliver: git refuses the copyable merge only
 * because the operator's own ignored copy is in the way, and moving it aside,
 * the obvious next step, merges their credential into the branch they have
 * out. Read against that branch, since it is what the command merges into, and
 * against the run's recorded target when the checkout is detached. With
 * neither there is no branch whose own files to leave out, and it refuses
 * rather than guess, as an unreadable history does.
 *
 * `land.ts` is imported here rather than at the top of the file because it
 * imports this module, and a static import back would make the pair a cycle.
 */
async function handoffSeededRefusal(
  run: RunRow,
  branch: string,
  folder: string,
  // `repoPathFor`'s proof of `folder`, asked again before each read below and
  // handed to `seededOnBranch` for each of its own: the caller proved it ahead
  // of its own status read, and every await since — that read, the import, each
  // git child — is a stretch in which a link planted at the operator's checkout
  // is followed by the next child.
  folderStands: () => boolean,
): Promise<string | null> {
  const { seedGlobsOf, seededOnBranch, seededRefusal } = await import("./land");
  const globs = seedGlobsOf(run);
  if (globs.length === 0) return null;
  const moved =
    "Your checkout is no longer where this run recorded it, so which files it carries copied in from " +
    "your checkout was not read, and no merge command is offered. Check it by hand.";
  if (!folderStands()) return moved;
  const target = (await headBranchOf(folder)).branch ?? run.worktree_base_branch;
  if (!target) {
    return (
      `Your checkout has no branch checked out and this run recorded none it started from, so ` +
      `there is no branch to read ${branch} against for a file copied in from your checkout, and ` +
      `no merge command is offered. Its Land card reads it again once you check one out.`
    );
  }
  if (!folderStands()) return moved;
  return seededRefusal(
    await seededOnBranch(folder, `refs/heads/${branch}`, target, run.worktree_base, globs, "land", folderStands),
    { branch, target, exit: "land" },
  );
}

/**
 * Why a step in a run's slot was skipped once `isSlotDirectory` turned it down:
 * one clause, so that every step the run loop takes there around a cycle tells
 * the operator the same thing about the same checkout.
 */
function slotGoneReason(slot: string): string {
  return (
    `the checkout at ${slot} is no longer a directory standing at that path inside a ` +
    "workspace mount (a symbolic link there or above it is not), so nothing was done there"
  );
}

/**
 * Label the commits a finished cycle made with the run that made them
 * (`runTrailers.ts`, which says why it is done here and not by a hook).
 *
 * Right after the child is gone and before anything reads the branch's tip:
 * the stamp changes the SHAs, and a review's or a verify command's proof is
 * one. Only an isolated run's branch is touched. A run working in the
 * operator's own checkout commits onto the operator's branch, which no run may
 * rewrite, and those commits go unlabelled.
 *
 * Never fails the run. A stamp that could not be made leaves the branch exactly
 * as it was, and says so in the run's log, because commits without trailers are
 * otherwise indistinguishable from a feature that was never on.
 */
async function stampCycleCommits(id: string, run: RunRow, workDir: string, model: string | null) {
  if (run.isolation !== "worktree" || !run.worktree_branch) return;
  try {
    const branch = run.worktree_branch;
    const target = run.worktree_base_branch;
    if (!target) {
      log(id, `Run trailers were not added to ${branch}: the branch it started from was not recorded.`);
      return;
    }
    // The cycle's own containment check was before the spawn, and the cycle is
    // exactly the stretch in which whatever can write the store can put a link
    // here. Through one, every call below — `update-ref` last — runs in the
    // checkout it points at, and the branch-name compare passes for any
    // checkout of the same name, another repository's included.
    if (!isSlotDirectory(workDir)) {
      log(id, `Run trailers were not added to ${branch}: ${slotGoneReason(workDir)}.`);
      return;
    }
    const head = await headBranchOf(workDir);
    if (head.branch !== branch) {
      log(id, `Run trailers were not added to ${branch}: its checkout is on ${head.branch ?? "no branch"}.`);
      return;
    }
    // Again, now that git has answered: that read is a child of its own, and a
    // link planted while it ran is answered for by the checkout it points at,
    // which is the compare just above passing for another repository's branch.
    if (!isSlotDirectory(workDir)) {
      log(id, `Run trailers were not added to ${branch}: ${slotGoneReason(workDir)}.`);
      return;
    }
    // Tips an earlier run on this branch landed: `squashBase` needs each to
    // stay an ancestor of the branch, so nothing at or below one is rewritten.
    const landed = db()
      .prepare("SELECT landed_tip AS tip FROM runs WHERE worktree_branch = ? AND landed_tip IS NOT NULL")
      .all(branch) as Array<{ tip: string }>;
    const outcome = await stampBranchCommits({
      cwd: workDir,
      branch,
      target,
      landedTips: landed.map((row) => row.tip),
      trailers: runTrailers(run, { withModel: true, model }),
      refuseWrite: () => (isSlotDirectory(workDir) ? null : slotGoneReason(workDir)),
    });
    if (!outcome.ok) log(id, `Run trailers were not added to ${branch}: ${outcome.reason}.`);
  } catch (err) {
    log(id, `Run trailers were not added: ${err instanceof Error ? err.message : String(err)}.`);
  }
}

/**
 * Tell the operator where the work landed and how to look at it.
 *
 * Never a `git merge` command while their own checkout is dirty — a merge
 * suggested into a tree with uncommitted changes is the one instruction here
 * that can lose work if followed literally — nor for a branch carrying a file
 * seeding copied in (`handoffSeededRefusal`).
 *
 * Exported for its test. Nothing outside this file calls it.
 */
export async function emitHandoff(id: string, run: RunRow, workDir: string): Promise<void> {
  // The slot was last proved before the last cycle's spawn. Through a link
  // planted since, the commit list and the leftover status below would be the
  // far checkout's, published on a card that names this run's branch.
  if (run.isolation === "worktree" && !isSlotDirectory(workDir)) {
    log(id, `No handoff card was written: ${slotGoneReason(workDir)}.`);
    return;
  }
  const branch = run.worktree_branch ?? "";
  const base = run.worktree_base ?? "";
  const commits = (await git(workDir, ["log", "--oneline", `${base}..HEAD`])).stdout;
  // Again, with nothing awaited between it and the status: the first check had
  // only the log under it, and a link planted while that child ran would have
  // the status below describe the far checkout beside a commit list that was
  // this run's.
  if (run.isolation === "worktree" && !isSlotDirectory(workDir)) {
    log(id, `No handoff card was written: ${slotGoneReason(workDir)}.`);
    return;
  }
  // `trim: false` because the porcelain status carries meaning in its first two
  // columns and trimming the stream eats the leading space off an unstaged
  // record. Only this list's *length* reaches the page today, so nothing is
  // visibly wrong — the flag is here because the payload holds the lines, and
  // whoever renders them next should not have to rediscover this.
  const leftover = (await git(workDir, ["status", "--porcelain"], { trim: false })).stdout;

  // The operator's checkout proved again, as the diff and Land prove it, before
  // git runs there: it was proved at creation, and a link planted at it since
  // would have this card read, and offer a merge into, another repository. A
  // folder that fails reads as one whose status could not be read.
  const { repoPathFor } = await import("./diff");
  const folder = repoPathFor(run.folder);
  // "Could not tell" counts as dirty. A status that timed out or failed on a
  // stray index.lock would otherwise read as an empty stdout — i.e. clean — and
  // publish the merge command precisely when it is least safe to run.
  const mainStatus = folder === null ? null : await git(folder, ["status", "--porcelain"]);
  const mainDirty = mainStatus === null || !mainStatus.ok || mainStatus.stdout !== "";
  // The seeded file ahead of the dirty checkout, because this card is written
  // once and never read again: told only to commit their changes, the operator
  // would then merge the file in.
  const mergeBlocked =
    (folder === null
      ? null
      : await handoffSeededRefusal(run, branch, folder, () => repoPathFor(folder) === folder)) ??
    (mainDirty
      ? mainStatus?.ok
        ? "Your checkout has uncommitted changes — commit or stash them before merging."
        : "Could not read your checkout's status, so no merge command is offered. Check it by hand."
      : null);

  emit({
    runId: id,
    ts: Date.now(),
    kind: "handoff",
    payload: {
      branch,
      base,
      worktree: workDir,
      commits: commits ? commits.split("\n") : [],
      uncommitted: leftover.split("\n").filter(Boolean),
      review: [`git log ${base}..${branch}`, `git diff ${base}...${branch}`],
      // Withheld rather than shown-and-caveated: a copyable command is going to
      // be copied. `--no-overwrite-ignore` for `landRun`'s reason: the status
      // read above never lists an ignored file, and a plain `git merge`
      // replaces one wherever the branch tracks its path.
      merge: mergeBlocked ? null : `git merge --no-overwrite-ignore ${branch}`,
      mergeBlocked,
    },
  });
}

/* ------------------------------------------------------------------ */
/* Run creation                                                        */
/* ------------------------------------------------------------------ */

export interface CreateRunInput {
  folder: string;
  /** Which workspace mount `folder` is relative to. */
  mountId?: string | null;
  prompt: string;
  model?: string | null;
  /**
   * Which agent CLI this run's cycles are spawned as.
   *
   * Absent means "no door named one", and it is what a dreaming run passes,
   * and a workflow node or chat proposal that names none: writing `'claude'`
   * for them would be this app answering a question nobody asked it. Three
   * doors may write a value, and each has a person behind it who chose one: the
   * form's own, an approved chat proposal, whose card states the provider, and
   * a workflow node, whose block was saved with it. A review fix round copies
   * the value of the run it carries on, `null` included.
   */
  provider?: RunProviderDTO | null;
  permissionMode?: PermissionMode;
  /** Give this run its own checkout. Defaults on for a git repository. */
  isolate?: boolean;
  /**
   * The saved agent this run is started **as**.
   *
   * The whole definition, resolved from the registry by the caller — the door is
   * where an id becomes a definition or a refusal, exactly as it is where a
   * permission mode becomes one of four literals. Frozen onto the row from here,
   * so deleting the saved agent afterwards cannot reach this run's next cycle.
   */
  agent?: AgentDefinition | null;
  budget: unknown;
  /**
   * Runs that must settle before this one starts, each with the condition it
   * must settle under. Absent or empty means it starts as soon as its folder is
   * free, which is every run that existed before this option did.
   */
  dependsOn?: RunDependencyInput[];
  /**
   * Which gate this run came through.
   *
   * Required rather than defaulted, and stated at the call site rather than
   * carried on a plan object, because the point of the column is that it is
   * *recorded* rather than deduced — a default would be a deduction with a
   * compiler behind it, and the two paths that share a plan function (a press
   * of Run and a schedule firing) differ in exactly this field.
   */
  origin: RunOrigin;
  /** The authorising record, where one exists: a proposal, instance, schedule. */
  originRef?: string | null;
  /**
   * The taskboard items this run was started for, in the order a caller named
   * them. Empty or absent for a run that came off no task.
   *
   * Through the door rather than written onto the row afterwards, and that is a
   * correctness constraint rather than tidiness: `createRun` finishes by
   * promoting, `startRun` reaches `claimTasksForRun` with no `await` in between,
   * so a caller that wrote the links after this call returned had the claim read
   * none and silently file nothing. Recorded as given — an id naming a task the
   * operator has since deleted is refused by the callers that can ask, never
   * here.
   */
  taskIds?: readonly string[];
  /**
   * `"none"` starts the run without the knowledge this install hands runs —
   * Claude Code's auto-memory, the vault's project note and the vault pointer —
   * so one task can be run with and without it and compared.
   */
  knowledge?: "default" | "none";
}

/**
 * Runs holding, or waiting to hold, a place on disk.
 *
 * `paused` belongs here, and so does `waiting-for-stack`, which holds exactly
 * what it holds, but what a parked run holds is narrower than what a live one
 * holds. Its **worktree slot** is reserved outright — it resumes onto
 * the same branch carrying its own commits, and `allocateSlotPath` must never
 * hand that checkout to anyone else. Its **folder** is not: a parked run has no
 * process, so it steps aside for a run that is ready to work now and takes the
 * folder back when that one finishes. See `selectPromotable`.
 *
 * `waiting` is absent, and that absence is the whole point of the status: a run
 * told to start after other runs has no folder, no checkout slot and no place
 * in the queue until they settle. Selecting it here would reserve its folder
 * against every unrelated run submitted afterwards, so one four-run chain would
 * stall a repository for the length of the chain.
 */
export function activeRuns(): ActiveRunRow[] {
  return db()
    .prepare(
      "SELECT *, rowid AS seq FROM runs WHERE status IN ('queued','running','paused','waiting-for-stack') ORDER BY created_at, rowid",
    )
    .all() as ActiveRunRow[];
}

/**
 * A row as `activeRuns` reads it: with `runs.rowid`, the order the rows were
 * written in, because `queueCompare` breaks a shared `created_at` on it.
 *
 * Carried rather than left to the order the rows arrive in, because without it
 * that order was the plan's: `idx_runs_status` is sought one status at a time,
 * so a shared millisecond came back grouped by status and then by rowid
 * (measured with `EXPLAIN QUERY PLAN`, 2026-11-08), and the walk's tie order was
 * whatever a stable sort kept of that.
 */
export interface ActiveRunRow extends RunRow {
  /** `rowid`, which `SELECT *` does not return. No other read of `runs` has it. */
  seq: number;
}

/**
 * The run currently occupying a folder, if any.
 *
 * Deliberately *not* built on `isRunning()`: `procs` is emptied at the end of
 * every work cycle and only refilled when the next one spawns, so a run sitting
 * in its pre-cycle budget scan looks idle there while very much holding its
 * folder.
 *
 * `paused` is absent from the default set on purpose — a parked run yields its
 * folder, so naming it as the thing a new run is waiting for would describe a
 * wait that does not happen. `sweepPaused` narrows this further to `running`,
 * which is the only status that can actually be in the folder right now.
 */
function occupantOf(
  dir: string,
  exclude?: string,
  statuses: readonly RunStatus[] = ["running", "queued"],
): RunRow | null {
  const key = conflictKey(dir);
  for (const run of activeRuns()) {
    if (run.id === exclude) continue;
    if (!statuses.includes(run.status)) continue;
    if (overlaps(key, conflictKey(workDirOf(run)))) return run;
  }
  return null;
}

/**
 * Checkout slots one repository may have at once.
 *
 * A ceiling on *checkouts*, which is not the same quantity as
 * `settings.maxConcurrentRuns` and is deliberately far above it: a slot is
 * reused, so what consumes this is the number of runs working on the repository
 * right now **plus** every slot `slotIsDirty` has retired until somebody commits
 * or deletes what is in it. Only the first term is what the concurrency cap
 * bounds, and the second has no ceiling of its own and does not decay — so the
 * headroom between them is the whole of the margin, and running out of it is a
 * refusal (`slotExhaustionRefusal`) rather than something to absorb.
 */
export const MAX_WORKTREE_SLOTS = 64;

/**
 * What the allocator saw when it could not find a free checkout.
 *
 * Carried into the refusal because the three causes want different actions from
 * the operator and the old sentence asserted one of them ("every checkout still
 * holds uncommitted work") whatever it had actually found — so a repository
 * whose slots were simply all in use was reported as one needing cleaning up.
 *
 * The fourth number is the probe budget's, and it is separate from the three for
 * the same reason they are separate from each other: what one admission may ask
 * git about is bounded, so a slot it never looked at is not evidence of
 * anything, least of all of uncommitted work.
 */
export interface SlotCensus {
  /** Slot numbers walked: `MAX_WORKTREE_SLOTS`, or 0 when the mount is gone. */
  ceiling: number;
  /** Held by a run that is queued, running or paused. */
  heldByRuns: number;
  /** Holding uncommitted work, or unreadable — `slotIsDirty`'s answer. */
  dirty: number;
  /** A checkout of a different repository sharing the store. */
  foreign: number;
  /**
   * A symbolic link standing at the slot's path, dangling or not.
   *
   * Optional for `unexamined`'s reason: absent, or zero, means none was seen,
   * and every census literal written before links were counted still says so.
   */
  linked?: number;
  /**
   * Existing checkouts this admission never put to git.
   *
   * `MAX_SLOT_PROBES_PER_ADMISSION` bounds what one admission may ask about, so
   * the three counts above are what was *seen* rather than what is there. Kept
   * apart from them precisely so the refusal cannot claim to have examined all
   * 64 — absent, or zero, means the walk settled every slot it counted.
   */
  unexamined?: number;
  /** Where the checkouts live, or null when the mount is gone. */
  store: string | null;
}

/**
 * The allocator's answer: a slot, or why there was not one.
 *
 * A union rather than `string | null` beside an always-populated census,
 * because the walk stops at the first free slot and the counts it has by then
 * describe nothing.
 */
type SlotAllocation = { slot: string } | { slot: null; census: SlotCensus };

/**
 * Lowest checkout slot for this repo that no live run already holds.
 *
 * The walk is ordered cheapest-question-first, because every git call here is a
 * subprocess on the admission path — see `MAX_SLOT_PROBES_PER_ADMISSION` for
 * what that costs and why it is bounded.
 *
 *  1. A slot an active run holds is skipped from SQLite, as it always was.
 *  2. A slot an earlier admission found unusable is skipped from the memo.
 *  3. A slot that is not on disk yet cannot be dirty and cannot belong to
 *     another repository, so a `stat` settles it outright.
 *  4. Only what is left is put to git, and only until the probe budget runs out.
 *
 * Past the budget the walk carries on looking for a slot of kind 3 — a number
 * nothing has ever used, which is free by construction — and gives up rather
 * than returning one it has not seen clean for itself. Giving up is the same
 * answer a genuinely full store produces, and that answer is a **refusal**
 * (`slotExhaustionRefusal`) rather than a run moved into the operator's own
 * checkout. It takes a store where all `MAX_WORKTREE_SLOTS` slots exist *and*
 * more than four of the low ones are unusable to reach, and it clears itself,
 * since each admission's budget is spent learning about four slots the next one
 * then skips for nothing — so the census counts those four separately from the
 * ones it never looked at, because the sentence has to say which it is.
 */
function allocateSlotPath(repoRoot: string): SlotAllocation {
  const store = worktreeStore(repoRoot);
  if (!store) {
    return {
      slot: null,
      census: { ceiling: 0, heldByRuns: 0, dirty: 0, foreign: 0, store: null },
    };
  }

  // Named from the repository's path within its mount, not its basename. The
  // folder listing is built for `org/repo` layouts, so two repos called `api`
  // in one workspace is ordinary — and since the store is shared per mount and
  // allocation is deterministic, a basename collision would hand them the same
  // directory and break isolation for the second one permanently. That is also
  // why the name carries a digest rather than a slug: see `worktreeSlug`.
  const slug = repoSlug(repoRoot);
  // A slot a land's verify command is running in counts as held: its run is
  // terminal, so `activeRuns()` alone would hand it out mid-check. See `holdSlot`.
  const taken = new Set([
    ...activeRuns()
      .map((r) => r.worktree_path)
      .filter((p): p is string => !!p),
    ...slotsUnderCheck.keys(),
  ]);

  const census: SlotCensus = {
    ceiling: MAX_WORKTREE_SLOTS,
    heldByRuns: 0,
    dirty: 0,
    foreign: 0,
    linked: 0,
    unexamined: 0,
    store,
  };

  const now = Date.now();
  let probes = 0;
  // Asked for at most once per admission, and only when a candidate has already
  // come back clean. `undefined` is "not asked yet"; `null` is git's own answer.
  let ownGitDir: string | null | undefined;

  for (let slot = 1; slot <= MAX_WORKTREE_SLOTS; slot++) {
    const candidate = path.join(store, `${slug}-${slot}`);
    if (taken.has(candidate)) {
      census.heldByRuns++;
      continue;
    }
    // Skip a slot left dirty by an earlier run: reusing it would either destroy
    // that work or fail at setup. Taking the next number keeps the new run
    // moving and leaves the old one recoverable. Dirty slots accumulate for
    // ever, which is why the answer is remembered rather than re-derived — and
    // a remembered verdict still counts towards the census, since what the
    // refusal describes is the store rather than this admission's git calls.
    const remembered = recentSlotVerdict(candidate, now);
    if (remembered) {
      if (remembered === "dirty") census.dirty++;
      else census.foreign++;
      continue;
    }
    // The leaf itself, not what it resolves to. `existsSync` follows a link, so
    // a dangling one read as a free slot — every run on the repository then
    // failing at setup on git's "already exists" — and a link to a directory
    // read as a checkout to ask git about, where one to an empty directory in
    // this repository's own tree reads clean and ours, and `worktree add` then
    // wrote a full checkout into the operator's checkout through it (measured,
    // board task d90a042d). This app never makes a link here, and whatever can
    // write the store can plant one, so it is skipped and counted, never
    // probed. Not memoised: an `lstat` costs no subprocess, and a link removed
    // by hand is then a free slot at once.
    //
    // `throwIfNoEntry` silences ENOENT and nothing else: a store that is a
    // regular file answers ENOTDIR and an unreadable one EACCES. `existsSync`
    // read both as "not there", and that is kept, because the store is not this
    // walk's to judge — `prepareWorktreeStore` refuses it at start in its own
    // sentence, and calling it from here would make admission create the store
    // (a `mkdir` and a `chown`) inside `createRun`'s no-`await` window for a
    // run that may only be queued.
    let leaf: fs.Stats | undefined;
    try {
      leaf = fs.lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      leaf = undefined;
    }
    if (!leaf) return { slot: candidate };
    if (leaf.isSymbolicLink()) {
      census.linked = (census.linked ?? 0) + 1;
      continue;
    }
    if (probes >= MAX_SLOT_PROBES_PER_ADMISSION) {
      // Counted rather than folded into `dirty`: nothing here has looked at it,
      // and a refusal that named it as uncommitted work would send the operator
      // to clean up a checkout that may be perfectly reusable.
      census.unexamined = (census.unexamined ?? 0) + 1;
      continue;
    }
    probes += 1;

    if (slotIsDirty(candidate)) {
      slotVerdicts.set(candidate, { verdict: "dirty", at: now });
      census.dirty++;
      continue;
    }
    // And skip a checkout of a *different* repository, which neither test above
    // can see — it is clean, and nothing holds it — but which `worktree add`
    // refuses outright. Returning it would mean a run that fails at setup with
    // a git error about a path, where taking the next number costs nothing.
    if (ownGitDir === undefined) ownGitDir = gitCommonDir(repoRoot);
    if (foreignSlotOwner(candidate, repoRoot, ownGitDir)) {
      slotVerdicts.set(candidate, { verdict: "foreign", at: now });
      census.foreign++;
      continue;
    }
    return { slot: candidate };
  }
  return { slot: null, census };
}

/**
 * Why an isolated run cannot be given a checkout, in the operator's terms.
 *
 * A refusal rather than a reason, and the difference is the whole of what this
 * sentence is for. It used to end "…so this run works in the folder directly
 * and waits its turn", which is `mode: "none"` — an agent editing the
 * operator's own checkout, on whatever branch that checkout is standing on,
 * with no grant to commit (`buildArgs` gives `git add`/`git commit` to an
 * isolated run only). The operator asked for isolation and got the one outcome
 * isolation exists to prevent, announced as though it were a scheduling note.
 *
 * So it names what was expected (the ceiling, and where the checkouts live) and
 * what was seen (which of the three causes actually used the slots up), because
 * each of the three wants a different thing done: commit or delete what is left
 * behind, wait for runs to finish, or remove a directory that belongs to
 * another repository. And it says how many slots this admission never examined,
 * rather than describing them as one of the three — `allocateSlotPath` stops
 * asking git after `MAX_SLOT_PROBES_PER_ADMISSION` checkouts, so on a store
 * where every slot already exists it can give up having settled only a few of
 * them, and claiming to have checked all 64 is a sentence it cannot stand
 * behind.
 */
function slotExhaustionRefusal(repoRoot: string, census: SlotCensus | null): string {
  if (census && census.ceiling === 0) {
    return (
      `This run asked for its own checkout of ${repoRoot}, and the workspace mount that would ` +
      "hold one is no longer configured, so there is nowhere to put it."
    );
  }

  const store = census?.store ?? WORKTREE_STORE_DIR;
  const seen = census
    ? [
        census.heldByRuns > 0 ? `${census.heldByRuns} held by runs in flight` : null,
        census.dirty > 0 ? `${census.dirty} still holding uncommitted work` : null,
        census.foreign > 0
          ? `${census.foreign} belonging to another repository`
          : null,
        // Its own cause, because the remedy is its own: nothing in a link is
        // anybody's work, and the operator deletes the link, not a checkout.
        census.linked
          ? `${census.linked} that ${census.linked === 1 ? "is a symbolic link" : "are symbolic links"}, which this app never uses as a checkout`
          : null,
        // Named as its own cause rather than left out or folded into the three
        // above: "the ones this admission looked at" is the whole of what it can
        // stand behind, and an operator sent to clean up a checkout nothing here
        // examined would find one that is very possibly reusable.
        census.unexamined
          ? `${census.unexamined} this admission did not have the budget to look at`
          : null,
      ]
        .filter((part): part is string => part !== null)
        .join(", ")
    : "";

  return (
    `No checkout is left for ${repoRoot}: all ${census?.ceiling ?? MAX_WORKTREE_SLOTS} slots in ` +
    `${store} are spoken for${seen ? ` — ${seen}` : ""}. This run asked for one of its own, and ` +
    "working in the folder instead would put an agent on your branch, so it is refused rather " +
    "than moved there. Commit or delete what those checkouts hold, or wait for a run to finish, " +
    "then start this run again."
  );
}

/**
 * Where a run will work, and on what branch.
 *
 * Extracted because it is now taken at two moments rather than one: at
 * admission for a run that starts straight away, and at release for a run that
 * was waiting on other runs — which holds no checkout slot while it waits, so
 * the slot has to be chosen when it stops waiting. Both callers are synchronous
 * and stay that way; `probeIsolation` and `allocateSlotPath` are sync syscalls,
 * which is what lets a claim be decided and recorded in one event-loop turn.
 */
function planWorkspace(
  id: string,
  folder: string,
  isolate: boolean,
  continueFrom: RunRow | null,
): { plan: IsolationPlan; workDir: string; repository: string | null } {
  // An isolated run gets its own subtree, so it contends with nothing but a run
  // working in the workspace root itself, which does contain the checkout
  // store and correctly blocks. An isolated run on a repository that *is* the
  // workspace root is keyed on its slot like any other, so it is not one of
  // those; the root's live slots are exactly what a run working there blocks on.
  const probe: IsolationPlan = isolate ? probeIsolation(folder) : repositoryOnly(folder);
  const repoRoot = probe.mode === "worktree" ? probe.repoRoot : null;

  // What a chain claims is the **branch**, not the slot, and that is what makes
  // it safe for an unrelated run to take the predecessor's checkout in between.
  // Three things hold it together:
  //
  //  - The branch cannot be handed to anyone. A fresh branch is named from the
  //    run's own id, so no other run can ever mint this one, and a continuation
  //    adopts only the branch it was explicitly pointed at.
  //  - The predecessor's slot is preferred, and taken in the same event-loop
  //    turn that records it (see `createRun`), so nothing can interleave
  //    between reading `activeRuns()` and the write that puts this run in it —
  //    from which point `allocateSlotPath` skips the slot like any other.
  //  - When an active run does hold it, a fresh slot is used instead and git
  //    attaches the existing branch to it. That run took a slot
  //    `allocateSlotPath` had already found *clean*, so there is never
  //    uncommitted chain work stranded in the slot left behind; and it moved
  //    the slot off this branch with `checkout -b`, so the branch is free to be
  //    checked out elsewhere. If it has not got that far yet, `worktree add`
  //    refuses by name rather than branching from somewhere else.
  //
  // Not a slot a review block has switched to another branch for its verify
  // command (`borrowSlot`): `ensureWorktree` would check this chain's branch out
  // under the command. Declined like an occupied one, so the continuation is
  // given a slot of its own and git attaches the branch to it.
  const inheritedSlot =
    continueFrom?.worktree_path &&
    !isSlotBorrowed(continueFrom.worktree_path) &&
    !activeRuns().some((r) => r.worktree_path === continueFrom.worktree_path)
      ? continueFrom.worktree_path
      : null;

  // Not allocated for a continuation that already has its slot: allocation is a
  // claim, and claiming a second checkout it will not use would take one out of
  // circulation for every other run on the repository.
  const allocation =
    repoRoot && !inheritedSlot ? allocateSlotPath(repoRoot) : null;

  const plan = resolveIsolation({
    runId: id,
    isolate,
    probe,
    continueFrom: continueFrom ? continuedBranchOf(continueFrom) : null,
    inheritedSlot,
    freeSlot: allocation?.slot ?? null,
    slotCensus: allocation && allocation.slot === null ? allocation.census : null,
  });

  return {
    plan,
    workDir:
      plan.mode === "worktree" && plan.worktreePath ? plan.worktreePath : folder,
    // Off the probe rather than the plan, which `resolveIsolation` rebuilds for
    // a continuation and does not consult at all with isolation off.
    repository: probe.repository ?? null,
  };
}

/** The probe a run with isolation off gets: which repository, and nothing else. */
function repositoryOnly(folder: string): IsolationPlan {
  const found = findRepository(folder);
  return "root" in found ? { mode: "none", repository: found.root } : { mode: "none" };
}

/**
 * The run whose branch this one continues, or a refusal naming it.
 *
 * Never null when `continues_run` is set. `run_deps` cascade-deletes with
 * either end, so a deleted predecessor normally blocks the dependent long
 * before it gets here — but `continues_run` is a plain column with no foreign
 * key behind it, and reading a dangling one as "no continuation" would cut a
 * fresh branch from the target and lose the chain silently, which is the one
 * outcome this mode exists to prevent.
 */
function predecessorOf(id: string): RunRow {
  const run = getRun(id);
  if (!run) {
    throw new Error(
      `The run whose branch this one continues (${shortId(id)}) is no longer here, so there is no branch to carry on.`,
    );
  }
  return run;
}

/** The six columns a continued branch is resolved from. */
function continuedBranchOf(run: RunRow): ContinuedBranch {
  return {
    runId: run.id,
    isolation: run.isolation,
    repoRoot: run.repo_root,
    branch: run.worktree_branch,
    base: run.worktree_base,
    baseBranch: run.worktree_base_branch,
    worktreePath: run.worktree_path,
  };
}

/**
 * The run that bars `askerId` from continuing `predecessorId`'s branch on
 * `edge`, or null: `continuationRival` over the runs the table says already
 * continue it.
 *
 * Built from `TERMINAL_STATUSES` rather than spelled out again: a second copy of
 * "which statuses have settled" is a second thing to forget when one is added,
 * and forgetting it here is the expensive direction — a settled run reads as
 * still holding the branch, so nothing may ever be created to carry it on and
 * the refusal names a run that finished hours ago. Every continuer is read
 * rather than the first, so a third run is found behind an exempt pair.
 */
function branchRivalOf(
  askerId: string,
  predecessorId: string,
  edge: DependencyEdge | null,
): (Continuer & { status: RunStatus }) | null {
  const rows = db()
    .prepare(
      `SELECT r.id, r.status, r.iterations, ${refundedCyclesSql("r")} AS refundedCycles,
              d.edge AS edge
         FROM runs r
         LEFT JOIN run_deps d ON d.run_id = r.id AND d.depends_on = r.continues_run
        WHERE r.continues_run = ? AND r.id != ?
        ORDER BY r.created_at`,
    )
    .all(predecessorId, askerId) as Array<{
    id: string;
    status: RunStatus;
    iterations: number;
    refundedCycles: number;
    edge: DependencyEdge | null;
  }>;
  return continuationRival(
    edge,
    rows.map((row) => {
      const worked = ranWorkCycle(row);
      return {
        id: row.id,
        status: row.status,
        edge: row.edge,
        holdsBranch: worked || !TERMINAL_STATUSES.includes(row.status),
        isPending: row.status === "waiting" && !worked,
      };
    }),
  );
}

/**
 * Read the dependency list off a request, and say what it means for admission.
 *
 * Every refusal here is a graph that cannot be satisfied, and each one is
 * cheaper said now than discovered later: a run whose dependency has already
 * failed would otherwise be admitted only to be terminated in the same second,
 * and a loop would be admitted and then never terminated at all.
 *
 * The verdict reuses `releasableRuns` rather than re-deciding what a settled
 * dependency is. A dependency that is already satisfied means this run starts
 * now and never touches the `waiting` status at all — the alternative, always
 * admitting as `waiting` and letting the sweep pick it up, would leave a run
 * created against a finished dependency sitting there until something unrelated
 * finished and triggered a pass.
 */
function admitDependencies(
  id: string,
  input: readonly RunDependencyInput[],
  isolate: boolean,
): { links: DependencyLink[]; waiting: boolean; continuesRun: string | null } {
  const links: DependencyLink[] = [];
  const targets: ReleaseState[] = [];
  const seen = new Set<string>();
  let continuesRun: string | null = null;

  for (const raw of input) {
    const runId = String(raw?.runId ?? "");
    const edge = raw?.edge as DependencyEdge;
    if (!runId) throw new Error("A dependency has to name a run.");
    if (runId === id) {
      throw new Error(`A run cannot depend on itself (${shortId(id)}).`);
    }
    if (!(DEPENDENCY_EDGES as readonly string[]).includes(edge)) {
      throw new Error(
        `Dependency on run ${shortId(runId)} needs a condition: ${DEPENDENCY_EDGES.join(" or ")}.`,
      );
    }
    if (seen.has(runId)) {
      throw new Error(
        `Run ${shortId(runId)} is named twice in the dependency list, so it is unclear which condition applies.`,
      );
    }
    const target = getRun(runId);
    if (!target) throw new Error(`No such run to depend on: ${runId}`);
    seen.add(runId);
    // Refused with its own sentence rather than the release pass's, whose
    // "puts this one back" describes a row that would not exist. Not released
    // either, though `on-finish` would be satisfied: the restart notice still
    // offers that run, and its press would start it beside this one.
    if (restartClosedOf(target)) {
      throw new Error(
        `Run ${shortId(runId)} was closed out by a server restart and nobody has picked it up. ` +
          "Pick it up first, or start this run without waiting for it.",
      );
    }

    const continues = raw?.continueBranch === true;
    if (continues) {
      // One branch, one predecessor. A fan-in has several dependencies and only
      // one of them can hand over the work this run stands on; two would mean
      // two branches, and nothing downstream — not `ensureWorktree`, not
      // `landState` — has a way to be on both.
      if (continuesRun) {
        throw new Error(
          `Runs ${shortId(continuesRun)} and ${shortId(runId)} are both set to hand their branch over. ` +
            "A run can only continue one branch.",
        );
      }
      if (!isolate) {
        throw new Error(
          `Continuing run ${shortId(runId)}'s branch needs a checkout of this run's own, but isolation is turned off for it.`,
        );
      }
      if (target.isolation === "none") {
        throw new Error(
          `Run ${shortId(runId)} has no branch to hand over — isolation was turned off for it, so it works directly in the folder.`,
        );
      }
      // A second run continuing the same predecessor is two runs committing to
      // one branch, which git will not check out twice and which leaves the
      // landing rules with no last link to name. Keeping a chain a single path
      // is what lets `branchOwner` say which run lands it.
      //
      // Except from a link that came to nothing: a dependent blocked because
      // its own dependency failed is recorded against this branch and put no
      // commit on it, and refusing on the strength of that would make a chain
      // unextendable for ever over a run that never opened a file. Same test as
      // `edgeSatisfied` and `branchOwner` — a terminal run with no work cycle
      // is not a link — and the same `ranWorkCycle` reading of "no work cycle":
      // the refunds put `iterations` back to zero on a continuer that committed
      // and was then parked or cut, and reading that as empty admitted a second
      // run onto the branch beside its commits.
      //
      // And except for the one run `edgesExclude` pairs with this one's
      // condition while it is still waiting: only one of an on-success and an
      // on-failure continuer can ever be released, so a fixer can carry on the
      // branch its sibling would have. The decision is `continuationRival`'s,
      // and `admitWaiting` asks it again at release.
      const rival = branchRivalOf(id, runId, edge);
      if (rival) {
        throw new Error(
          `Run ${shortId(rival.id)} is already set to continue run ${shortId(runId)}'s branch (it is ${rival.status}). ` +
            "Two runs cannot extend the same branch; pick that one up again instead.",
        );
      }
      continuesRun = runId;
    }

    links.push({ runId: id, dependsOn: runId, edge, continueBranch: continues });
    targets.push({
      id: target.id,
      status: target.status,
      iterations: target.iterations,
      refundedCycles: refundedCyclesOf(target),
      restartClosed: restartClosedOf(target),
    });
  }

  if (links.length === 0) return { links, waiting: false, continuesRun };

  // Existing edges too: this run's dependencies may themselves be waiting on
  // something, and a loop anywhere in the closure is a loop this run joins.
  const loop = dependencyCycle([...allDependencyLinks(), ...links]);
  if (loop) {
    throw new Error(
      `These dependencies make a loop: ${loop.map(shortId).join(" → ")}.`,
    );
  }

  const { release, block, notNeeded } = releasableRuns(
    [{ id, status: "waiting", iterations: 0, refundedCycles: 0, restartClosed: false }, ...targets],
    links,
  );
  if (block.length > 0) throw new Error(block[0].reason);
  // Refused rather than created ended, for the reason a failed `on-success`
  // dependency is: a run that is not needed the second it exists is a run the
  // operator is told they made and that will never do anything.
  if (notNeeded.length > 0) throw new Error(notNeeded[0].reason);
  return { links, waiting: !release.includes(id), continuesRun };
}

/**
 * The model `createRun` freezes onto `runs.model`.
 *
 * `settings.defaultModel` is picked from a catalogue seeded from Anthropic's
 * price table, so it is a Claude id by construction and a fallback for the
 * Claude provider only. Handed to a Codex run it became `codex exec -m
 * claude-…`, a model that CLI has never heard of. A Codex run that named none
 * takes `settings.codexDefaultModel` instead — picked from the Codex list,
 * which is what the Codex CLI's own `model/list` named — and null where that
 * is unset, which `buildCodexArgs` turns into no `-m` at all, so Codex runs
 * its own default. Neither default ever stands in for the other.
 *
 * For a Claude run the order is the run's own (a template's has already become
 * it at the door), then the model of the agent it is started as, then the
 * default. The agent has to be frozen here rather than left to `--agent`,
 * because a `--model` outranks the agent's on the pin and the spawn passes
 * `runs.model` whenever it is set: freezing the default first made an agent's
 * model reachable only on an install with no default, against what Settings
 * says and what the model decider's standing aside for it assumes.
 */
export function frozenRunModel(
  model: string | null | undefined,
  provider: RunProviderDTO | null | undefined,
  defaultModel: string | null,
  codexDefaultModel: string | null = null,
  agentModel: string | null | undefined = null,
): string | null {
  if (model) return model;
  if (provider === "codex") return codexDefaultModel;
  // A local run is Claude Code, but a Claude id is exactly what its server has
  // never heard of. The door freezes the sign-in's model onto it; a null that
  // got past it spawns with the sign-in's model at the cycle instead.
  if (provider === "local") return null;
  return agentModel?.trim() || defaultModel;
}

/**
 * Admit a run, or park it behind whatever is already in its folder.
 *
 * Everything from here to the INSERT is synchronous — `resolveWorkspaceFolder`,
 * `probeIsolation`, the dependency check, and the occupancy scan are all sync
 * syscalls or sync SQLite — and that is what makes the check-then-insert
 * atomic: one Node event-loop turn runs to completion, so no second request can
 * interleave between deciding a folder is free and recording that this run took
 * it. **Introducing a single `await` in this path silently reintroduces two
 * agents in one directory.** The transaction wrapper does not provide that
 * guarantee (better-sqlite3 is synchronous either way); it is there so the
 * property survives a refactor that adds a second statement.
 *
 * A run with unsettled dependencies is admitted as `waiting` instead, and takes
 * *no* claim: no folder, no checkout slot, no place in the queue. That is the
 * whole reason for the status. A four-run chain admitted as `queued` would
 * reserve its folder against every unrelated run submitted afterwards — see
 * `selectPromotable` — so one chain would stall an entire repository for as long
 * as it took to work through.
 */
export function createRun(input: CreateRunInput): RunRow {
  // Before anything is resolved or written. The claim below is a check-then-
  // insert that is only atomic because one event loop runs it, so a second
  // process admitting runs against this database is two agents in one directory
  // — the collision `db.ts` opens by naming the single process as what prevents
  // it. This is the door every other door goes through: the API route, the
  // chat's approval pass, a workflow's instantiation and an orchestrator
  // block's emission all end up here, so one refusal covers all of them.
  requireDataDir();

  const folder = resolveWorkspaceFolder(input.folder, input.mountId);
  // Checked although the type says string, because every door ends here and
  // `String()` admitted an object that got past one of them as a billed run
  // whose task was "[object Object]".
  const rawPrompt: unknown = input.prompt ?? "";
  if (typeof rawPrompt !== "string") {
    throw new Error(`The prompt has to be a string; got ${jsonKind(rawPrompt)}.`);
  }
  const prompt = rawPrompt.trim();
  if (!prompt) throw new Error("Prompt is required");

  // The install's spend limit, at the one door every run in this app comes
  // through — the form, the chat's approval batch, a workflow's pass and an
  // orchestrator block's emission all end here. Refused rather than queued,
  // because a queued run is a promise to spend as soon as a slot frees and the
  // whole point of this limit is that nothing new starts. Synchronous, like
  // everything else in this function: the reading is three SQLite sums and
  // better-sqlite3 has no `await` to offer, so the folder claim's
  // one-event-loop-turn atomicity is untouched.
  const installRefusal = installBudgetRefusal();
  if (installRefusal) throw new Error(installRefusal);

  const policy = normalizePolicy(input.budget);
  const settings = getSettings();
  const id = randomUUID();
  const now = Date.now();

  const budgetBlob = JSON.stringify({
    ...policy,
    permissionMode: input.permissionMode ?? settings.defaultPermissionMode,
  });

  // Frozen at creation, so an agent deleted or edited afterwards cannot change
  // what this run's later cycles are given — the same treatment the guards above
  // get, and the reason deleting a template cannot reach a run started from one.
  const agentBlob = input.agent ? JSON.stringify(input.agent) : null;

  // Frozen here for a sharper reason than the agent above: this text goes on
  // every cycle's `--append-system-prompt`, and the appended prompt is part of
  // the cached prefix, so a version of it that differed between two cycles of
  // one run would leave every token behind it cold on the second. Generating it
  // once, at the one door every run comes through, is what makes "byte-identical
  // on every cycle" a property of the schema rather than of a later editor's
  // care. Synchronous, like everything else between here and the INSERT: a
  // bounded `readdirSync` walk and one SQLite aggregate, no `await` to offer and
  // none introduced.
  //
  // `folder` rather than the worktree the plan below may pick: the worktree is a
  // checkout of this same tree, it does not exist yet at a waiting run's
  // creation, and `folder` is also the key the read history is stored under.
  const costNotice = fileCostNotice(folder);

  // Frozen on the same terms and for the same reason as the price list above:
  // it joins the cached prefix. Read off the environment the child will actually
  // inherit rather than a constant, because the directory follows the uid the CLI
  // runs as — see `tmpdirNotice.ts`.
  const tmpNotice = tmpdirNotice(input.provider, childEnv());

  const isolate = input.isolate !== false;
  const { links, waiting, continuesRun } = admitDependencies(
    id,
    input.dependsOn ?? [],
    isolate,
  );

  // Deferred entirely for a waiting run: choosing a checkout slot *is* a claim
  // on it, and the run may not start for days. `isolation` is left null to say
  // "not decided yet" — except when the operator turned isolation off, which is
  // an answer already and is recorded as one so the release does not overrule
  // it. Every other column the plan fills is written at release too.
  //
  // `continues_run` is the exception and is written either way: it is an id and
  // a statement of intent rather than a claim on anything, and the landing
  // rules have to be able to see a chain coming before its branch exists.
  const { plan, workDir, repository } = waiting
    ? { plan: null, workDir: null, repository: null }
    : planWorkspace(
        id,
        folder,
        isolate,
        continuesRun ? predecessorOf(continuesRun) : null,
      );
  const isolation = plan ? plan.mode : isolate ? null : "none";

  const run = db().transaction((): RunRow => {
    const busy = plan ? occupantOf(workDir!) : null;

    db()
      .prepare(
        `INSERT INTO runs
           (id, folder, prompt, model, provider, status, budget, max_iterations, iterations, created_at, queued_at, spent_usd, spent_tokens,
            work_dir, isolation, repo_root, folder_repo, worktree_path, worktree_branch, worktree_base, worktree_base_branch,
            continues_run, agent, file_cost_notice, tmpdir_notice, origin, origin_ref, task_signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        folder,
        prompt,
        frozenRunModel(
          input.model,
          input.provider,
          settings.defaultModel,
          settings.codexDefaultModel,
          input.agent?.model,
        ),
        // No `?? "claude"`, unlike the model above: the model has a settings
        // default to fall back to (one per provider; `frozenRunModel` says why
        // neither crosses), and a provider nobody named is a question
        // that was never put to anybody. Null here is what the run page renders
        // as "not recorded".
        input.provider ?? null,
        waiting ? "waiting" : "queued",
        budgetBlob,
        // 0 is the stored sentinel for "no cap" — see the schema comment in
        // db.ts. The blob above is the source of truth; this column exists so
        // the list view does not have to parse it.
        policy.maxIterations ?? 0,
        now,
        waiting ? null : now,
        workDir,
        isolation,
        plan?.repoRoot ?? null,
        repository,
        plan?.worktreePath ?? null,
        plan?.branch ?? null,
        plan?.base ?? null,
        plan?.baseBranch ?? null,
        continuesRun,
        agentBlob,
        // Empty means "nothing worth pricing here" and is stored as null, so
        // that the two ways a run has no notice — this one and a row written
        // before the column — read the same at the spawn.
        costNotice || null,
        tmpNotice || null,
        input.origin,
        input.originRef ?? null,
        taskSignature(folder, prompt),
      );
    if (input.knowledge === "none") {
      db().prepare("UPDATE runs SET knowledge = 'none' WHERE id = ?").run(id);
    }

    // In the same transaction as the row it belongs to, because `promoteQueued`
    // below can start this run before this function returns and `startRun`
    // claims the task without an `await` in between: written after the call, it
    // is a column the claim reads as null, and the board then shows `open` for
    // work already in flight with nothing on the run's log saying why. The SQL
    // stays in `tasks.ts`; what reaches here is the id.
    if (input.taskIds?.length) recordRunTasks(id, input.taskIds);

    const addLink = db().prepare(
      "INSERT INTO run_deps (run_id, depends_on, edge, continue_branch, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    for (const link of links) {
      addLink.run(
        link.runId,
        link.dependsOn,
        link.edge,
        link.continueBranch ? 1 : 0,
        now,
      );
    }

    emit({
      runId: id,
      ts: now,
      kind: "status",
      payload: {
        status: waiting ? "waiting" : "queued",
        folder,
        prompt,
        ...(plan ? { isolation: plan.mode } : {}),
        ...(plan?.reason ? { isolationReason: plan.reason } : {}),
        ...(busy ? { waitingFor: busy.id } : {}),
        ...(links.length > 0
          ? {
              dependsOn: links.map((l) => ({
                runId: l.dependsOn,
                edge: l.edge,
                continueBranch: l.continueBranch,
              })),
            }
          : {}),
      },
    });

    if (plan?.reason) log(id, plan.reason);
    if (busy) {
      log(
        id,
        `Waiting: ${describeFolder(workDirOf(busy)).relPath || "the workspace root"} is in use by an earlier run.`,
        { waitingFor: busy.id },
      );
    }
    if (waiting) {
      log(
        id,
        `Waiting for ${links.map((l) => `run ${shortId(l.dependsOn)} (${l.edge})`).join(", ")}. It holds no folder and no checkout until then.`,
      );
    }
    if (continuesRun) {
      log(
        id,
        `This run carries on run ${shortId(continuesRun)}'s branch rather than starting a new one, so its work builds on that run's commits.`,
        { continuesRun },
      );
    }
    if (input.agent) {
      // Once, at creation, rather than per cycle: it is a fact about the run
      // and not about a spawn. "runs as" is now the literal truth —
      // `sessionAgentArgs` defines the member *and* selects it with `--agent`,
      // so the saved prompt is this session's own. It still bounds nothing
      // about what the run may do, which is the second sentence's whole job.
      log(
        id,
        `This run is started as the “${input.agent.name}” agent, so its prompt is the run's own. It changes who the run is, not what this run is allowed to do.`,
        { agent: input.agent.name },
      );
    }

    return getRun(id)!;
  })();

  // Outside the transaction: promotion spawns, and a spawn inside a SQLite
  // transaction would hold the write lock for the life of the child. A waiting
  // run has freed nothing and started nothing, so there is nothing to promote.
  if (!waiting) promoteQueued();
  return getRun(run.id)!;
}

/**
 * Which queued runs may start right now, oldest first. `runs` must be ordered
 * by `created_at`, as `activeRuns()` returns it.
 *
 * Pure, and separated from the spawning below so it can be tested: the failure
 * mode is two agents writing in one directory, which stays silent until it has
 * already cost something.
 *
 * Only `running` rows reserve a folder. A parked run does not — it has no
 * process, and holding a folder for hours against work that is ready now is a
 * wait with nothing at the end of it. It takes the folder back through
 * `sweepPaused`, which will not un-park it while a run is in there. Its
 * worktree slot is a separate claim and is *not* yielded; see `activeRuns`.
 *
 * A queued run that cannot start still reserves its folder against everything
 * younger. Without that, a run working in the workspace root, which overlaps
 * every folder under it and every checkout slot, is overtaken by every small
 * run submitted after it and never starts at all.
 *
 * The cap counts `running` only, and for the same reason the reservation set
 * does: the claim is about what is on disk, the cap is about what is spending
 * money. Counting parked runs against a cap of 1 would starve everything else
 * for hours.
 */
/**
 * The order the queue is considered in: priority first, then age.
 *
 * Every selection over `runs` used to be ordered by `created_at` alone, which
 * made the `queuePosition` the UI shows a report of a position nothing could
 * change — an operator who needed one run before another could only cancel and
 * recreate it, losing that run's history and its spend.
 *
 * Age is still the tie-break and the default priority is 0, so an install that
 * never sets one queues in exactly the order it does today. That is the
 * property worth having: this is not a new scheduler, it is the old one with a
 * lever, and with the lever untouched the behaviour is unchanged.
 *
 * Pure, and separated from `selectPromotable` because it is the half that
 * decides whose work runs first when an allowance is nearly spent, and it
 * fails silently: a comparator that quietly ignored `priority` would look
 * exactly like one that worked, on every install where nobody had set one.
 */
export function queueOrder<T extends QueueRank>(runs: readonly T[]): T[] {
  return [...runs].sort(queueCompare);
}

/** What `queueOrder` needs of a row: its lever, its age and its write order. */
export interface QueueRank {
  priority?: number | null;
  created_at: number;
  /**
   * `runs.rowid`, which `activeRuns` reads as `seq`. Required, so a walk over
   * rows read any other way is a compile error rather than a tie on `undefined`.
   */
  seq: number;
}

/**
 * The comparison itself, so `queueOrder` and `queuePosition` cannot disagree.
 *
 * They did. `queueOrder` was added as "the single definition of what runs
 * next", and `queuePosition` — the only place that ordering is ever *shown* —
 * went on counting `created_at <= self.created_at` and nothing else. So an
 * operator could raise a run to the front, watch it start first, and read
 * "queued behind 3 other runs" on the page the whole time: the lever worked and
 * the only readout of it did not move, which is the exact complaint the column
 * was added to answer, surviving the column.
 *
 * Negative means `a` is considered first. Age still breaks every tie and the
 * default priority is 0, so an install that sets none is ordered and counted
 * exactly as it was.
 *
 * Write order breaks a shared millisecond, and the queue band's SQL in
 * `listRunsPage` ends on the same `rowid`. A fan-out creates its runs in one
 * synchronous pass, so they can share a `created_at`; the band broke that tie on
 * the random `id` while the walk took whatever order `activeRuns` returned, and
 * a held-clock batch of eight was listed in one order and started in another.
 */
export function queueCompare(a: QueueRank, b: QueueRank): number {
  return (
    (b.priority ?? 0) - (a.priority ?? 0) ||
    a.created_at - b.created_at ||
    a.seq - b.seq
  );
}

/**
 * What the queue walk needs of a row: its rank, its state, its folder and which
 * pool of slots it draws on.
 */
export interface QueueMember extends QueueRank {
  id: string;
  status: RunStatus;
  folder: string;
  work_dir?: string | null;
  provider?: RunProviderDTO | null;
}

/** What one walk of the queue decided: who starts, and why the rest do not. */
export interface QueueWalk {
  /** Ids to promote, in the order they were considered. */
  promote: string[];
  /** Every queued run that is not in `promote`, by id. */
  blocked: Map<string, QueueBlockerDTO>;
}

/**
 * The one walk: who starts now, and what each run still queued is waiting on.
 *
 * `selectPromotable` used to be this function with the reasons thrown away, and
 * the UI reconstructed them from `queuePosition` — which counts folder overlaps
 * and nothing else, so every one of the three waits below rendered as the
 * folder one. A run whose folder was free and which was only short of a slot
 * read "next up — starts when the folder frees", with no run ahead of it and
 * nothing about to free. Reasons derived anywhere but here are a second answer
 * to "why is this not running", and the `created_at`-versus-`queueCompare` trap
 * `queuePosition` records is what that costs.
 *
 * Pure, and this is the half whose failure is silent: a blocker that named the
 * wrong wait looks exactly like one that named the right one.
 */
export function walkQueue(
  runs: readonly QueueMember[],
  cap: number | null,
  /**
   * The install-wide hold. Nothing starts while it is set, and nothing already
   * running is touched — which is the whole of what this switch means, and why
   * it belongs here rather than beside the spawn: this is the one function that
   * decides what starts, so a hold expressed anywhere else would be a second
   * answer to the same question.
   */
  newWorkPaused = false,
  /**
   * `maxConcurrentLocalRuns`: a second cap over local-provider runs alone. A
   * local run needs a slot under both, and one this holds takes neither, so it
   * never stands in front of a Claude run.
   */
  localCap: number | null = null,
): QueueWalk {
  const blocked = new Map<string, QueueBlockerDTO>();

  if (newWorkPaused) {
    // Every queued run, not just the ones the loop below would have reached:
    // the hold is install-wide, so neither the folder nor the cap is why any of
    // them is sitting there and saying either would be the defect this exists
    // to fix.
    for (const run of runs) {
      if (run.status === "queued") blocked.set(run.id, { kind: "paused" });
    }
    return { promote: [], blocked };
  }

  // One key per run, because the ahead-count below reads every other queued
  // run's folder and `conflictKey` is a walk of the mount topology.
  const keys = new Map<string, ConflictKey>(
    runs.map((r) => [r.id, conflictKey(workDirOf(r))]),
  );

  const reserved: ConflictKey[] = runs
    .filter((r) => r.status === "running")
    .map((r) => keys.get(r.id)!);

  const promote: string[] = [];
  let live = reserved.length;
  let liveLocal = runs.filter((r) => r.status === "running" && r.provider === "local").length;

  // Priority order, not arrival order. `reserved` above is computed from the
  // RUNNING runs and does not depend on this, but the loop below claims folders
  // as it goes — so ordering here is also what decides which of two runs
  // wanting the same folder gets it, which is exactly what an operator setting
  // a priority is asking for.
  for (const run of queueOrder(runs)) {
    if (run.status !== "queued") continue;

    const key = keys.get(run.id)!;
    reserved.push(key);
    const folderHeld = reserved.some((r) => r !== key && overlaps(key, r));
    // Once `live` has reached the cap nothing below can promote, so `live` never
    // moves again and this stays true for the rest of the walk. That is what the
    // `break` this replaced relied on; the loop runs on only to reach the runs
    // whose reason still has to be worked out.
    const capBound = cap !== null && live >= cap;

    // **The folder outranks the cap when both apply.** It is the nearer and more
    // specific wait — `ahead` is a real number there, and the run ahead of it
    // has to finish whatever the cap does — where the cap is an install-wide
    // fact the operator can already read off the Fleet card.
    if (folderHeld) {
      blocked.set(run.id, { kind: "folder", ahead: aheadForFolder(runs, run, keys) });
      continue;
    }
    // Before the install-wide cap for the folder's reason: it is the narrower
    // wait, and the one the operator set for this run's kind.
    const isLocal = run.provider === "local";
    if (isLocal && localCap !== null && liveLocal >= localCap) {
      blocked.set(run.id, { kind: "localCap", cap: localCap, running: liveLocal });
      continue;
    }
    if (capBound) {
      // Never `queuePosition`'s number here: it counts folder-overlapping runs
      // only, and this run overlaps none — it would always be 0, which is the
      // sentence "next up" was built on.
      blocked.set(run.id, { kind: "cap", cap, running: live });
      continue;
    }

    live += 1;
    if (isLocal) liveLocal += 1;
    promote.push(run.id);
  }
  return { promote, blocked };
}

/**
 * How many queued runs are ahead of `self` **for its folder**.
 *
 * One definition, shared by the walk's `folder` blocker and by
 * `queuePosition`, so the reason and the number cannot disagree. Queued runs
 * only: the run currently holding the folder is not "ahead in line" — it is the
 * thing being waited on, which is what 0 means.
 */
function aheadForFolder(
  runs: readonly QueueMember[],
  self: QueueMember,
  keys: Map<string, ConflictKey>,
): number {
  const key = keys.get(self.id) ?? conflictKey(workDirOf(self));
  return runs.filter(
    (r) =>
      r.id !== self.id &&
      r.status === "queued" &&
      // `queueCompare`, not `created_at`, so the number shown is a count over
      // the same order `walkQueue` actually promotes in. That order is total,
      // so of two runs created in the same millisecond only the one written
      // first is ahead; both used to count the other.
      queueCompare(r, self) < 0 &&
      overlaps(key, keys.get(r.id) ?? conflictKey(workDirOf(r))),
  ).length;
}

/** The ids `promoteQueued` may start. `walkQueue` with the reasons dropped. */
export function selectPromotable(
  runs: readonly QueueMember[],
  cap: number | null,
  newWorkPaused = false,
  localCap: number | null = null,
): string[] {
  return walkQueue(runs, cap, newWorkPaused, localCap).promote;
}

/**
 * Start every queued run whose folder is free, oldest first.
 *
 * The cap is enforced here rather than at admission, because here is the only
 * place a run actually starts costing anything. Over the cap a run waits its
 * turn instead of being refused — the queue already exists for exactly that.
 */
export function promoteQueued(): void {
  // The one route to `startRun`, so this is the one place a spawn has to be
  // refused. A process that does not own the data directory leaves the queue
  // exactly as it found it: the rows belong to the server that does, and it
  // will promote them itself. Asked here rather than captured at boot, because
  // the answer moves — the heartbeat clears it if the directory changes hands.
  if (!mayWriteDataDir()) return;

  // The process is going down and the shutdown is waiting out its children.
  // Every run that settles during that wait reaches its `finally` and arrives
  // here, so without this a `docker compose restart` spawns a fresh billed
  // agent for each one, seconds before the process exits.
  if (shutdown.active) return;

  const { maxConcurrentRuns, maxConcurrentLocalRuns } = getSettings();
  for (const id of selectPromotable(
    activeRuns(),
    maxConcurrentRuns,
    newWorkPaused(),
    maxConcurrentLocalRuns,
  )) {
    void startRun(id).catch(() => {
      /* terminal state is recorded by startRun's own finally block */
    });
  }
}

/**
 * How many runs are ahead of this one **for its folder**. 0 means nothing is
 * queued in front of it there — *not* that it is about to start.
 *
 * Counting every queued run would be meaningless: runs waiting on unrelated
 * folders do not delay this one by a second, and reporting them as "ahead of
 * it" describes a wait that will not happen. The cost of that narrowness is
 * that this number says nothing at all about a run the cap is holding, which is
 * what `queueBlockers` is for — read the blocker first, and this only under
 * `kind: "folder"`.
 */
export function queuePosition(id: string): number {
  const runs = activeRuns();
  const self = runs.find((r) => r.id === id);
  if (!self) return 0;

  return aheadForFolder(
    runs,
    self,
    new Map(runs.map((r) => [r.id, conflictKey(workDirOf(r))])),
  );
}

/**
 * Why each queued run is not running, for one request.
 *
 * Walked once and handed round rather than asked per row: the walk is over the
 * whole install either way, and a list route holds a hundred of them.
 */
export function queueBlockers(): Map<string, QueueBlockerDTO> {
  const { maxConcurrentRuns, maxConcurrentLocalRuns } = getSettings();
  return walkQueue(activeRuns(), maxConcurrentRuns, newWorkPaused(), maxConcurrentLocalRuns)
    .blocked;
}

/** The same answer for one run. `undefined` unless the run is queued. */
export function queueBlockerOf(id: string): QueueBlockerDTO | undefined {
  return queueBlockers().get(id);
}

/* ------------------------------------------------------------------ */
/* Run dependencies                                                    */
/* ------------------------------------------------------------------ */

export const DEPENDENCY_EDGES = ["on-success", "on-finish", "on-failure"] as const;
export type DependencyEdge = (typeof DEPENDENCY_EDGES)[number];

/** One "start after that run" edge, as a caller states it. */
export interface RunDependencyInput {
  runId: string;
  edge: DependencyEdge;
  /**
   * Carry on this dependency's branch instead of cutting a new one.
   *
   * Absent is false, which is the only default that can be silent here: it is
   * what every dependency meant before this existed, and the unset reading
   * costs a second agent starting from the target branch — visible in its first
   * `git log` — where the wrong reading would put a run on a branch nobody
   * asked for. At most one dependency of a run may set it.
   */
  continueBranch?: boolean;
}

/**
 * The two ids `dependencyCycle` walks, and the only fields it reads.
 *
 * `topologicalOrder`'s treatment below, for its reason: three graphs in this app
 * now share one definition of what a loop is — run dependencies, a workflow's
 * canvas, and the taskboard's edges — and typing the walker against
 * `DependencyLink` would make the other two invent an `edge` kind neither has.
 * A workflow node's edge has no condition and a task's edge deliberately has no
 * column for one, so a required `edge` would be a fabricated value carried only
 * to satisfy a signature. `runId` is named for the table the walker started in
 * and is read as nothing but a node id.
 */
export interface DependencyNodeLink {
  runId: string;
  dependsOn: string;
}

/** The same edge as stored: the dependent, the dependency, the condition. */
export interface DependencyLink extends DependencyNodeLink {
  edge: DependencyEdge;
  /** Whether this is the dependency whose branch the dependent takes over. */
  continueBranch?: boolean;
}

/** Everything the decision below reads off a row, and nothing else. */
export interface DependencyState {
  id: string;
  status: RunStatus;
  /** Work cycles that *finished*, as `runs.iterations` counts them. */
  iterations: number;
  /**
   * Work cycles that ran, did work and were then refunded out of `iterations` —
   * `refundedCyclesSql`'s sum. Required rather than defaulted, so a state built
   * without it is a compile error and not a run read as never having worked.
   */
  refundedCycles: number;
}

/**
 * The count `DependencyState.refundedCycles` carries, for a query to select.
 *
 * `guard_refunds`, `stack_waits`, `early_ends` and `worked_refunds` each only
 * ever increase and each is written only when a cycle that *did work* was put
 * back on the cycle counter: a live-guard cut, a stack park, a context-ceiling
 * end (before that ceiling was removed), and a provider refusal — the wall or a transient error — met after the
 * cycle had spent. That last condition is the whole reason this is not
 * `pause_count`: a refusal on a cycle's first turn hands back a cycle in which
 * nothing happened, and a run refused at the wall that way and then stopped
 * ended having done nothing, which is what the dependents' "without running a
 * work cycle" says. A wall is met by whichever turn crosses the allowance,
 * though, so a refusal alone is no evidence either way; what the cycle spent is.
 *
 * `alias` is the `runs` table's alias in the caller's query, when it has one.
 */
export function refundedCyclesSql(alias?: string): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("guard_refunds")} + ${col("stack_waits")} + ${col("early_ends")} + ${col("worked_refunds")})`;
}

/** `refundedCyclesSql` for a row already in hand. */
export function refundedCyclesOf(
  run: Pick<RunRow, "guard_refunds" | "stack_waits" | "early_ends" | "worked_refunds">,
): number {
  return run.guard_refunds + run.stack_waits + run.early_ends + run.worked_refunds;
}

/**
 * Whether a dependency ran at least one work cycle that did something.
 *
 * `iterations` alone is not that answer, because the cycle refunds put it back
 * to zero: a stack park, a live-guard cut and a context-ceiling end each hand
 * the cycle they ended back to the counter, so a run that paid for a whole cycle
 * and was then stopped reads `iterations === 0`. `ensureWorktree` already makes
 * this distinction for the same reason, with `pause_count`; this one asks the
 * refund counters instead, because `pause_count` also counts a provider refusal
 * that refunded a cycle in which nothing was spent.
 */
export function ranWorkCycle(
  dep: Pick<DependencyState, "iterations" | "refundedCycles">,
): boolean {
  return dep.iterations > 0 || dep.refundedCycles > 0;
}

/**
 * A dependency as the release decision reads it: `DependencyState`, and
 * whether a restart closed it out and nobody has picked it up since.
 *
 * Its own type rather than a field on `DependencyState`, which `edgeSatisfied`
 * reads and which this does not change. A workflow's scheduler builds this one
 * for its edge verdicts, since they ask the same question of the same rows.
 * Required for `refundedCycles`' reason: a state built without it would read a
 * closed-out run as finished, and release what waits on it.
 */
export interface ReleaseState extends DependencyState {
  restartClosed: boolean;
}

/**
 * The SQL for `ReleaseState.restartClosed`: the flag beside one of the two
 * endings a restart writes. `reopenRun` clears the flag, so a run picked up and
 * ended again is not one. A run set aside still is — setting it aside holds it
 * back from the restart notice's press, and it has not finished any more for
 * that. `alias` is `refundedCyclesSql`'s.
 */
export function restartClosedSql(alias?: string): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("restart_closed")} = 1 AND ${col("status")} IN ('failed', 'stopped'))`;
}

/** `restartClosedSql` for a row already in hand. */
export function restartClosedOf(run: Pick<RunRow, "restart_closed" | "status">): boolean {
  return run.restart_closed === 1 && (run.status === "failed" || run.status === "stopped");
}

/**
 * Statuses a run never leaves on its own.
 *
 * Exported because a workflow instance's scheduler asks the same question about
 * the runs an orchestrator block emitted, and "has this settled" answered twice
 * is the failure `edgeSatisfied` below exists to have one answer to.
 */
export const TERMINAL_STATUSES: readonly RunStatus[] = [
  "completed",
  // Carries five subsystems at once — dependency release, retention's three
  // sweeps, a loop block's exit test, `edgeVerdict` and `planInstanceStep`.
  // Adding the union member and forgetting this constant produces a run that is
  // terminal everywhere a person looks and unsettled everywhere the machine
  // looks: chains that never start, loops that wait for ever, evidence that
  // never ages out, and not one line anywhere saying so.
  "needs-review",
  "stopped",
  "failed",
  "blocked",
  "not-needed",
];

/**
 * Whether a dependency has settled in a way that lets its dependent start.
 *
 * **A run that never ran a work cycle satisfies neither condition.** That one
 * rule is what makes a chain terminate rather than sit there: a run refused by
 * a guard at the door, a run whose own dependency failed, a run stopped before
 * it started, and a run closed out by a restart are all `blocked`, `stopped` or
 * `failed` having run nothing, and every one of them is a dependency that
 * is finished and did nothing. Reading `on-finish` as "it reached a terminal
 * status, whatever that status was" would start the next run in the chain on
 * the strength of a run that never opened a file.
 *
 * "Ran a work cycle" is `ranWorkCycle`, which is not `iterations > 0`: the
 * refunds put that back to zero on a run that worked and paid, and reading the
 * zero as nothing blocked its dependent with a sentence that was false.
 *
 * `on-success` is `completed`, and deliberately **not** `completed &&
 * reported_done`. `completed` is written for two endings — the agent replying
 * DONE, and the run using up its cycle cap — and `maxIterations` defaults to 1,
 * so on a stock install almost every finished run is the second kind. Keying
 * success on the DONE reply would mean a dependent almost never starts, and
 * would terminate the chain with "its dependency did not report done" about a
 * run that did exactly what it was asked to. Success here is the *absence of a
 * fault*: no crash, no guard, no operator stop — which is the question a person
 * chaining two runs is actually asking. `reported_done` is on the DTO for
 * anyone who wants the stronger reading; it is not what this decides.
 *
 * `needs-review` is therefore terminal and not a success, and both halves are
 * deliberate: an `on-success` dependent stays blocked with a sentence naming the
 * run that asked for review, and an `on-finish` dependent starts — which is what
 * `on-finish` has always meant about a `failed` predecessor. A run that reported
 * it could not get past something did not do the work the next run was chained
 * behind.
 *
 * `on-failure` is the complement of `on-success` among runs that worked, less
 * one ending: `failed` and `needs-review` satisfy it, `completed` makes its
 * dependent not needed (`notNeededReason`), and `stopped` satisfies nothing. A
 * stop — the operator's, a guard's, the fleet's — is a decision to stop
 * spending, and a fixer started on the strength of it would undo that decision
 * with a fresh agent; nobody judged the work either way, so the dependent is
 * `blocked`, which picking the stopped run up revives.
 */
export function edgeSatisfied(
  dep: DependencyState,
  edge: DependencyEdge,
): boolean {
  if (!ranWorkCycle(dep)) return false;
  if (edge === "on-success") return dep.status === "completed";
  if (edge === "on-failure") {
    return dep.status === "failed" || dep.status === "needs-review";
  }
  return TERMINAL_STATUSES.includes(dep.status);
}

/**
 * Why a dependent will never be needed, or null when this dependency does not
 * say so.
 *
 * Two endings and no others. An `on-failure` dependency that worked and
 * `completed` took the branch this dependent was not on. And a dependency that
 * was itself not needed passes that on along **every** edge: what sits behind
 * a branch not taken is part of that branch, so the follow-up behind a fixer
 * that never ran is not needed either, rather than `blocked` behind a run that
 * "ran no work cycle" — which is true, and reads as a fault nobody made.
 */
export function notNeededReason(
  dep: DependencyState,
  edge: DependencyEdge,
): string | null {
  const name = `run ${shortId(dep.id)}`;
  if (dep.status === "not-needed") {
    return `Not needed: set to start after ${name}, which was not needed either.`;
  }
  if (edge === "on-failure" && dep.status === "completed" && ranWorkCycle(dep)) {
    return `Not needed: set to start only if ${name} failed (on-failure), and it completed.`;
  }
  return null;
}

/** Why a dependent can never start, in words naming the run that stopped it. */
function unsatisfiableReason(dep: DependencyState, edge: DependencyEdge): string {
  const name = `run ${shortId(dep.id)}`;
  if (!ranWorkCycle(dep)) {
    return `Set to start after ${name}, which ended ${dep.status} without running a work cycle.`;
  }
  if (edge === "on-failure") {
    return `Set to start only if ${name} failed (on-failure); it ended ${dep.status}, which is not a failure.`;
  }
  return `Set to start only after ${name} succeeded (${edge}); it ended ${dep.status}.`;
}

/**
 * Why a run waiting on `id` is blocked while a restart has that run closed out.
 * One sentence for the boot, the loop and the release pass, so a row reads the
 * same whichever of them reached it first.
 */
function restartClosedReason(id: string): string {
  return (
    `Set to start after run ${shortId(id)}, which the server ` +
    "restart closed out. Picking that run up puts this one back to " +
    "waiting for it."
  );
}

/**
 * The first dependency loop in a graph, as the ids around it, or null.
 *
 * A graph that cannot be satisfied is a typo rather than a run: every member of
 * a loop waits for another member for ever, and nothing downstream of it can
 * ever be released either. Nothing else detects that — `releasableRuns` reaches
 * a fixed point and simply leaves those rows alone, which is exactly the
 * "asleep for ever" row this whole design is meant to have none of. So it is
 * refused at admission, which is the only moment an edge is created.
 *
 * That makes acyclicity a property of the *data* rather than of who wrote it.
 * `createRun` cannot construct a loop today — it mints the run's id after
 * reading the edges, so nothing can already point at it — and this check is
 * what keeps that true if a second writer ever appears.
 *
 * Typed against `DependencyNodeLink` rather than `DependencyLink`, so that
 * "what counts as a cycle" has exactly one definition however many kinds of
 * thing turn out to wait for each other. The canvas hands it node ids and
 * `taskDeps.ts` hands it task ids; nothing in here treats either as a run.
 */
export function dependencyCycle(
  links: readonly DependencyNodeLink[],
): string[] | null {
  const out = new Map<string, string[]>();
  for (const link of links) {
    const list = out.get(link.runId);
    if (list) list.push(link.dependsOn);
    else out.set(link.runId, [link.dependsOn]);
  }

  const done = new Set<string>();
  const stack: string[] = [];
  const onStack = new Set<string>();

  const walk = (id: string): string[] | null => {
    if (onStack.has(id)) {
      // The loop itself, not the path that led into it.
      return [...stack.slice(stack.indexOf(id)), id];
    }
    if (done.has(id)) return null;
    stack.push(id);
    onStack.add(id);
    for (const next of out.get(id) ?? []) {
      const loop = walk(next);
      if (loop) return loop;
    }
    stack.pop();
    onStack.delete(id);
    done.add(id);
    return null;
  };

  for (const id of out.keys()) {
    const loop = walk(id);
    if (loop) return loop;
  }
  return null;
}

/**
 * The order a set of things has to be created in: every one after what it waits
 * for.
 *
 * Kahn's algorithm, with ties broken by position in `nodes` — the order the
 * author arranged them in. The determinism is not a nicety: runs are admitted
 * oldest-first and a queued run reserves its folder against everything younger,
 * so an unstable order would make two presses of Run on one graph produce two
 * different queues on the same repository.
 *
 * `unplaced` is every node the pass could not reach: a member of a loop, or
 * anything waiting on one. Nothing downstream of a loop can ever start —
 * `releasableRuns` reaches a fixed point and leaves those rows asleep for ever
 * — so a set that produces any is refused rather than created.
 *
 * **Here rather than in `workflows.ts`, for `dependencyCycle`'s reason.** Both
 * answer a question about the same edge vocabulary, and there are now three
 * callers that create runs in one synchronous pass and need "every one after
 * what it waits for" to mean exactly one thing: a saved graph, the specs an
 * orchestrator block emits, and a batch of chat proposals the operator
 * approves together. Typed against the two fields it reads rather than against
 * any of those three shapes, which is what lets it be shared at all.
 *
 * Defensive about edges naming nodes that are not here: each caller refuses
 * those separately, and an order that silently mis-sequenced would start an
 * agent before the work it extends exists.
 */
export function topologicalOrder(graph: {
  nodes: readonly { id: string }[];
  edges: readonly { from: string; to: string }[];
}): {
  order: string[];
  unplaced: string[];
} {
  const known = new Set(graph.nodes.map((n) => n.id));
  const seen = new Set<string>();
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of graph.nodes) incoming.set(n.id, 0);

  for (const e of graph.edges) {
    if (!known.has(e.from) || !known.has(e.to) || e.from === e.to) continue;
    // A repeated pair is one dependency stated twice, not two: counted twice it
    // would leave its dependent unplaceable and report a healthy graph as a loop.
    const key = `${e.from} ${e.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
    const list = outgoing.get(e.from);
    if (list) list.push(e.to);
    else outgoing.set(e.from, [e.to]);
  }

  const order: string[] = [];
  // Re-scanned each pass rather than kept as a queue, which is what makes the
  // tie-break the declaration order instead of the order things were released.
  // A placed node is marked -1, so it can never match again however many
  // successors are decremented afterwards.
  for (;;) {
    const next = graph.nodes.find((n) => incoming.get(n.id) === 0);
    if (!next) break;
    order.push(next.id);
    incoming.set(next.id, -1);
    for (const to of outgoing.get(next.id) ?? []) {
      incoming.set(to, (incoming.get(to) ?? 0) - 1);
    }
  }

  return {
    order,
    unplaced: graph.nodes.filter((n) => !order.includes(n.id)).map((n) => n.id),
  };
}

/**
 * Which waiting runs may join the queue now, and which can never start.
 *
 * Pure, and separated from the writes below for the same reason
 * `selectPromotable` is: both failure modes are silent and neither is cheap. A
 * run released too early starts on top of work that has not happened yet; a run
 * never released, and never terminated either, sits `waiting` for ever holding
 * a prompt the operator believes is queued.
 *
 * `runs` must carry every waiting run *and* every run named as a dependency of
 * one. A dependency that is missing from it is treated as gone — blocked rather
 * than released, because "not found" is not "finished".
 *
 * The pass repeats until nothing changes, and that loop is the cascade: a run
 * blocked here is itself a settled dependency that ran no cycle, so everything
 * downstream of it blocks on the next pass with its own reason naming it.
 * Termination is by exhaustion — every pass that reports a change decides at
 * least one waiting run, and a decided run is never revisited.
 *
 * `notNeeded` is the third verdict: a run on the branch an `on-failure` edge
 * did not take (`notNeededReason`). It cascades the same way `blocked` does,
 * and it is decided as soon as it is known, as `blocked` is; a dependency that
 * blocks the run outranks one that makes it not needed, because a fault is the
 * thing an operator has to be shown.
 */
export function releasableRuns(
  runs: readonly ReleaseState[],
  links: readonly DependencyLink[],
  /**
   * The install-wide hold, which suppresses the release half and only that half.
   *
   * A run whose dependencies can never settle is still terminated: `blocked`
   * costs nothing, spends nothing and is the true thing to say, and holding it
   * back would leave a chain that can only end when somebody remembers to clear
   * the pause. What the hold stops is the half that puts an agent to work.
   */
  newWorkPaused = false,
): {
  release: string[];
  block: Array<{ id: string; reason: string }>;
  notNeeded: Array<{ id: string; reason: string }>;
} {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const edges = new Map<string, DependencyLink[]>();
  for (const link of links) {
    const list = edges.get(link.runId);
    if (list) list.push(link);
    else edges.set(link.runId, [link]);
  }

  const release: string[] = [];
  const block: Array<{ id: string; reason: string }> = [];
  const notNeeded: Array<{ id: string; reason: string }> = [];
  const decided = new Set<string>();

  for (;;) {
    let changed = false;
    for (const run of runs) {
      if (run.status !== "waiting" || decided.has(run.id)) continue;

      let stopper: string | null = null;
      let passedOver: string | null = null;
      let pending = false;
      for (const link of edges.get(run.id) ?? []) {
        const dep = byId.get(link.dependsOn);
        if (!dep) {
          stopper = `Set to start after run ${shortId(link.dependsOn)}, which is no longer there.`;
          break;
        }
        // Ahead of the edge, on either: a closed-out run that did a cycle
        // satisfies `on-finish`, and it is outstanding — the restart notice
        // offers it, and picking it up would run it beside this one. Blocked
        // rather than left pending, because nothing obliges anybody to pick it
        // up, and blocked is what picking it up revives.
        if (dep.restartClosed) {
          stopper = restartClosedReason(dep.id);
          break;
        }
        if (edgeSatisfied(dep, link.edge)) continue;
        // Every dependency is checked before the verdict: one that is still
        // running does not make this run "waiting" if another has already made
        // it unstartable, and saying so now is what stops a chain from ending
        // one run at a time as each dependency ahead of it finishes.
        if (TERMINAL_STATUSES.includes(dep.status)) {
          // Not a break: a later dependency that blocks it still outranks this.
          const reason = notNeededReason(dep, link.edge);
          if (reason !== null) {
            passedOver ??= reason;
            continue;
          }
          stopper = unsatisfiableReason(dep, link.edge);
          break;
        }
        pending = true;
      }

      const ending =
        stopper !== null
          ? { status: "blocked" as const, reason: stopper, into: block }
          : passedOver !== null
            ? { status: "not-needed" as const, reason: passedOver, into: notNeeded }
            : null;
      if (ending !== null) {
        ending.into.push({ id: run.id, reason: ending.reason });
        // Treated as ended from here on, which is what cascades the verdict
        // down the chain on the next pass.
        byId.set(run.id, {
          id: run.id,
          status: ending.status,
          iterations: 0,
          refundedCycles: 0,
          restartClosed: false,
        });
      } else if (pending) {
        continue;
      } else if (newWorkPaused) {
        // Ready, and deliberately left `waiting` — the status that holds no
        // folder, no checkout and no place in the queue, so a held run costs
        // exactly what it did before. It is decided again on the next release
        // pass, which clearing the hold triggers.
        continue;
      } else {
        release.push(run.id);
      }
      decided.add(run.id);
      changed = true;
    }
    if (!changed) return { release, block, notNeeded };
  }
}

/** Every stored edge. Small table: one row per dependency ever declared. */
function allDependencyLinks(): DependencyLink[] {
  return db()
    .prepare(
      "SELECT run_id AS runId, depends_on AS dependsOn, edge FROM run_deps",
    )
    .all() as DependencyLink[];
}

/**
 * What each of these runs is waiting for, for the list and detail payloads.
 *
 * One query for the whole page rather than one per run: the list route reports
 * a hundred rows, and `satisfied` is computed here rather than on the client so
 * that "what counts as settled" has exactly one definition.
 */
export function dependenciesOf(
  ids: readonly string[],
): Map<string, RunDependencyDTO[]> {
  const out = new Map<string, RunDependencyDTO[]>();
  if (ids.length === 0) return out;

  const rows = db()
    .prepare(
      `SELECT d.run_id AS runId, d.depends_on AS dependsOn, d.edge AS edge,
              d.continue_branch AS continueBranch,
              r.status AS status, r.iterations AS iterations,
              ${refundedCyclesSql("r")} AS refundedCycles,
              ${restartClosedSql("r")} AS restartClosed
         FROM run_deps d
         JOIN runs r ON r.id = d.depends_on
        WHERE d.run_id IN (${ids.map(() => "?").join(",")})
        ORDER BY d.created_at, d.depends_on`,
    )
    .all(...ids) as Array<
    // `continue_branch` is stored as SQLite's 0/1, not a boolean — the column
    // is spelled out rather than intersected in, or the widened type would let
    // a falsy `0` through as `true` at the one call site that reads it.
    Omit<DependencyLink, "continueBranch"> & {
      status: RunStatus;
      iterations: number;
      refundedCycles: number;
      continueBranch: number;
      restartClosed: number;
    }
  >;

  for (const row of rows) {
    const list = out.get(row.runId) ?? [];
    list.push({
      runId: row.dependsOn,
      edge: row.edge,
      status: row.status,
      continueBranch: !!row.continueBranch,
      // `releasableRuns`' order: a closed-out run lets nothing start.
      satisfied: !row.restartClosed && edgeSatisfied(
        {
          id: row.dependsOn,
          status: row.status,
          iterations: row.iterations,
          refundedCycles: row.refundedCycles,
        },
        row.edge,
      ),
    });
    out.set(row.runId, list);
  }
  return out;
}

/**
 * Everything downstream of `roots` that is blocked and could be woken.
 *
 * The counterpart to `releasableRuns`, and it exists because that function's
 * verdict is written once and never revisited: `releasePass` selects
 * `WHERE status = 'waiting'`, so the moment a row becomes `blocked` it is
 * invisible to every later pass. That is right while the dependency stays
 * settled and wrong the moment it does not — and `reopenRun` exists precisely
 * to unsettle one. Measured: a four-block workflow lost its last block when
 * block three stopped at its spending limit; the operator raised the limit,
 * reopened it, and it completed, but the block behind it stayed blocked with a
 * sentence about a stop that had since been undone, and no route back — a
 * `blocked` row is not `REOPENABLE` either.
 *
 * Transitive, because the cascade that blocked them was: block three's failure
 * blocked four, and four blocked five with a reason naming four. Waking only
 * the direct dependents would leave the tail of every chain longer than two
 * exactly as stuck as before.
 *
 * Membership is decided structurally rather than by reading `stop_reason` back,
 * which is prose and the wrong kind of evidence — the same reason `splitPatches`
 * matches on position and the merge-tree parser trusts the stage records over
 * the messages. A caller passes only rows that never reached a workspace; a run
 * refused by its *own* guard before its first cycle is `blocked` too, and it has
 * a `work_dir`, so re-planning one through `admitWaiting` would allocate a
 * second checkout slot and orphan the first.
 *
 * Which is why the ids are only ids: `reviveBlockedBlocks` asks the identical
 * question of a workflow's deferred nodes, over the saved graph's own edges
 * rather than `run_deps`, because such a node has no run and so no dependency
 * rows yet. One reachability rather than two, for the reason there is one
 * `topologicalOrder`.
 */
export function revivableDependents(
  roots: readonly string[],
  candidates: readonly string[],
  links: readonly DependencyLink[],
): string[] {
  const dependents = new Map<string, string[]>();
  for (const link of links) {
    const list = dependents.get(link.dependsOn);
    if (list) list.push(link.runId);
    else dependents.set(link.dependsOn, [link.runId]);
  }

  const eligible = new Set(candidates);
  const woken = new Set<string>();
  const frontier = [...roots];

  while (frontier.length > 0) {
    const id = frontier.pop() as string;
    for (const next of dependents.get(id) ?? []) {
      if (!eligible.has(next) || woken.has(next)) continue;
      woken.add(next);
      frontier.push(next);
    }
  }

  return [...woken];
}

/**
 * Queue every waiting run whose dependencies have settled, and end every one
 * whose dependencies can no longer settle in its favour.
 *
 * Called from every path that puts a run into a terminal status — `startRun`'s
 * `finally`, both of `stopRun`'s early branches, and the sweeper's
 * never-clearing verdict. Missing one leaves a dependent asleep with nothing
 * that will ever wake it, which is the failure this whole status exists to have
 * none of. `reconcileOnBoot` is the one deliberate exception: it runs only the
 * half of the pass that ends runs, and says why.
 *
 * Released runs join the queue rather than starting here, so folder
 * reservation, FIFO order and the concurrency cap stay in `promoteQueued` —
 * the same reason `sweepPaused` re-queues rather than calling `startRun`.
 *
 * The outer loop exists because admitting a released run can *fail* — its
 * repository can have moved since it was created — and a run that fails is
 * itself a settled dependency for whatever was waiting on it. Each pass takes
 * at least one row out of `waiting`, so it terminates.
 */
export function releaseDependents(): boolean {
  let changed = false;
  while (releasePass()) changed = true;

  // A workflow's orchestrator blocks wait on the same terminal transitions this
  // function exists to react to, so they are woken from the same place rather
  // than from a list of call sites that would have to be kept in step with the
  // five above. Imported here for `enforceInstanceBudget`'s reason —
  // `workflows.ts` imports this module — and deliberately not awaited: the
  // advance is its own synchronous pass in a later turn, so nothing it does can
  // interleave with a folder claim being made in this one.
  void import("./workflows")
    .then((m) => m.advanceInstances())
    .catch(() => {
      /* a workflow that cannot be advanced is not a reason to fail a run */
    });

  return changed;
}

/**
 * `holdReleases` is the install-wide hold by default. `reconcileOnBoot` passes
 * it true, because a boot ends what can never start and puts nothing in the
 * queue.
 */
function releasePass(holdReleases: boolean = newWorkPaused()): boolean {
  // Ties left to the plan: `releasableRuns` decides each run on its own edges,
  // and what it releases is then ordered by `queueCompare`, not by this.
  const waiting = db()
    .prepare("SELECT * FROM runs WHERE status = 'waiting' ORDER BY created_at")
    .all() as RunRow[];
  if (waiting.length === 0) return false;

  const links = db()
    .prepare(
      `SELECT run_id AS runId, depends_on AS dependsOn, edge FROM run_deps
        WHERE run_id IN (SELECT id FROM runs WHERE status = 'waiting')`,
    )
    .all() as DependencyLink[];

  const states = (
    db()
      .prepare(
        `SELECT id, status, iterations, ${refundedCyclesSql()} AS refundedCycles,
                ${restartClosedSql()} AS restartClosed FROM runs
          WHERE status = 'waiting'
             OR id IN (SELECT depends_on FROM run_deps
                        WHERE run_id IN (SELECT id FROM runs WHERE status = 'waiting'))`,
      )
      .all() as Array<DependencyState & { restartClosed: number }>
  ).map((state) => ({ ...state, restartClosed: state.restartClosed === 1 }));

  const { release, block, notNeeded } = releasableRuns(states, links, holdReleases);
  let acted = false;

  for (const { id, reason } of block) {
    if (blockWaitingRun(id, reason, "dependency")) acted = true;
  }
  for (const { id, reason } of notNeeded) {
    if (passOverWaitingRun(id, reason)) acted = true;
  }

  for (const id of release) {
    const run = waiting.find((r) => r.id === id);
    if (run && admitWaiting(run)) acted = true;
  }

  return acted;
}

/**
 * End a run that has not started, in the status that says nothing was spent.
 *
 * `blocked` rather than `stopped`: it is what this app already writes for a run
 * refused before its first work cycle, and it says the true thing — nothing ran,
 * nothing was spent. The reason names whatever stopped it, and the cascade gives
 * every run behind it its own sentence naming the one in front rather than one
 * shared verdict.
 *
 * Guarded on `status='waiting'` and reported by its return value, because two
 * callers now reach it — the dependency cascade and a workflow instance being
 * halted — and a row that left `waiting` between the decision and the write must
 * not be rewritten by the loser. False means the row moved; it is not an error.
 *
 * `ending` is required rather than defaulted for the same two callers: one
 * blocks a run behind a dependency and the other behind a halt, and a default
 * would label one of them as the other.
 */
export function blockWaitingRun(
  id: string,
  reason: string,
  ending: RunEndingCode,
): boolean {
  const done = db()
    .prepare(
      "UPDATE runs SET status='blocked', finished_at=?, stop_reason=?, ending_code=? WHERE id=? AND status='waiting'",
    )
    .run(Date.now(), reason, ending, id);
  if (done.changes !== 1) return false;
  emit({
    runId: id,
    ts: Date.now(),
    kind: "status",
    payload: { status: "blocked", stop_reason: reason, ending_code: ending },
  });
  return true;
}

/**
 * End a run that has not started because the branch it was on was not taken.
 *
 * `blockWaitingRun`'s shape and guard, in the one status that says nothing went
 * wrong: `blocked` would count against its workflow as work written off, and
 * page nobody less for it.
 */
function passOverWaitingRun(id: string, reason: string): boolean {
  const at = Date.now();
  const done = db()
    .prepare(
      "UPDATE runs SET status='not-needed', finished_at=?, stop_reason=?, ending_code='not_needed' WHERE id=? AND status='waiting'",
    )
    .run(at, reason, id);
  if (done.changes !== 1) return false;
  emit({
    runId: id,
    ts: at,
    kind: "status",
    payload: {
      status: "not-needed",
      finished_at: at,
      stop_reason: reason,
      ending_code: "not_needed",
    },
  });
  return true;
}

/**
 * Block every run waiting on one of `closedOut`, runs a restart has just
 * closed out, with a sentence naming the one it waits on.
 *
 * On either edge, because an `on-finish` edge is satisfied by a run that did a
 * cycle and was then ended by the restart, so the ordinary pass would queue
 * the dependent on the strength of the restart. Not flagged `restart_closed`:
 * its dependency is, and picking that one up is what brings this row back,
 * through `reviveBlockedDependents`. Flagged too, it would share the restart
 * notice's one press with that dependency, and if it were reached first an
 * `on-finish` edge would release it to run beside the dependency rather than
 * after it.
 *
 * Two callers write the same ending, so they share the sentence:
 * `reconcileOnBoot` for the runs it fails or stops, and the run loop for an
 * ending the shutdown gave it.
 */
function blockBehindRestartClosed(closedOut: ReadonlySet<string>): void {
  for (const link of allDependencyLinks()) {
    if (!closedOut.has(link.dependsOn)) continue;
    blockWaitingRun(link.runId, restartClosedReason(link.dependsOn), "dependency");
  }
}

/**
 * End a run that has not started because an operator stopped it, the way Stop
 * on its own page does — and release nothing.
 *
 * `stopped` rather than `blocked`, and the difference is who may bring it back.
 * `reviveBlockedDependents` wakes any `blocked` row that never reached a
 * workspace, so a waiting run the fleet's stop wrote `blocked` was put back to
 * work by picking up the run in front of it, which is a decision about that
 * run. A `stopped` row is never revived, and is picked up by name or by the
 * fleet's pick-up, like any run somebody stopped.
 *
 * It leaves the release to the caller: `stopFleet` closes every waiting row
 * before it signals anything, and a release in the middle of that walk would
 * admit what it had not reached yet. Guarded on `status='waiting'` for
 * `blockWaitingRun`'s reason, and `ending` is required for its reason too.
 */
export function stopWaitingRun(
  id: string,
  reason: string,
  ending: RunEndingCode,
): boolean {
  const at = Date.now();
  const done = db()
    .prepare(
      "UPDATE runs SET status='stopped', finished_at=?, stop_reason=?, ending_code=? WHERE id=? AND status='waiting'",
    )
    .run(at, reason, ending, id);
  if (done.changes !== 1) return false;
  emit({
    runId: id,
    ts: at,
    kind: "status",
    payload: {
      status: "stopped",
      finished_at: at,
      stop_reason: reason,
      ending_code: ending,
    },
  });
  return true;
}

/**
 * Runs belonging to a workflow run somebody halted, and the workflow's name.
 *
 * One condition rather than one per caller, because the two that read it — the
 * refusal in `reopenRun` and the candidate set in `reviveBlockedDependents` —
 * have to mean the same thing by "halted", or a run refused on its own page is
 * woken anyway by reopening the run in front of it.
 *
 * `stopping` is the whole test, and covers a halt that has finished: `stopped`
 * is derived at read time from whether any member is still live, so the stored
 * row says `stopping` for the rest of its life (see `WorkflowInstanceStatus`).
 * `failed` is deliberately not here — that instance was rolled back as it was
 * created, no member of it ever ran, and nothing was halted.
 */
const HALTED_MEMBERS =
  `SELECT w.run_id AS runId, i.workflow_name AS workflowName
     FROM workflow_instance_runs w
     JOIN workflow_instances i ON i.id = w.instance_id
    WHERE i.status = 'stopping'`;

/**
 * The halted workflow this run was taken down with, or null for every other
 * run — one started outside a workflow, or a member of an instance still going.
 *
 * Here rather than beside `guardedInstanceOf` in `workflows.ts`, which does the
 * same join for the budget guard: that module already imports this one, and one
 * indexed lookup is not worth a cycle between them.
 */
export function haltedWorkflowOf(runId: string): string | null {
  const row = db()
    .prepare(`SELECT workflowName FROM (${HALTED_MEMBERS}) WHERE runId = ?`)
    .get(runId) as { workflowName: string } | undefined;
  return row?.workflowName ?? null;
}

/**
 * Why reopening this run would put its workflow run back to work beside
 * another press of the same workflow in a folder they share, or null —
 * `memberPickUpRefusal` in `workflows.ts` answers, for every pick-up door.
 *
 * Required at the call rather than imported: `workflows.ts` imports this
 * module, so a static import is a cycle, and `reopenRun` answers synchronously,
 * so the `import()` the release paths use would answer after the run had been
 * queued beside the other press.
 */
function memberSharedFolderRefusal(runId: string): string | null {
  // `require` is untyped; `typeof import` names the module's type and loads nothing.
  const { memberPickUpRefusal } = require("./workflows") as typeof import("./workflows");
  return memberPickUpRefusal(runId);
}

/**
 * Put every run blocked behind `roots` back to `waiting`, so the next release
 * pass decides it again on what is true now.
 *
 * Deliberately not a release: this reopens the *question*, and `releasePass`
 * still answers it — the caller runs that pass, `reopenRun` whenever this call
 * woke anything, because a woken row left undecided is a row nothing else
 * re-decides. A dependency that is now satisfied admits the run; one that is
 * still terminal re-blocks it in the pass, with a sentence about the current
 * ending rather than the one that has since been undone. So the worst the pair
 * can do is rewrite a stale reason, and the row never skips the admission that
 * plans its workspace.
 *
 * `work_dir IS NULL` is one half of the safety condition and
 * `revivableDependents` says why: a run refused by its own guard is `blocked`
 * with a checkout already allocated, and must not be sent back through
 * `admitWaiting`. Membership of a halted workflow is the other half, and it is
 * here rather than in the pure function for the same reason the first one is —
 * this is a fact about the row, not about the shape of the graph. `stopInstance`
 * writes `blocked` onto exactly the members this would otherwise select, and a
 * workflow run is halted whole: waking one member would put an agent back to
 * work under an instance the page reports as stopped, where the instance budget
 * guard — which acts only on a `started` instance — could no longer stop it.
 *
 * A run set aside is the third, and for the same reason it is a fact about the
 * row. Both bulk pick-ups reach this through `reopenRun`, so without it a run
 * the operator said to leave alone was put back to work by a press that never
 * named it, because it named the run in front. Left out of the candidate set,
 * so the walk stops at it and does not reach what is behind it either. Picking
 * it up by name clears the mark first, so that door still revives.
 *
 * The count is of *runs*, and the blocks are counted by the function that
 * reopens them: half a workflow's graph is not runs at all — a node deferred
 * behind an orchestrator or a merge block holds a row in
 * `workflow_instance_blocks` and nothing in the candidate set above can ever
 * name one — so `reviveBlockedBlocks` is the other half of this same question
 * and is asked here rather than from a second call site.
 */
export function reviveBlockedDependents(roots: readonly string[]): number {
  if (roots.length === 0) return 0;

  // `not-needed` beside `blocked`: it is a verdict written on the same ending,
  // and a completed run picked up and then failed is exactly when the run set
  // to start only on its failure is needed after all.
  const candidates = (
    db()
      .prepare(
        "SELECT id FROM runs WHERE status IN ('blocked','not-needed') AND work_dir IS NULL AND iterations = 0" +
          " AND set_aside_at IS NULL" +
          ` AND id NOT IN (SELECT runId FROM (${HALTED_MEMBERS}))`,
      )
      .all() as Array<{ id: string }>
  ).map((r) => r.id);

  const woken: string[] = [];
  if (candidates.length > 0) {
    const links = db()
      .prepare("SELECT run_id AS runId, depends_on AS dependsOn, edge FROM run_deps")
      .all() as DependencyLink[];

    for (const id of revivableDependents(roots, candidates, links)) {
      const done = db()
        .prepare(
          "UPDATE runs SET status='waiting', finished_at=NULL, stop_reason=NULL," +
            " ending_code=NULL WHERE id=? AND status IN ('blocked','not-needed')",
        )
        .run(id);
      if (done.changes !== 1) continue;
      woken.push(id);
      emit({
        runId: id,
        ts: Date.now(),
        kind: "status",
        payload: {
          status: "waiting",
          message:
            "Waiting again: a run it depends on was picked up, so what blocked it is being decided afresh.",
        },
      });
    }
  }

  // The deferred half of every workflow those runs belong to, and the runs just
  // woken are roots for it too: a chain runs through both tables — a node
  // created from the ledger is an ordinary run, and what is deferred behind it
  // is not — so a block behind a run this call revived was written off by the
  // same ending and is the same question again.
  //
  // Imported here for `releaseDependents`' reason — `workflows.ts` imports this
  // module — and not awaited for its reason either. Nothing depends on the
  // order: what the revive reopens is only decided when the reopened run next
  // reaches a terminal status, which is the whole of a work cycle away.
  void import("./workflows")
    .then((m) => m.reviveBlockedBlocks([...roots, ...woken]))
    .catch(() => {
      /* a workflow that cannot be reached is not a reason to refuse a reopen */
    });

  return woken.length;
}

/**
 * Give a released run its workspace and put it in the queue.
 *
 * Synchronous from the plan to the UPDATE, for the reason `createRun` is: the
 * checkout slot this picks is claimed by the same statement that records it.
 */
function admitWaiting(run: RunRow): boolean {
  let plan: IsolationPlan;
  let workDir: string;
  let repository: string | null;
  try {
    // Admission let this run beside a sibling only because the pair could not
    // both start. A completed dependency picked up and ended failed can satisfy
    // the other half after all, and by then the sibling may already be on the
    // branch: two runs committing to one ref is the failure admission exists
    // to refuse, so the release asks again.
    if (run.continues_run) {
      const mine = db()
        .prepare("SELECT edge FROM run_deps WHERE run_id = ? AND depends_on = ?")
        .get(run.id, run.continues_run) as { edge: DependencyEdge } | undefined;
      const rival = branchRivalOf(run.id, run.continues_run, mine?.edge ?? null);
      if (rival) {
        throw new Error(
          `Run ${shortId(rival.id)} already carries on run ${shortId(run.continues_run)}'s branch (it is ${rival.status}), ` +
            "and two runs cannot extend the same branch.",
        );
      }
    }
    // `isolation === 'none'` on a waiting row is the operator's own answer,
    // recorded at creation; anything else means the question was deferred.
    //
    // The predecessor is read *now* rather than at admission because this is
    // the first moment its branch exists: it may itself have been waiting, and
    // its whole isolation plan was deferred for the same reason this one was.
    ({ plan, workDir, repository } = planWorkspace(
      run.id,
      run.folder,
      run.isolation !== "none",
      run.continues_run ? predecessorOf(run.continues_run) : null,
    ));
  } catch (err) {
    const reason = `Its dependencies cleared, but its workspace could not be prepared: ${
      err instanceof Error ? err.message : String(err)
    }`;
    const failed = db()
      .prepare(
        "UPDATE runs SET status='failed', finished_at=?, stop_reason=?, ending_code='error' WHERE id=? AND status='waiting'",
      )
      .run(Date.now(), reason, run.id);
    if (failed.changes !== 1) return false;
    emit({
      runId: run.id,
      ts: Date.now(),
      kind: "status",
      payload: { status: "failed", stop_reason: reason, ending_code: "error" },
    });
    return true;
  }

  const flip = db()
    .prepare(
      "UPDATE runs SET status='queued', queued_at=?, work_dir=?, isolation=?, repo_root=?, folder_repo=?," +
        " worktree_path=?, worktree_branch=?, worktree_base=?, worktree_base_branch=?" +
        " WHERE id=? AND status='waiting'",
    )
    .run(
      Date.now(),
      workDir,
      plan.mode,
      plan.repoRoot ?? null,
      repository,
      plan.worktreePath ?? null,
      plan.branch ?? null,
      plan.base ?? null,
      plan.baseBranch ?? null,
      run.id,
    );
  if (flip.changes !== 1) return false;

  if (plan.reason) log(run.id, plan.reason);
  emit({
    runId: run.id,
    ts: Date.now(),
    kind: "status",
    payload: {
      status: "queued",
      isolation: plan.mode,
      ...(plan.reason ? { isolationReason: plan.reason } : {}),
      message: "Everything it was waiting for has finished; joining the queue.",
    },
  });
  return true;
}

/* ------------------------------------------------------------------ */
/* Agent CLI invocation — moved to ./cycleInvocation                   */
/* ------------------------------------------------------------------ */

export {
  CODEX_PERMISSIONS,
  MAX_NEEDS_REVIEW_REASON,
  NEEDS_REVIEW_NOTICE,
  SEARCH_TOOLS,
  buildArgs,
  buildCodexArgs,
  codexPromptPreamble,
  cycleEnding,
  nextPrompt,
  priorReadsNotice,
  promptArgs,
  startsFresh,
} from "./cycleInvocation";
export type { CycleAdapter, CycleEnding } from "./cycleInvocation";

/* ------------------------------------------------------------------ */
/* What a compaction took, read off the argv that put it there          */
/* ------------------------------------------------------------------ */

/**
 * The CLI version Anthropic's compaction survival table pins itself to.
 *
 * The table says which parts of a window survive a compaction — system prompt
 * unchanged, project-root `CLAUDE.md` re-injected from disk, `paths:`-scoped
 * rules lost until a matching file is read again, invoked skill bodies
 * re-injected under a cap, the skill listing not re-injected at all. It is
 * **documentation carrying no measurement of any kind**, and it is pinned here
 * rather than compared against `Dockerfile`'s `CLAUDE_CLI_VERSION` on purpose:
 * what matters is not what this image installs but what version wrote the
 * boundary record being described, which the record itself carries.
 *
 * Sourced at
 * `git show a74a1bb:"proposals/implemented - ContextControl/01-constraints.md"`,
 * which audits the table row by row against this app's own argv.
 */
export const SURVIVAL_TABLE_CLI_VERSION = "2.1.198";

/**
 * One thing this app put into a run's window, and what the table says became of
 * it at a compaction.
 */
export interface WindowInjection {
  /** What it is, in the words an operator reading a run log would recognise. */
  what: string;
  /** The argv flag that carried it. */
  via: string;
  fate: "survives" | "reinjected" | "lost" | "unknown" | "unclassified";
  /** The table's own row, or the reason there is not one. */
  note: string;
}

/**
 * How many values each flag this app emits consumes.
 *
 * The arity is here rather than inferred from "does the next token start with a
 * dash", because `--append-system-prompt` carries *generated text* as its value
 * — every notice — and a value that happened to begin with a dash would
 * otherwise be read as a flag and reported as unclassified. `-p` is `--print`,
 * a switch: the prompt is not its value but the operand after the `--` that
 * ends the argv (`promptArgs`), and `injectionFates` reads it there. `many`
 * consumes up to the next token that starts with a dash, which is what the
 * CLI's own variadic options do — that separator included — and what
 * `--allowedTools` and `--add-dir` are.
 *
 * **Every flag `buildArgs` and `sandboxArgs` emit must appear here.** That is
 * the whole anti-drift property of `injectionFates`: a flag with no entry is
 * reported as unclassified rather than silently dropped from the record, so the
 * first change to `buildArgs` that adds an injection says so on the run's log
 * instead of quietly falling out of it.
 */
const ARGV_ARITY: Record<string, "none" | "one" | "many"> = {
  "-p": "none",
  "--output-format": "one",
  "--verbose": "none",
  "--include-hook-events": "none",
  "--model": "one",
  "--effort": "one",
  "--permission-mode": "one",
  "--forward-subagent-text": "none",
  "--agents": "one",
  "--agent": "one",
  "--allowedTools": "many",
  "--disallowedTools": "many",
  "--append-system-prompt": "one",
  "--plugin-dir": "one",
  "--mcp-config": "one",
  "--add-dir": "many",
  "--resume": "one",
  "--autocompact": "one",
  "--max-budget-usd": "one",
  "--settings": "one",
};

/** Every flag above that carries no text into the model's context window. */
const CARRIES_NO_CONTEXT = new Set([
  // Stream shape and model selection. `--effort` is a reasoning budget, not
  // text: it changes how the model thinks, never what is in its window.
  "--output-format",
  "--verbose",
  "--include-hook-events",
  "--model",
  "--effort",
  "--forward-subagent-text",
  // Capabilities and grants, not text: `--allowedTools` names what skips a
  // prompt, `--add-dir` names a directory the session may reach, and neither
  // puts anything in the window that a compaction could take.
  "--permission-mode",
  "--allowedTools",
  "--disallowedTools",
  "--add-dir",
  // The conversation itself, which is the thing being summarised rather than
  // something injected into it, and the threshold that decides when.
  //
  // `--autocompact` is no longer emitted, but it stays in both this set and
  // `ARGV_ARITY`, because these two describe how to *read* an argv and every
  // cycle spawned before that change stored one carrying the flag. Dropping it here would make those historical rows report
  // an unclassified flag and a stray `200000`.
  "--resume",
  "--autocompact",
  "--max-budget-usd",
  // Hooks, a sandbox write set and the pinned endpoint variables. The table's
  // own row: "Hooks — not applicable; hooks run as code, not context."
  "--settings",
]);

/**
 * Every flag below that this function turns into a row.
 *
 * Held apart from the `switch` that reads them so that the two sets can be
 * checked against `ARGV_ARITY`: a flag with an arity but in neither set is a
 * flag somebody taught this function to *parse* without deciding whether it
 * injects anything, and it reports itself rather than passing as non-context.
 */
const CLASSIFIED_INJECTIONS = new Set([
  "-p",
  "--append-system-prompt",
  "--agents",
  "--agent",
  "--plugin-dir",
  // Here rather than in `CARRIES_NO_CONTEXT` beside `--allowedTools`, and the
  // distinction is the one this table exists to hold: `--allowedTools` names
  // tools that already exist, where an MCP config *adds* tools, and a tool's
  // schema and description are text in the window. The row below says where it
  // lands.
  "--mcp-config",
]);

/**
 * What this run's own argv put in the window, classified against the table.
 *
 * **Derived from the argv rather than from a list of what this app injects**,
 * which is the difference between a record that stays true and one that is
 * wrong the first time `buildArgs` changes. A cycle spawned without plugins
 * reports no skills; a cycle spawned with three plugin directories reports
 * three; and a flag this function has never been taught reports itself as
 * unclassified.
 *
 * Unclassified rows sort first, because `log()` cuts a message at
 * `MAX_LOG_CHARS` and the one row that asks somebody to do something is the one
 * that must not be the row that got cut.
 *
 * Nothing here is measured. Every `note` is the vendor's documentation quoted
 * back, and `compactionNotice` is what says so — no caller should render these
 * rows without it.
 */
export function injectionFates(argv: readonly string[]): WindowInjection[] {
  const rows: WindowInjection[] = [];
  const unclassified: WindowInjection[] = [];
  const pluginDirs: string[] = [];
  let appendedPrompt: string | null = null;
  let agentDefinition = false;
  let agentName: string | null = null;
  let mcpConfig = false;
  let prompt: string | null = null;
  let unknownFlag: string | null = null;
  let previousFlag: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];

    // The end of the options, as the CLI reads it: every token after it is an
    // operand, and the one operand a cycle carries is its prompt. Anything
    // further would be a flag pushed after `promptArgs`, which the CLI would
    // take as a second operand and ignore, so it is reported rather than read.
    if (flag === "--") {
      prompt = argv[i + 1] ?? "";
      for (const extra of argv.slice(i + 2)) {
        unclassified.push({
          what: `a value this function did not expect: ${extra}`,
          via: "--",
          fate: "unclassified",
          note: "Only the prompt belongs after `--`; the CLI reads anything else there as an operand, not a flag.",
        });
      }
      break;
    }

    const arity = ARGV_ARITY[flag];

    if (arity === undefined) {
      if (flag.startsWith("-")) {
        unknownFlag = flag;
        unclassified.push({
          what: `whatever ${flag} carries`,
          via: flag,
          fate: "unclassified",
          note:
            "This app emits it and nothing here has a row for it. Give it one, or record in `ARGV_ARITY` and `CARRIES_NO_CONTEXT` that it carries no context.",
        });
      } else if (unknownFlag === null) {
        // A bare token that did not follow an unknown flag followed a *known*
        // one, which means the arity recorded for it is short — and that is the
        // failure that silently turns a value into a flag and back again. One
        // row per unknown flag, so an unknown flag's own values do not each add
        // one.
        unclassified.push({
          what: `a value this function did not expect: ${flag}`,
          via: previousFlag ?? flag,
          fate: "unclassified",
          note: "`ARGV_ARITY` records fewer values for this flag than the argv carries.",
        });
      }
      continue;
    }

    unknownFlag = null;
    previousFlag = flag;

    const values: string[] = [];
    if (arity === "one") {
      values.push(argv[i + 1] ?? "");
      i += 1;
    } else if (arity === "many") {
      // Stops at any token starting with a dash, as the CLI's own parser does:
      // the next flag, or the `--` before the prompt, and a scan that ran past
      // that separator would record the prompt as a tool. Every variadic value
      // this app emits is a tool name or an absolute path, so none can be
      // mistaken for a flag.
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        values.push(argv[i + 1]);
        i += 1;
      }
    }

    switch (flag) {
      case "--append-system-prompt":
        appendedPrompt = values[0] ?? "";
        break;
      case "--agents":
        agentDefinition = true;
        break;
      // A name, carrying no text of its own — but the definition it selects
      // becomes the session's system prompt, so the row belongs to `--agents`
      // and this is only what makes the line readable.
      case "--agent":
        agentName = values[0] ?? null;
        break;
      case "--plugin-dir":
        if (values[0]) pluginDirs.push(values[0]);
        break;
      case "--mcp-config":
        mcpConfig = true;
        break;
    }

    if (!CARRIES_NO_CONTEXT.has(flag) && !CLASSIFIED_INJECTIONS.has(flag)) {
      unclassified.push({
        what: `whatever ${flag} carries`,
        via: flag,
        fate: "unclassified",
        note:
          "This function parses it and has not decided whether it injects anything. Give it a row, or name it in `CARRIES_NO_CONTEXT`.",
      });
    }
  }

  if (appendedPrompt !== null) {
    rows.push({
      what: `the appended system prompt (${appendedPrompt.length} characters)`,
      via: "--append-system-prompt",
      fate: "survives",
      note: "System prompt and output style — unchanged; not part of message history.",
    });
  }

  if (agentDefinition) {
    rows.push({
      what: agentName
        ? `the definition of the agent this run is, "${agentName}"`
        : "the definition of the agent this run is",
      via: "--agents",
      fate: "survives",
      note: "Same row: it becomes the session's system prompt, which is not part of message history.",
    });
  }

  if (mcpConfig) {
    // The path on the argv carries nothing; what it causes is a tool list, and
    // a tool list is in the request rather than in message history — the same
    // place the appended prompt sits and for the same reason it survives. The
    // *results* of calling one are message history and are not this row: they
    // are indistinguishable from any other tool's output once they are in the
    // conversation, which is what the `-p` row already says about everything a
    // summariser rewrites.
    rows.push({
      what: "the definitions of the taskboard tools this run was given",
      via: "--mcp-config",
      fate: "survives",
      note: "Tool definitions — unchanged; sent with every request rather than being part of message history.",
    });
  }

  for (const dir of pluginDirs) {
    rows.push({
      what: `skill bodies from ${dir}`,
      via: "--plugin-dir",
      fate: "reinjected",
      note:
        "Invoked skill bodies — re-injected, capped at 5,000 tokens per skill and 25,000 in total, oldest dropped first, and a truncated body keeps the start of the file.",
    });
    rows.push({
      what: `the listing that told this cycle those skills exist (${dir})`,
      via: "--plugin-dir",
      fate: "lost",
      note:
        "The skill listing itself is not re-injected. A cycle that had not yet invoked a skill loses the entry saying it is there.",
    });
  }

  if (prompt !== null) {
    rows.push({
      what: `this work cycle's prompt (${prompt.length} characters), and any ending contract inside it`,
      via: "-p",
      fate: "unknown",
      note:
        "No row in the table. Message history is the thing a compaction rewrites, so what is left of it is whatever the summariser kept.",
    });
  }

  return [...unclassified, ...rows];
}

/**
 * One log line for a compaction, and the sentence that keeps it honest.
 *
 * The honesty is the point of the function rather than a caveat on it. The
 * classification above is a vendor table with no measurement behind it, pinned
 * to one CLI version, and the record being described says which version
 * actually compacted the conversation. Where those differ — which is every
 * install of this app today, since it pins a later CLI — the notice has to read
 * as a hypothesis, because an operator who takes it as a reading of their own
 * install will trust a row that was never tested here.
 *
 * It states no judgement about the conversation and quotes none of it: what was
 * summarised is between the run and its own agent, and this app does not read
 * it. `preTokens`/`postTokens` are the summariser's accounting of a window and
 * are never a cost — nothing in this notice reaches `runs.spent_usd`, a
 * snapshot or a guard.
 */
export function compactionNotice(
  boundary: CompactionBoundary,
  injections: readonly WindowInjection[],
): string {
  const seconds = (boundary.durationMs / 1000).toFixed(0);
  const trigger = boundary.trigger || "an unnamed trigger";
  const head =
    `Claude Code compacted this run's conversation (${trigger}): ` +
    `${boundary.preTokens.toLocaleString("en-US")} tokens summarised down to ` +
    `${boundary.postTokens.toLocaleString("en-US")}, taking ${seconds}s.`;

  const version = boundary.cliVersion || "an unreported version";
  const basis =
    boundary.cliVersion === SURVIVAL_TABLE_CLI_VERSION
      ? `Anthropic documents the following for CLI ${SURVIVAL_TABLE_CLI_VERSION}, which is the version that compacted this conversation. It is documentation and not a measurement of this install.`
      : `What follows is what Anthropic documents for CLI ${SURVIVAL_TABLE_CLI_VERSION}; this conversation was compacted by ${version}. Nothing here was measured on this install, so read every line as a hypothesis about it.`;

  const lines = injections.map((i) => `  ${i.fate}: ${i.what} (${i.via}) — ${i.note}`);

  return [head, basis, ...lines].join("\n");
}

/* ------------------------------------------------------------------ */
/* What one child may write                                            */
/* ------------------------------------------------------------------ */

/**
 * A write set, or the reason there is not one.
 *
 * Two states rather than a `string[]`, because an overlay that named nothing
 * must not be able to reach an argv looking like a boundary. `10-validation.md`
 * read `if(!n&&!M&&!N&&!D&&!U) return t;` out of the pinned binary: a policy
 * with no network entry, no read or write restriction and no credential entry
 * hands the command back **unwrapped**, and `sandbox.failIfUnavailable` does not
 * catch it — a sandbox nothing was asked of is not one that failed. So a set
 * that resolved to nothing says so as its own state, the same rule
 * `sandboxArrangement`'s `empty` reading takes one door over.
 */
export type SandboxPolicy =
  | { kind: "confined"; allowWrite: string[] }
  | { kind: "unconfined"; reason: string };

/**
 * Which child is being confined, which is the whole of what differs between the
 * three sets.
 *
 * One union and one function rather than three, so the difference between them
 * is an argument a reader can see beside the others rather than a second code
 * path that drifted. There are four kinds of child (`docs/agent/architecture.md`)
 * and three of them spawn a `claude`; `git.ts`'s two spawn git, which reads no
 * settings file and takes no overlay.
 */
export type SandboxScope =
  /** A work cycle, in its own checkout. */
  | { kind: "run"; workDir: string; repoRoot: string | null }
  /** `review.ts`'s one spawn, which serves the reviewer and the resolver. */
  | { kind: "assist"; cwd: string; permissionMode: "plan" | "acceptEdits" }
  /**
   * `chat.ts`'s one spawn, which serves a chat turn and an orchestrator block.
   *
   * `denyRead` is the one thing the other two scopes cannot say: paths a
   * sandboxed `Bash` call may not read. It is the caller's to name because the
   * only path today is the chat's capability directory, and whether it applies
   * depends on a chat group, which is `chat.ts`'s to read: this stays a pure
   * function of its scope. Omitted means nothing is denied, which is also what
   * `chatCapabilityDenyRead` answers where there is no chat group.
   */
  | { kind: "chat"; dirs: readonly string[]; denyRead?: readonly string[] };

/**
 * Characters that make the CLI throw a `sandbox.filesystem` entry away.
 *
 * Glob patterns in that block are **silently dropped on Linux** — `"Skipping
 * glob pattern on Linux/WSL: ${n}"`, filtered out of `allowWrite` and
 * `denyWrite` both (`10-validation.md`). Nothing this app names is written as a
 * pattern, and `settings.isolationCopyGlobs` — `[".env", ".env.*",
 * "!.env.example"]` — never reaches here, because what it copies lands *inside*
 * the checkout that is already named as one literal path. What can still arrive
 * is a folder whose own name carries one of these characters: a literal path to
 * this app, a pattern to the CLI, and gone with a debug log.
 *
 * The entry that goes missing that way is the run's own checkout, so the whole
 * set is refused rather than emitted short — a boundary with a hole in exactly
 * the place the boundary exists for is the more expensive of the two ways this
 * is wrong, and the run still works without an overlay.
 */
const SANDBOX_GLOB_CHARS = /[*?[\]{}!]/;

/**
 * Where a toolchain writes that is neither the checkout nor this app's.
 *
 * A write config of any kind makes the CLI bind `/` read-only and rw-bind only
 * the allow set (`10-validation.md`), so every path a build touches has to be
 * named or the build fails inside a tool call the run loop does not read —
 * `docs/verification.md` names these two by name as the ones the set left out.
 * npm's cache is `$HOME/.npm` and Go's is under `GOPATH`, which the image points
 * at a named volume so it survives a container it is meant to outlive. The XDG
 * cache has no volume and lives in the writable layer, so a rebuild empties it:
 * that costs a re-download, and a directory the sandbox refuses costs the build.
 *
 * Read off the *environment* rather than written as literals, because the uid
 * that owns them is not the one asking: the server runs as root under compose
 * and the children run as `UF_AGENT_UID`, while `HOME` is `/home/node` for both
 * — which is what makes `os.homedir()` the right answer here and would make
 * `/root/.npm` the silent wrong one.
 *
 * Given to the two children that build. The reviewer installs nothing and the
 * chat is told to look rather than work, so neither is handed a cache it would
 * only fill.
 */
const BUILD_CACHE_DIRS = [
  path.join(os.homedir(), ".npm"),
  process.env.GOPATH || path.join(os.homedir(), "go"),
  // The XDG cache, which is where the toolchains that are neither npm nor Go
  // default to — uv, pip, node-gyp, and the clang module cache every `swiftc`
  // has to populate before it compiles anything. Left out, each of those fails
  // on EROFS inside a tool call: measured over this install's `run_events` to
  // 2026-09-27, 20 runs hit it, and a `swiftc` of a two-line file cannot build
  // `SwiftShims`. One entry for the directory rather than one per tool, for
  // the reason `state/` below is one tree: the next tool that caches here is
  // otherwise the next silent failure.
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  // Where every stack's tool keeps its own cache, plugins and config. One
  // entry for the mechanism and not one per stack, which is the reason
  // `state/` is one tree rather than a path each stack chooses. Reading and
  // executing a stack's binaries needs nothing here — the write config binds
  // `/` read-only and read-only is not unreadable — so this is the only path
  // the sandbox has to learn about, and without it a tool pointed at its own
  // cache by `stack.json` fails on a directory it cannot write, inside a tool
  // call nothing here reads.
  STACKS_STATE_DIR,
];

/**
 * The overlay this child gets, on top of a managed policy it cannot weaken.
 *
 * `/etc/claude-code/managed-settings.json` is what enables the sandbox at all —
 * written by `docker-entrypoint.sh` under `UF_SANDBOX=1`, root-owned, and the
 * one policy surface an agent's uid cannot rewrite. This is the per-child half:
 * `--settings` is an honored source for `filesystem.allowWrite` where a
 * repository's own `.claude/settings.json` is ignored for these keys, so the
 * install-wide policy says what nobody may do and this says what *this* child
 * may write.
 *
 * **It is decorative until `~/.claude` stops being agent-writable, and nobody
 * should read it as a boundary before that lands.** `~/.claude/settings.json`
 * is an honored source for `sandbox.filesystem` too and is writable by
 * `UF_AGENT_UID` today (`10-validation.md`, finding 1): a run appends
 * `{"sandbox":{"filesystem":{"allowWrite":["/"]}}}` and the next session — its
 * own and every sibling's — is confined to nothing. Closing it means root-owning
 * the directory itself and handing back the entries the CLI writes, which is a
 * separate piece of work, deliberately after this one because it runs against a
 * bind-mounted host directory the operator also uses and every entry missed
 * shows up as a dashboard of zeros rather than an error. `docs/verification.md`
 * carries it as the dependency it is.
 *
 * **And it confines `Bash` and nothing else**, measured
 * (`docs/agent/security/vault-write-boundary.md`): `Write` and `Edit` wrote
 * where bwrap refused. What holds the file tools to a run's checkout is the
 * CLI's `blockWritesOutsideWorkingDirectories` in the same overlay, which
 * `buildArgs` sets and which reads the working directories rather than this
 * set (`docs/agent/security/file-tool-write-boundary.md`).
 *
 * Pure, and unit-tested on `CLAUDE.md`'s rule: both ways of being wrong are
 * silent. Too narrow fails inside a tool call the run loop does not read, which
 * is a cycle that spends money and writes nothing; too wide is a boundary that
 * is not there, which is the thing this exists to be. Reading what the install
 * is configured with is `currentSandbox()`, and emitting the argv is
 * `sandboxArgs` — both kept out of here so the decision can be asked without a
 * filesystem.
 */
export function sandboxSettings(scope: SandboxScope): SandboxPolicy {
  switch (scope.kind) {
    case "run":
      return writeSet(
        [
          // This cycle's own checkout — the worktree when isolated, the folder
          // the operator picked when not. The path the loop re-proved inside
          // its mount immediately before the spawn, not the row it was read
          // from hours earlier.
          scope.workDir,
          // **And the repository's real git directory, which widens the
          // boundary past this checkout.** A worktree's `.git` is a file
          // holding `gitdir: <repo>/.git/worktrees/<slug>`
          // (`01-constraints.md`), so an isolated run cannot commit — the thing
          // the isolation preamble orders it to do — unless the repository's
          // own `.git` is writable. The set is therefore "this repository", not
          // "this checkout": two runs on one repository can still rewrite each
          // other's refs, and confining the checkout does not confine the
          // branch. Only a per-run clone would, and that is a different
          // proposal. Named as it is rather than pretended narrower.
          scope.repoRoot === null ? null : path.join(scope.repoRoot, ".git"),
          // And the toolchain caches, which are not this run's work and are
          // where a first `npm install` or `go build` writes. Named for the
          // two children that build; the reviewer never installs anything and
          // the chat is told not to.
          ...BUILD_CACHE_DIRS,
        ],
        "a run with no working directory",
      );

    case "assist":
      // Two children through one spawn, and the difference is the mode. The
      // reviewer runs `--permission-mode plan` and has nothing of its own to
      // write, so its set is the transcript directory below and nothing else.
      // Its `Bash` can still redirect a read into that set, an accepted reach
      // (`docs/agent/security/assist-bash-writes.md`). The conflict resolver runs
      // `acceptEdits` and edits conflict markers in a throwaway checkout
      // (`land.ts`), so that checkout is named and the repository's `.git` is
      // deliberately **not**: it is not asked to run git, and the merge commit
      // is made by this server afterwards once the result has been checked —
      // and, for the resolver only, the toolchain caches, since
      // `settings.resolveAllowedTools` is the operator naming a build command
      // for it to run against the merge it wrote.
      return writeSet(
        scope.permissionMode === "plan" ? [] : [scope.cwd, ...BUILD_CACHE_DIRS],
        "an assist with no working directory",
      );

    case "chat":
      // Deliberately much wider, and the reason is not this function's to
      // narrow. The chat already passes `--add-dir` for every mount that exists
      // and runs `--permission-mode bypassPermissions` (`chat.ts`), because an
      // orchestrator has to be able to look at what an operator has before it
      // proposes work against it. What bounds that child is its MCP tool
      // surface, a capability token that dies with the turn and
      // `chatTurnBudgetUSD` — not its filesystem. A write set narrower than its
      // `--add-dir` list would be this app quietly disagreeing with itself, so
      // the same array is handed to both.
      return writeSet(scope.dirs, "a chat turn with no mounts");
  }
}

/**
 * One set, spelled as absolute literal paths and never as anything else.
 *
 * `CLAUDE_CONFIG_DIR` is added here rather than at the three call sites, so that
 * no call site can leave it out. **It is the metering path.** Every window,
 * every meter and every budget guard but one is derived from the transcripts the
 * CLI writes under it (`scanUsage`, `transcripts.ts`), and a write set that
 * forgets it produces a dashboard of zeros rather than an error —
 * `01-constraints.md` names that as the sharpest way to get this wrong, because
 * nothing throws, nothing fails to typecheck and every page still renders.
 *
 * It is also the directory the hole in `sandboxSettings`' note lives in, which
 * is the constraint pointing both ways at once: metering needs it writable by
 * the agent's uid, policy integrity needs the settings file inside it not to be.
 * The resolution is per-entry ownership, and it is not this function's.
 *
 * The temporary directory is here for the same "no call site can leave it out"
 * reason, and it is not this app's path at all — it is the **sandbox's own**.
 * Measured inside a container running a live policy: a sandboxed session
 * creates `cc-socks/` and `srt-mux-<pid>-0.sock` there, plus `claude-<uid>/`
 * for its own state, all owned by the agent's uid. So a child that cannot write
 * it has a `Bash` tool that fails for a reason with nothing to do with what it
 * was asked to do — which is why `scripts/sandbox-probe/probe.sh` names it in
 * all six of its allowlists, and why it is given even to the reviewer, whose
 * set is otherwise empty and which still runs read-only shell under `plan`.
 * (Shell *snapshots* are not the reason: those go to
 * `$CLAUDE_CONFIG_DIR/shell-snapshots`, which is already named.)
 *
 * `os.tmpdir()` rather than the literal, because the child inherits this
 * process's `TMPDIR` and the CLI resolves its own paths the same way: an
 * install that sets one would otherwise have a write set naming a directory
 * nothing uses.
 */
function writeSet(paths: readonly (string | null)[], empty: string): SandboxPolicy {
  const allowWrite: string[] = [];

  for (const candidate of [...paths, CLAUDE_CONFIG_DIR, os.tmpdir()]) {
    if (candidate === null || candidate === "") continue;
    // A relative entry is not a path the CLI can bind either, and this app's
    // own paths are absolute — one arriving here means a caller passed
    // something it had not resolved, which is a set that would confine the
    // wrong tree rather than one that fails.
    if (!path.isAbsolute(candidate)) {
      return { kind: "unconfined", reason: `${candidate} is not an absolute path` };
    }
    if (SANDBOX_GLOB_CHARS.test(candidate)) {
      return {
        kind: "unconfined",
        reason: `${candidate} reads as a glob pattern, which this CLI drops from a write set on Linux`,
      };
    }
    if (!allowWrite.includes(candidate)) allowWrite.push(candidate);
  }

  return allowWrite.length > 0
    ? { kind: "confined", allowWrite }
    : { kind: "unconfined", reason: empty };
}

/**
 * The overlay as argv, or nothing at all.
 *
 * Withheld on two readings, and they are different failures. An `unconfined`
 * policy is a set this app could not spell, and an empty `sandbox.filesystem`
 * would be worse than no flag: it is the short-circuit above, a policy that
 * resolves to nothing and runs every command unwrapped while an operator reads
 * a boot line saying the sandbox is on. A `none` arrangement is an install with
 * no managed policy at all — the stock one, and every install today — where
 * naming paths configures a sandbox that is not enabled. Withholding it there
 * keeps a stock install's argv byte-identical to what it was, which is what
 * confines the risk of this change to the operators who asked for a sandbox.
 *
 * Emitted for every other reading, `unknown` included: a policy file that cannot
 * be read is not evidence that there is no policy, and naming paths against a
 * sandbox that turns out not to exist costs nothing where withholding them from
 * one that does is the boundary going missing.
 *
 * **It never carries `sandbox.enabled`.** Switching a sandbox on belongs to the
 * managed file the entrypoint writes from `UF_SANDBOX`, because the binary
 * rewrites an enabled policy that omits `failIfUnavailable` to `true`
 * (`10-validation.md`, finding 16) — so an `enabled` on this argv would make
 * every `claude` invocation on an install without bubblewrap exit non-zero,
 * fleet-wide, from a flag no operator can edit. This names paths and nothing
 * else.
 *
 * JSON on the argv rather than a file: `--settings` takes `<file-or-json>`, a
 * file would be a per-child lifecycle to write, chown and remove for something
 * that carries no secret, and nothing here goes through a shell.
 */
export function sandboxArgs(policy: SandboxPolicy, arrangement: SandboxStateDTO): string[] {
  const overlay = sandboxOverlay(policy, arrangement);
  if (!overlay) return [];
  return ["--settings", JSON.stringify(overlay)];
}

/** The settings overlay `sandboxArgs` writes onto the argv, or null for no flag. */
export interface SandboxOverlay {
  sandbox: {
    filesystem: {
      allowWrite: readonly string[];
      /** Present only when something is denied, so an overlay that denies nothing is byte-identical to one from before this key existed. */
      denyRead?: readonly string[];
    };
  };
}

/**
 * The same overlay as an object, for a caller with settings of its own to put
 * beside it. The pinned CLI keeps only the **last** `--settings` it is given
 * (measured 2026-10-06 on 2.1.280: a `disableAllHooks` followed by a sandbox
 * overlay ran every hook), so a second flag would silently drop the first.
 *
 * `denyRead` rides on the write set rather than standing alone: it is withheld
 * with it, wherever the write set is withheld. That is deliberate. An overlay
 * naming a read restriction and no write set is a different policy from the one
 * `sandboxArgs` documents, and it was not measured, so a chat whose mounts
 * could not be spelled gets no deny rather than a policy nobody has seen run.
 */
export function sandboxOverlay(
  policy: SandboxPolicy,
  arrangement: SandboxStateDTO,
  denyRead: readonly string[] = [],
): SandboxOverlay | null {
  const allowWrite = sandboxWritableRoots(policy, arrangement);
  if (!allowWrite) return null;
  return {
    sandbox: {
      filesystem: denyRead.length > 0 ? { allowWrite, denyRead } : { allowWrite },
    },
  };
}

/**
 * The same two readings as the paths themselves, for a caller that has to spell
 * them in some other CLI's vocabulary.
 *
 * Split out of `sandboxArgs` when a second provider arrived, and the split is
 * where the boundary belongs: *which* paths a cycle may write is this app's
 * decision and is identical for every provider, while the flag that carries them
 * is the provider's. A work cycle's write set now goes through `buildArgs` and
 * `buildCodexArgs` — one emits a `--settings` overlay, the other a repeated
 * `--add-dir` — rather than being appended to a finished argv by the run loop,
 * which is what used to put a Claude-only flag on every Codex spawn.
 *
 * `null` rather than an empty array for "nothing confines this", because the two
 * are opposite instructions: an empty write set is a confinement permitting no
 * writes at all, and every reading withheld above is the *absence* of a
 * confinement. The doc on `sandboxArgs` carries which readings those are and
 * why each is withheld.
 */
export function sandboxWritableRoots(
  policy: SandboxPolicy,
  arrangement: SandboxStateDTO,
): readonly string[] | null {
  if (arrangement === "none") return null;
  if (policy.kind !== "confined") return null;
  return policy.allowWrite;
}

/**
 * What a work cycle's sandboxed `Bash` may not read: every workspace slot,
 * with this run's own checkout read back inside it.
 *
 * **Under a managed sandbox, the sandbox is the only thing between a cycle's
 * `Bash` and the rest of the mount.** The CLI's auto-allow, on by default,
 * approves a command because the sandbox would contain it, before the path
 * checks a stock install applies, and the sandbox binds `/` readable. Measured
 * on 2.1.319 through `createRun` (`docs/agent/security/cycle-bash-reads.md`):
 * an isolated `acceptEdits` cycle's `cat` printed another repository on the
 * mount, a sibling run's worktree and the main checkout's untracked file.
 * Turning the auto-allow off instead would refuse every command no allow rule
 * names and the CLI does not read as read-only, in a `-p` child with nobody to
 * approve it, and that is most of what a cycle runs.
 *
 * So the slots are denied, and `allowRead`, which the CLI ranks above
 * `denyRead`, gives back what the cycle works in: its checkout; an isolated
 * run's repository's `.git`, which git in a linked worktree reads, and never
 * the main checkout, which is where the operator's uncommitted work is; and the
 * vault, which a mount holds and the vault skill searches with `python3` and
 * `grep` through `Bash`. Every slot `WORKSPACE_ROOTS` names is denied,
 * including a switched-off one, which compose still mounts as a second path to
 * the first workspace (`workspaceSlotPaths`). A slot inside what is given back
 * denies nothing and is left out.
 *
 * **An entry given back that holds a path the cycle writes cannot be given
 * back, so its slot is denied sibling by sibling instead.** After the deny's
 * tmpfs the CLI re-binds the write set first and then read-only binds each
 * `allowRead` entry, so one that holds a writable path lands on top of it:
 * measured, a run on a repository's subdirectory given its repository back had
 * its own folder made read-only, and bwrap failed every command on the stub it
 * could not create there. Given its folder alone, its builds would lose the
 * rest of the repository and git would answer "not a git repository". So that
 * slot is not denied at all: every entry of every directory from the slot down
 * to what would have been given back is, except the one leading there, and the
 * entries given back in it are dropped, since nothing above them is denied.
 * That covers a run on a repository's subdirectory and a vault writer whose
 * checkout or `.git` is inside the vault. The listing is `listDirectory`'s, read
 * at spawn; without it, or when it is longer than `SIBLING_DENY_BUDGET`, the
 * boundary is withheld, which is the reach every cycle had before it.
 *
 * A symlink among those entries is not denied, because the CLI denies what a
 * link resolves to: a link to the repository would hide the cycle's own
 * checkout. What it reaches is a sibling denied in its own right, the path
 * kept, or somewhere outside the slots.
 *
 * A path the CLI would read as a glob withholds the boundary too, for
 * `SANDBOX_GLOB_CHARS`' reason: an `allowRead` entry expanded as a pattern
 * hides the cycle's own checkout from it.
 *
 * Pure, for `sandboxSettings`' reason: too wide is a boundary that is not
 * there, too narrow is a build failing inside a tool call the run loop does
 * not read, and both are silent.
 */
export function cycleReadBoundary(o: {
  workspaceRoots: readonly string[];
  /** `sandboxWritableRoots`' answer. Null withholds the boundary with it. */
  writableRoots: readonly string[] | null;
  workDir: string;
  /** The repository an isolated run's checkout was cut from; null for a run in its folder. */
  repoRoot: string | null;
  /** The repository a folder run's folder is in, when git could say. */
  folderRepo: string | null;
  /** The vault, when this cycle carries the vault skill. */
  vaultPath: string | null;
  /** A directory's entries, for a slot denied sibling by sibling. */
  listDirectory?: (dir: string) => readonly MountEntry[];
}): { denyRead: string[]; allowRead: string[] } | null {
  const writable = o.writableRoots;
  if (!writable || writable.length === 0) return null;
  const allowRead = [
    ...new Set([
      o.workDir,
      ...(o.repoRoot !== null ? [path.join(o.repoRoot, ".git")] : o.folderRepo !== null ? [o.folderRepo] : []),
      ...(o.vaultPath !== null ? [o.vaultPath] : []),
    ]),
  ];
  const within = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const denyRead = [...new Set(o.workspaceRoots)].filter(
    (root) => !allowRead.some((dir) => within(root, dir)),
  );
  if (denyRead.length === 0) return null;
  // What the CLI re-binds over a deny's tmpfs is the write set inside it, and
  // it skips an entry read back inside one of those, so only an entry it binds
  // read-only can land on a writable path.
  const rebound = writable.filter((w) => denyRead.some((root) => within(w, root)));
  const boundReadOnly = allowRead.filter((dir) => !rebound.some((w) => within(dir, w)));
  const landsOnWrite = boundReadOnly.filter((dir) => rebound.some((w) => within(w, dir)));
  const boundary =
    landsOnWrite.length === 0
      ? { denyRead, allowRead }
      : o.listDirectory
        ? splitSlots(denyRead, allowRead, landsOnWrite, o.listDirectory)
        : null;
  if (boundary === null) return null;
  if ([...boundary.denyRead, ...boundary.allowRead].some((p) => SANDBOX_GLOB_CHARS.test(p))) return null;
  return boundary;
}

/** What `cycleReadBoundary` reads off a directory entry: `fs.Dirent`'s shape. */
export interface MountEntry {
  name: string;
  isSymbolicLink(): boolean;
}

/**
 * The most the sibling denies may add to the bwrap command line the CLI builds
 * for each `Bash` call, in bytes: each deny is its path and a `--tmpfs`.
 * Measured on 2.1.319, a cycle's profile was 16,190 bytes with none, 103,834
 * with 1,000 denies of 80-byte paths, and with 1,400 it passed 126,975 bytes,
 * where the CLI moves bwrap's arguments into a file read back through
 * `/proc/<pid>/fd`; that failed in the rig, whose `/proc` is not its pid
 * namespace's, and was not driven anywhere else. A quarter of that threshold leaves the rest of the profile
 * room to grow, and bounds the denies under the CLI's 9,000 bwrap arguments.
 */
const SIBLING_DENY_BUDGET = 32 * 1024;
const TMPFS_ARGUMENT_BYTES = "--tmpfs".length + 2;

/**
 * `cycleReadBoundary`'s denies for a slot that holds an entry it cannot give
 * back: each slot holding one is replaced by every entry of each directory
 * on the way down to what it gives back there, less the entries on that way.
 * Null over `SIBLING_DENY_BUDGET`.
 */
function splitSlots(
  denyRead: readonly string[],
  allowRead: readonly string[],
  landsOnWrite: readonly string[],
  listDirectory: (dir: string) => readonly MountEntry[],
): { denyRead: string[]; allowRead: string[] } | null {
  const split = denyRead.filter((root) => landsOnWrite.some((dir) => within(root, dir)));
  const kept = allowRead.filter((dir) => split.some((root) => within(root, dir)));
  const outermost = kept.filter((dir) => !kept.some((other) => other !== dir && within(other, dir)));
  const onTheWay = new Set<string>();
  for (const dir of outermost) {
    const root = split.find((r) => within(r, dir));
    for (let d = path.dirname(dir); root !== undefined && within(root, d); d = path.dirname(d)) {
      onTheWay.add(d);
      if (d === root) break;
    }
  }
  const passed = [...outermost, ...onTheWay];
  const siblings = [...onTheWay]
    .flatMap((dir) =>
      listDirectory(dir)
        .filter((entry) => !entry.isSymbolicLink())
        .map((entry) => path.join(dir, entry.name)),
    )
    .filter((p) => !passed.some((q) => path.relative(p, q) === ""))
    .sort();
  const added = siblings.reduce((bytes, p) => bytes + Buffer.byteLength(p) + TMPFS_ARGUMENT_BYTES, 0);
  if (added > SIBLING_DENY_BUDGET) return null;
  return {
    denyRead: [...denyRead.filter((root) => !split.includes(root)), ...siblings],
    allowRead: allowRead.filter((dir) => !kept.includes(dir)),
  };
}

/**
 * The same run's write set as a Codex cycle's `--add-dir` list, which is not the
 * list Claude Code's overlay takes.
 *
 * **Codex's sandbox has to create three mount points in every root it is given,
 * and one root it cannot create them in fails every command of the cycle.**
 * Recorded in a real cycle's session file (`codex-cli 0.153.4`, 2026-10-07):
 * each writable root carries a read-only `<root>/.git`, `<root>/.agents` and
 * `<root>/.codex` entry with `missing_path_behavior: "skip"`, and bwrap still
 * `mkdir`s each one before the command runs. `STACKS_STATE_DIR` is root-owned
 * 0755 by design (`docker-compose.yml`'s stacks volume: the agents own the
 * per-stack directories inside it and never the directory itself), so every
 * sandboxed command of that cycle died with `bwrap: Can't mkdir
 * /var/lib/uf-stacks/state/.git: Permission denied` — `apply_patch` included,
 * so the cycle could not write a single file. On a root the agent uid can
 * write, the three directories exist only while a command runs and are removed
 * after it, and after a SIGTERM; a SIGKILL leaves them behind, empty.
 *
 * So three kinds of entry are not handed over as they are, and none of the
 * three widens anything:
 *
 * - **`STACKS_STATE_DIR` becomes the stack directories inside it** the agent
 *   uid can write (`agentWritableStackStateDirs`). The agent could never
 *   create anything in the directory itself, so naming its children instead
 *   is the same write set spelled in a way bwrap can build.
 * - **`CLAUDE_CONFIG_DIR` is dropped.** It is in every write set because it is
 *   where Claude Code writes the transcripts this app meters (`writeSet`), and
 *   a Codex cycle writes none. Handed over, it was a write grant to the
 *   operator's own bind-mounted `~/.claude` that nothing used, and every
 *   command flashed `.git`, `.agents` and `.codex` into it.
 * - **The temporary directory is dropped**, because Codex already grants it:
 *   the same session file lists `slash_tmp` and `tmpdir` as write entries of
 *   its own, so naming it again only added a fourth place for the mount points.
 *
 * **Read regardless of whether the install has a managed sandbox**, which is
 * the one place this departs from `sandboxWritableRoots`. That function answers
 * null on an install with no managed policy because Claude Code is then
 * unconfined and naming paths configures nothing; Codex is never unconfined
 * under `workspace-write`, so on that install a null left a Codex cycle able to
 * write its checkout and `/tmp` and nothing else — no npm or Go cache, and on
 * an isolated run not the repository's `.git` it is told to commit into. What
 * this names is the write set `sandboxSettings` defines for every run, so it
 * brings a Codex cycle up to that set and never past it. An `unconfined` policy
 * — a path the CLI would read as a glob — still names nothing extra, and the
 * cycle keeps Codex's own checkout-and-tmp confinement.
 *
 * Pure for `sandboxSettings`' reason: too narrow fails inside a tool call and
 * too wide is a boundary that is not there, and both are silent.
 */
export function codexWritableRoots(
  policy: SandboxPolicy,
  stacksStateDirs: readonly string[],
): string[] {
  if (policy.kind !== "confined") return [];
  const roots: string[] = [];
  const add = (dir: string) => {
    if (!roots.includes(dir)) roots.push(dir);
  };
  for (const root of policy.allowWrite) {
    if (root === CLAUDE_CONFIG_DIR || root === os.tmpdir()) continue;
    if (root === STACKS_STATE_DIR) {
      stacksStateDirs.forEach(add);
      continue;
    }
    add(root);
  }
  return roots;
}

/** The fields of an `fs.Stats` that decide whether a uid may create entries. */
export interface CreatableStats {
  isDirectory(): boolean;
  uid: number;
  gid: number;
  mode: number;
}

/**
 * Whether the agent uid can make a directory inside this one.
 *
 * Asked by a server running as root, where `fs.access` answers for root and so
 * says yes to everything. Owner, then group, then other, as the kernel checks
 * them — the first class that matches is the only one consulted, so an owner
 * without the write bit is refused even where "other" has it. Without privilege
 * separation the children are this process's own uid and any directory will do.
 */
export function agentCanCreateIn(
  stats: CreatableStats,
  agent: { uid?: number; gid?: number },
): boolean {
  if (!stats.isDirectory()) return false;
  if (agent.uid === undefined) return true;
  const bits =
    stats.uid === agent.uid
      ? (stats.mode >> 6) & 0o7
      : stats.gid === agent.gid
        ? (stats.mode >> 3) & 0o7
        : stats.mode & 0o7;
  return (bits & 0o3) === 0o3;
}

/**
 * The stack directories under `STACKS_STATE_DIR` a Codex cycle may be handed.
 *
 * `lstat`, so a link is never followed out of the volume, and dot-entries are
 * skipped: no stack is named with one, and they are where a SIGKILLed sandbox
 * leaves its empty mount points. A stack whose directory the applier failed to
 * hand over is left out rather than allowed to fail every command of the cycle;
 * its tool then fails on its own cache, which is the narrower failure. Stat on
 * this path is trustworthy as root because it is a named volume, not a bind
 * mount a VM layer re-owns per caller.
 */
function agentWritableStackStateDirs(): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(STACKS_STATE_DIR);
  } catch {
    return [];
  }
  const agent = childCredentials();
  const dirs: string[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = path.join(STACKS_STATE_DIR, name);
    try {
      if (agentCanCreateIn(fs.lstatSync(dir), agent)) dirs.push(dir);
    } catch {
      // Gone between the listing and the stat: nothing to hand over.
    }
  }
  return dirs.sort();
}

/** The overlay as an object, for a child spawned right now. */
export function sandboxOverlayFor(scope: SandboxScope): SandboxOverlay | null {
  return sandboxOverlay(
    sandboxSettings(scope),
    currentSandbox().state,
    scope.kind === "chat" ? scope.denyRead : undefined,
  );
}

/**
 * Environment for the spawned agent.
 *
 * The child is a full Claude Code session with tool access, so it can read its
 * own environment and so can anything it runs. Two classes are withheld:
 *
 *   `UF_*`, `ANTHROPIC_ADMIN_KEY` — UsageFoundry's own configuration. The
 *   Admin API key is an organisation-wide credential with no bearing on the
 *   task the agent was given, and `UF_AUTH_TOKEN` is the shared secret
 *   guarding this app. Excluding the whole `UF_` namespace means a future
 *   setting is withheld by default rather than by remembering to add it here.
 *
 *   `OTEL_*`, `CLAUDE_CODE_ENABLE_TELEMETRY` — telemetry routing is this
 *   app's decision, not an inheritance from whoever started the server.
 *   Otherwise an operator's ambient collector silently receives every run.
 *
 *   `DATA_DIR` — where this app's SQLite database lives, and the one exclusion
 *   here that the `UF_` namespace rule above does not cover, because the
 *   variable predates it and the CLI's own tooling reads the same name. An
 *   agent working on UsageFoundry itself routinely starts a dev server to check
 *   its work, and `next dev` runs `instrumentation.ts`, whose four reconcilers
 *   close out every row that says `running` on the grounds that its process
 *   died with the last server. Measured, not reasoned: one `setsid npm run dev`
 *   in a worktree marked three runs failed while their agents carried on
 *   working and billing for another minute, and the rows blamed a restart that
 *   never happened. Withheld, that second server falls back to `./.data`,
 *   writes an empty database of its own, and closes out nothing. `serverLock.ts`
 *   is the same failure guarded from the other side, for the routes this does
 *   not cover — a `.env` in the worktree, an agent that sets it by hand.
 *
 *   `NODE_OPTIONS` — compose sets it to give *this* process a stated heap
 *   ceiling, so that the container's `mem_limit` can be derived from a number
 *   rather than from whatever V8 chose off the host's RAM. The CLI is a Node
 *   program too, so inherited it would silently become every agent's heap
 *   ceiling as well — a figure with no measurement behind it for a process
 *   that holds a whole context window, and one whose failure is a fatal
 *   `heap out of memory` part-way through a billed cycle that the loop then
 *   files as the agent crashing. Withheld, a child keeps the default it has
 *   always had.
 *
 *   `__NEXT_*` — this process is a Next standalone server, and Next hands its
 *   own resolved configuration to the children it spawns through
 *   `__NEXT_PRIVATE_STANDALONE_CONFIG`. Inherited by an agent, `loadConfig()`
 *   returns that JSON verbatim and never reads the repository's own
 *   `next.config.ts`; a JSON round trip cannot carry a function, so
 *   `generateBuildId` is absent and `next build` dies in
 *   `generate-build-id.js` with `TypeError: generate is not a function` — an
 *   error that names nothing an agent could act on, which is why this cost two
 *   runs before it was found. Measured against a scratch Next app with no
 *   `next.config.*` at all, so it is every Next repository an agent is pointed
 *   at rather than one of them. The whole prefix rather than the one name, on
 *   the `UF_` rule above: these are Next's private channel to its own
 *   children, and nothing this app spawns is one of them.
 *
 *   `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`: the Codex CLI's
 *   three credential variables (`proposals/ProviderFallback/14-validation.md`
 *   §1f), which no child this app spawns may take from the environment. A
 *   `CLAUDE_BIN` child has no use for them, and a Codex cycle, the one child
 *   spawned as `CODEX_BIN` through this same function, authenticates from
 *   `$CODEX_HOME/auth.json`, the credential the Codex sign-in panel reports on.
 *   Withheld because a denylist fails open, and this one fails open on a key an
 *   operator may well have set for a sibling tool on the same server — reaching
 *   a session that has `Bash`, where `env` is read-only shell that `acceptEdits`
 *   auto-approves. Found by `proposals/ProviderFallback/13-recommendation.md`,
 *   which recommends *against* the provider switch that would have made these
 *   variables this app's business; the strip stands either way, and closing a
 *   credential shape before one exists is the cheapest this will ever be.
 *   `ANTHROPIC_API_KEY` is deliberately **not** here — it is what a work cycle
 *   bills against, and `claudeAuth.ts`'s copy writes out why.
 *
 *   `GH_TOKEN`, `GITHUB_TOKEN`: the names `agentGitEnv` hands a GitHub
 *   credential out under, withheld here so that it is the only thing that
 *   does. It runs after the strip, as an extra, so the token it chose survives
 *   and one the server merely had does not. Inherited, the operator's two
 *   levers stopped holding — a `UF_GITHUB_TOKENS` entry with an empty token,
 *   and a blank `UF_GITHUB_TOKEN` for the chat — while the run log said
 *   "configured to get none" over a cycle that had both, and the reviewer,
 *   the verify command and this app's own git, which runs repository-controlled
 *   filter drivers, had them too. `gh` documents `GH_TOKEN`, so it is the name
 *   an operator reaches for first; `config.ts` reads `UF_GITHUB_TOKEN` instead
 *   for exactly this reason, and this is what makes that choice hold.
 *
 * One variable is set rather than withheld. `CLAUDE_CODE_HARBOR_KITE=0` turns
 * off the CLI's cross-session messaging, which is on by default and spans the
 * whole container. Without it every session gets `ListAgents` and an inbox at
 * `cc-socks/<pid>.sock`, so any run, chat turn or reviewer can list and
 * message every other one on this uid. That includes a `plan` run asking an
 * `acceptEdits` run to write, a message that keeps a cycle going after it
 * should have ended, and nothing on the receiver's log. With the variable at
 * `0`, `ListAgents` is gone, `SendMessage` refuses peer addresses and keeps
 * working for the run's own sub-agents, and the inbox never opens.
 * `--disallowedTools SendMessage ListAgents` is the wrong lever: it takes
 * sub-agent messaging away and leaves the inbox open. It is set after the
 * extras so no caller can turn it back on, and every copy of this list that
 * spawns `claude` sets it too. `proposals/CrossSessionCommunication/` has the
 * finding, and `docs/verification/` has the measurement against the pin. It
 * is the CLI's internal name, so a pin bump re-checks it there.
 *
 * A second variable is set, by one caller and for one kind of child: a Claude
 * Code work cycle's `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, handed to `childEnv`
 * as an extra by `runIteration`. In `-p` mode the CLI keeps its process alive
 * after the agent ends its turn while a background sub-agent runs, and kills it
 * at ten minutes — which took four sub-agents, 210k–250k tokens each, and a
 * whole cycle of findings with it in run `350ef202`. The value is what is left
 * of the run's `maxDurationMinutes` and `0` (wait without limit) when none is
 * set, so the one guard that does not bind while the CLI sits idle is the one the
 * ceiling carries. It is an extra and not a constant here because it differs per
 * cycle, and it is not on the chat, reviewer or land-gate copies of this list:
 * none of them starts a background sub-agent, and a chat turn's pipe lifetime is
 * a separate problem. `backgroundWork.ts` has the reasoning and which guards
 * bind during the wait; the server's own value for it, if any, is left alone and
 * reported on the run's log.
 *
 * Everything else passes through. The CLI needs PATH, HOME, CLAUDE_CONFIG_DIR,
 * proxy and CA settings, and locale to function at all, so an allowlist would
 * fail in ways that are tedious to diagnose from inside a container.
 *
 * What passes through is `agentEnvironment`'s, not `process.env` itself: the
 * server's environment with the stacks' exports under it and the agents'
 * `PATH` over it. The server's own `PATH` is root's and carries neither the
 * stacks' `bin/` nor the pytools launchers, and the stacks' env is kept out of
 * this process because everything it spawns without dropping the uid is root.
 */
/**
 * Environment variables that change what a run's conversation carries.
 *
 * All seven pass through `childEnv` untouched, and that is deliberate rather
 * than an oversight to fix: the strip list below exists for credentials and for
 * telemetry routing, and an operator who set one of these in their compose file
 * meant it. Stripping them would be this app overruling a configuration
 * decision it does not own.
 *
 * What was wrong was that nothing recorded it. Two installs whose compose files
 * differ by `CLAUDE_CODE_MAX_CONTEXT_TOKENS` run different context regimes, and
 * every page in this app rendered them identically — so a run whose agent
 * compacted at a third of the usual window, or whose `Read` output was capped
 * at a tenth, looked exactly like one that was not. Named on the run's own log
 * for `githubTokenFor`'s reason: nothing else in this app would ever mention
 * it.
 *
 * Not settings keys, and not compose keys. `docs/agent/environment.md` is
 * explicit that compose renders every optional variable as `${VAR:-}`, so
 * seven new keys would render blank on every stock install — and there is
 * nothing for this app to *decide* here, only something to report. A stock
 * install's argv, environment and boot warnings are byte-identical after this.
 *
 * Verified present in the pinned binary by the survey that found them
 * (`git show a74a1bb:"proposals/implemented - ContextControl/18-implementation-sketch.md"`,
 * phase 0a); this app neither sets nor validates them, so a value the CLI
 * rejects is still the CLI's to reject.
 */
export const CONTEXT_SHAPING_ENV = [
  "DISABLE_AUTO_COMPACT",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "BASH_MAX_OUTPUT_LENGTH",
] as const;

/**
 * Which of those are set, and to what.
 *
 * Blank counts as unset, which is the same rule `env()`'s blank-is-the-answer
 * sibling in `config.ts` applies and the reason this cannot become a permanent
 * line on a stock install: compose renders an unset optional variable as the
 * empty string, and an empty string is not an operator naming a ceiling.
 */
export function contextShapingEnv(
  env: Record<string, string | undefined> = process.env,
): { key: string; value: string }[] {
  const set: { key: string; value: string }[] = [];
  for (const key of CONTEXT_SHAPING_ENV) {
    const value = env[key];
    if (value === undefined || value === "") continue;
    set.push({ key, value });
  }
  return set;
}

/**
 * The strip, applied. Every exclusion's reasoning is the block above
 * `CONTEXT_SHAPING_ENV`, which the three copies of this list cite in turn.
 *
 * Exported for the tests that pin the three provider credentials' absence and
 * an inherited GitHub token's, on `telemetryEnv`'s grounds: there is nothing
 * else in this app that would notice if any of them came back.
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...agentEnvironment(), FORCE_COLOR: "0" };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("UF_") ||
      key.startsWith("OTEL_") ||
      key.startsWith("__NEXT_") ||
      key === "ANTHROPIC_ADMIN_KEY" ||
      key === "OPENAI_API_KEY" ||
      key === "CODEX_API_KEY" ||
      key === "CODEX_ACCESS_TOKEN" ||
      key === "GH_TOKEN" ||
      key === "GITHUB_TOKEN" ||
      key === "CLAUDE_CODE_ENABLE_TELEMETRY" ||
      key === "DATA_DIR" ||
      key === "NODE_OPTIONS"
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra, CLAUDE_CODE_HARBOR_KITE: "0" };
}

/**
 * What a cycle's environment adds to keep Claude Code's auto-memory out: for a
 * run started with knowledge off, and for every run while `runAutoMemory` is
 * off, which is the default (`settings.runAutoMemory` says why).
 *
 * Claude Code's auto-memory is the CLI's own and is read from the main
 * checkout's project directory whatever the cwd, so the switch is the CLI's
 * variable rather than anything this app could leave out of a prompt. Exported
 * for its test: a run meant to be the no-knowledge half of a comparison that
 * silently kept its memory would make the comparison measure nothing.
 */
export function knowledgeEnv(knowledge: string | null, runAutoMemory: boolean): Record<string, string> {
  return knowledge === "none" || !runAutoMemory ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {};
}

/**
 * Where a work cycle's Python writes its bytecode: a directory in the checkout's own git directory, the
 * worktree's private `.git/worktrees/<slug>` or a plain checkout's `.git`, as `PYTHONPYCACHEPREFIX`.
 *
 * The `python` stack's standard library ships without `.pyc` files and is root's, so a cycle could cache
 * nothing it compiled and every Python process compiled the standard library again: winnow's suite took 69 s
 * through a cycle's sandboxed `Bash` against 51 s with a writable prefix, at a quarter of the CPU
 * (2026-11-28, `docs/verification/other-providers-local-performance.md`). **Here and nowhere shared**, because
 * a cache another run can write is a place to plant code that this run imports: a git directory is writable by
 * the runs on its own repository and no others (`sandboxSettings`), and those runs can already write its
 * `hooks/`, which git executes. It goes with the slot when `git worktree remove` takes the worktree's git
 * directory, and stays out of `git status` and so out of `git add -A`. None for a folder that is not a git
 * checkout. Exported for its test.
 */
export function pythonCacheEnv(cwd: string): Record<string, string> {
  const dotGit = path.join(cwd, ".git");
  let gitDir: string | null = null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (pointer) gitDir = path.resolve(cwd, pointer[1].trim());
    }
  } catch {
    // No .git at all: a folder that is not a checkout, which has no private place for a cache.
    return {};
  }
  return gitDir ? { PYTHONPYCACHEPREFIX: path.join(gitDir, "uf-pycache") } : {};
}

/**
 * The environment a work cycle is spawned with: `childEnv`'s, turned into a Pi
 * cycle's for a local run (`piCycleEnv`).
 *
 * One function for `runIteration`'s spawn and for the `cycleEnvPins` the run
 * loop puts on a Claude cycle's argv, so the pins name the endpoint the cycle
 * was actually given. `piDeniedEnv` is null for every cycle that is not Pi's,
 * and for a Pi cycle the managed policy's `credentials.envVars` — which nothing
 * but this strip keeps from it.
 */
export function cycleEnv(
  extra: Record<string, string>,
  piDeniedEnv: readonly string[] | null,
): NodeJS.ProcessEnv {
  const env = childEnv(extra);
  return piDeniedEnv !== null ? piCycleEnv(env, piDeniedEnv) : env;
}

/**
 * Does this policy need telemetry to mean what it says?
 *
 * `run_cost` and `run_tokens` are on `LIVE_ENFORCEABLE_CODES`, but the figures
 * they compare against only move when a cycle's `result` event is folded in
 * after it ends. Under live enforcement that made them between-cycles guards
 * wearing a live label: an operator who asked to be stopped mid-cycle at $5 was
 * stopped at $5 plus a whole cycle, which is the bound they chose live
 * enforcement to escape. `telemetrySpendSince` is the only source that reports a
 * single run's spend while it is still spending, so for these policies it is not
 * an optional enrichment — it is the guard's input.
 *
 * The window fractions are not here: those move on every tick already, off a
 * fresh transcript scan, and a run's own turns land in that scan too.
 */
export function needsLiveSpendTelemetry(policy: BudgetPolicy): boolean {
  return (
    policy.enforcement !== "between-cycles" &&
    (policy.maxRunCostUSD !== null || policy.maxRunTokens !== null)
  );
}

/**
 * Telemetry variables for a run, or nothing when the setting is off.
 *
 * `childEnv` strips inherited `OTEL_*`, so these are the only ones that reach
 * the agent — telemetry routing is decided here or not at all. The base URL
 * carries no signal suffix because the CLI appends `/v1/logs` itself.
 *
 * `required` is set for a policy whose spend guards cannot be enforced without
 * it, and overrides the setting. `settings.telemetryForRuns` opts into
 * *reporting* — the dashboard card and the run card — and a run configured to
 * be stopped mid-cycle at a spending limit has separately asked for the one
 * thing that can do the stopping. Refusing such a run instead would be the
 * consistent alternative, but it would refuse a policy that works today; going
 * silently unenforced is the one option ruled out, because a guard that stops
 * guarding when an unrelated toggle is off is the failure `guardCostOf()`
 * exists to prevent for unpriced models. Nothing else changes: the records go
 * to this app's own endpoint, and `/api/usage` still gates its card on the
 * setting.
 *
 * The exporter authenticates with a capability scoped to this one run, never
 * with `UF_AUTH_TOKEN`. It used to carry that one: `childEnv` deletes `UF_*`
 * from the child's environment and this merge put the app's master credential
 * straight back, inside a variable `env` prints, for a Claude Code session with
 * `Bash` — and it opens `POST /api/runs`, `PUT /api/settings`, every other run's
 * diff and the approval route. `ingestTokenFor` mints something that opens one
 * thing instead: writing telemetry for this run. `middleware.ts` therefore
 * exempts the ingest path, and the route authenticates itself — the two go
 * together, exactly as they do for `/api/mcp`.
 *
 * Exported for the test that pins the absence: no value returned here may
 * contain `UF_AUTH_TOKEN`, and there is nothing else in the app that would
 * notice if one did.
 */
export function telemetryEnv(
  runId: string,
  required = false,
): Record<string, string> {
  if (!required && !getSettings().telemetryForRuns) return {};

  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: OTLP_SELF_URL,
    // Well under the default 5s, so a killed iteration loses less of its
    // final batch. It cannot be eliminated: a SIGKILL flushes nothing.
    OTEL_LOGS_EXPORT_INTERVAL: "1000",
    // Stamped onto every record so a captured payload still says which run it
    // claims to be. It is no longer what *decides* that: the ingest route takes
    // the run id off the capability below, so a record naming another run
    // cannot move spend onto it.
    OTEL_RESOURCE_ATTRIBUTES: `uf.run_id=${runId}`,
    // base64url, so no comma or `=` to break this header's own key=value list.
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${ingestTokenFor(runId)}`,
  };
}

/**
 * `telemetryEnv` for one cycle, and nothing for a Codex one.
 *
 * `codex exec` exports nothing this app ingests, and its live figure is its
 * rollout (`codexInFlightSpend`), which never reads `otlp_requests`. So the
 * capability would reach that child for no use but one: posting records of
 * its own, which `parseLogsPayload` bounds but does not refuse. `required` is
 * already false for a Codex run; this also covers `settings.telemetryForRuns`.
 */
export function cycleTelemetryEnv(
  runId: string,
  adapter: CycleAdapter,
  required: boolean,
): Record<string, string> {
  // A Pi cycle exports nothing either, and the capability would reach an agent
  // that can print its environment; `piCycleEnv` strips `OTEL_*` as well.
  return adapter === CODEX_ADAPTER || adapter === PI_ADAPTER ? {} : telemetryEnv(runId, required);
}

/**
 * Answers git's credential request for github.com from `$GH_TOKEN`.
 *
 * A `!`-prefixed helper is a command git runs through a shell, with the
 * operation appended as an argument — hence the `test "$1" = get`, so `store`
 * and `erase` are no-ops rather than errors. The token is read from the
 * environment at call time instead of being baked into the value, so it never
 * appears in `git config --list` output the agent may paste into its own log.
 */
const GITHUB_CREDENTIAL_HELPER =
  `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"; }; f`;

/**
 * GitHub credentials for a work cycle, or nothing when no token is configured.
 *
 * Everything an agent does with GitHub — `gh issue view`, `git push`, opening a
 * pull request — needs a credential the container has no other way to get. The
 * `~/.claude` mount carries Claude's login and nothing else: no `~/.gitconfig`,
 * no `~/.ssh`, no `~/.config/gh`. So without this every one of those commands
 * fails, and it fails *inside* a tool call the run loop never inspects — the
 * cycle ends looking like the agent chose not to push.
 *
 * Three things are set, and each covers a different way that failure arrives:
 *
 *   `GH_TOKEN`/`GITHUB_TOKEN` — what the `gh` CLI reads. Both, because scripts
 *   and actions-derived snippets reach for either.
 *
 *   a credential helper for `https://github.com` — what plain `git` reads.
 *   Registered by *resetting the list first* (an empty value, then ours): a
 *   repository cloned on the host can carry `credential.helper` in its own
 *   config naming a program this image does not have — `osxkeychain` is the
 *   common one — and git consults helpers in configured order.
 *
 *   `url.…insteadOf` — an SSH remote rewritten to HTTPS. This container holds
 *   no key and reaches no agent, so `git@github.com:` can never authenticate
 *   here however the token is set; it is the difference between a repository
 *   cloned over SSH and one cloned over HTTPS, which is exactly the kind of
 *   difference that makes this fail on *some* runs and not others.
 *
 * All of it travels as `GIT_CONFIG_*` rather than being written to a config
 * file: the settings then apply to every git the agent runs, in whatever
 * repository, and disappear with the process instead of outliving the run in a
 * mounted working tree.
 *
 * The token is deliberately absent from `reviewEnv()` in `review.ts` — it
 * strips the whole `UF_` namespace, and a reviewer that cannot write files has
 * nothing to authenticate. Same for `gitEnv()` in `git.ts`: hooks are off there
 * and `core.fsmonitor` is cleared, but a `.gitattributes` driver is still
 * repository-controlled code in a child this app never reads the output of,
 * and almost none of what this app runs git for touches the network — the
 * calls that do (Deliver's push, and `projects.ts`' `ls-remote`, push and
 * fetch, all on a person's press) are each handed the token back for that
 * call alone. That withholding
 * is by namespace rather than by remembering, so a *second* credential shape is
 * covered by it with no change: `UF_GITHUB_TOKENS` leaves those children the
 * same way `UF_GITHUB_TOKEN` does. The two names the token is handed out
 * under, `GH_TOKEN` and `GITHUB_TOKEN`, are the exception and are stripped by
 * name from every builder, so one the server inherited reaches nothing and a
 * child holds a GitHub credential only when this block put it there.
 *
 * *Which* token is decided by `selectGithubToken` in `config.ts`, off the
 * folder the child is working in, and it is decided by the caller rather than
 * here: this function's `credential.https://github.com.helper` answers for
 * github.com as a whole, so how narrow the credential is comes entirely from
 * how narrow the token handed in is. Callers that have a repository pass it;
 * the chat, which roams every mount by design, has none to pass.
 *
 * The block itself is assembled by `agentGitEnv` below, which is where the rule
 * that there may only be one of them per environment is written down. This door
 * is that function with nothing else in the block, which is what every caller of
 * it wants.
 */
export function githubEnv(token: string = GITHUB_TOKEN): Record<string, string> {
  return agentGitEnv(token, null);
}

/**
 * The GitHub half of that block, as pairs.
 *
 * Constant rather than built from the token because none of it carries one: the
 * helper reads `$GH_TOKEN` at call time for the reason above it.
 */
const GITHUB_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["credential.https://github.com.helper", ""],
  ["credential.https://github.com.helper", GITHUB_CREDENTIAL_HELPER],
  ["url.https://github.com/.insteadOf", "git@github.com:"],
  ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
];

/**
 * Pairs, numbered the one way git will read them.
 *
 * Every index below the count must carry both halves, and the count must be
 * exactly the number of pairs — git discards the entire block otherwise, with no
 * warning and no non-zero exit. So the numbering happens once, here, rather than
 * at each contributor.
 */
function gitConfigEnv(
  pairs: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * Everything git-shaped a spawned agent is handed, in a single block.
 *
 * **One block, because git only reads one.** `GIT_CONFIG_COUNT` says how many
 * `GIT_CONFIG_KEY_n`/`VALUE_n` pairs follow, numbered from zero, so two
 * contributors spread into the same environment do not merge: the second
 * overwrites the count and the low indices, and the first's remaining pairs sit
 * past the count where git never looks. The credentials would go silently
 * missing, which is precisely the unauthenticated container `githubEnv` exists
 * to fix. Both contributors therefore hand over *pairs* and this is the only
 * place that numbers them.
 *
 * **`core.excludesFile` is the second contributor**, and what it is for is in
 * `sandboxMountPoints.ts` beside the list it names: while a sandboxed tool call
 * is live the eleven bind targets at the root of the checkout are character
 * devices, and `git add -A` — which every run is told to reach for — dies on the
 * first of them. Handed to the child rather than written down, because the two
 * places a rule like this would ordinarily go are a tracked file this app must
 * not edit and a file the operator's own checkout shares.
 *
 * **What this costs the child is stated rather than absorbed.** A `GIT_CONFIG_*`
 * block is the highest-precedence configuration git has: it beats the
 * repository's `.git/config`, the operator's `~/.gitconfig` and the image's own
 * `--system` settings. A child that runs `git config --global core.excludesFile
 * …` will write the file and then not be read from it, and a child that exports
 * its own `GIT_CONFIG_COUNT` for one command replaces this whole block and wins,
 * which is the escape hatch. Neither is new — a work cycle with a GitHub token
 * has carried a block since `githubEnv`, and this only adds a key to it.
 *
 * **It overrides `core.excludesFile` and deliberately does not carry the
 * operator's own forward.** In the container this app ships there is none to
 * carry: `githubEnv`'s own reason for existing is that the `~/.claude` mount
 * brings no `~/.gitconfig`, there is no `~/.config/git/ignore` either, and the
 * image's git configuration is `--system` and names `user.*` and `safe.directory`
 * and nothing else. The case where an operator may have one is `npm run dev` on
 * a host, and inlining a copy of it would mean re-deriving git's own precedence —
 * system, global, `$XDG_CONFIG_HOME/git/ignore`, and a repository's local config
 * — at every spawn and then holding a snapshot that goes stale while the run
 * lasts. Getting *that* wrong is silent: a name quietly stops being ignored.
 * Getting it wrong the way this does is loud: a file the operator ignores
 * globally turns up as untracked in the checkout they review and in the run's own
 * diff.
 *
 * `excludesFile` is null where there is nothing to hand over — `githubEnv`'s
 * callers, and the excludes file's own failure to be written. No token and no
 * file is an empty environment, exactly as before.
 *
 * `extra` is a third contributor's pairs, put first: the chat's, which pins
 * the git settings a repository's `.git/config` can point at a command
 * (`CHAT_GIT_CONFIG` in `chat.ts`). First because git applies the pairs in
 * order and one of them, an empty `credential.helper`, empties the helper
 * list: after the GitHub pairs it took the GitHub helper away too (measured,
 * git 2.39).
 */
export function agentGitEnv(
  token: string,
  excludesFile: string | null,
  extra: ReadonlyArray<readonly [string, string]> = [],
): Record<string, string> {
  const pairs: Array<readonly [string, string]> = [...extra];
  if (token) pairs.push(...GITHUB_GIT_CONFIG);
  if (excludesFile) pairs.push(["core.excludesFile", excludesFile]);
  if (pairs.length === 0) return {};

  return {
    ...(token
      ? {
          GH_TOKEN: token,
          GITHUB_TOKEN: token,
          // A wrong or expired token should end the command, not the cycle: with
          // a helper installed nothing should prompt, and a git that decides to
          // ask anyway has no stdin to ask on and would sit there until the run's
          // own duration limit stopped it.
          GIT_TERMINAL_PROMPT: "0",
        }
      : {}),
    ...gitConfigEnv(pairs),
  };
}

/**
 * Signal a child and everything it started.
 *
 * Falls back to signalling the process alone when the group is unavailable —
 * `detached` turned off, Windows, or a group that has already gone (ESRCH).
 *
 * Exported for the review spawn in `review.ts`, which is `detached` for the
 * same reason the agent is: what actually has to die is whatever the child
 * started, not the CLI wrapper around it.
 */
export function signalTree(
  child: { pid?: number; kill: (sig: NodeJS.Signals) => boolean },
  sig: NodeJS.Signals,
): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      /* not a group leader, or already reaped — fall through */
    }
  }
  try {
    child.kill(sig);
  } catch {
    /* already gone */
  }
}

/**
 * Every directory this argv grants the child beyond its working one.
 *
 * Read off the argv rather than passed in, so that a flag added to
 * `buildArgs` reaches this without a second call site having to remember: what
 * the sandbox neutralises is every tree the session can see. A Claude argv
 * carries none today. The vault used to be one, and since it moved into the
 * overlay's `permissions.additionalDirectories` it gets no mount points from
 * here: measured on 2.1.319, bwrap is handed nothing inside the vault's
 * `.claude/` under either spelling, only `/dev/null` over a writer's
 * `<vault>/.mcp.json`, which the writer's own write set lets bwrap create.
 */
function addDirsIn(args: readonly string[]): string[] {
  const dirs: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "--add-dir") dirs.push(args[i + 1]!);
  }
  return dirs;
}

/**
 * Where a cycle is told to write its last message.
 *
 * Under `CODEX_HOME` rather than under `DATA_DIR`, and that is forced rather
 * than chosen: the child writes it, the child runs under a **dropped** uid, and
 * the file modes that keep an agent out of `/data` would make this an
 * `-o` the CLI could not open. `CODEX_HOME` is the agent uid's own tree — it has
 * to be, since that is where the credential it authenticates with lives.
 *
 * Per run rather than per cycle, so a run leaves one file rather than one per
 * cycle behind it, and it is emptied before every spawn instead of after every
 * read — see `clearLastMessageFile` for why the difference matters.
 */
function lastMessageFileFor(runId: string): string {
  return path.join(CODEX_HOME, "last-message", `${runId}.txt`);
}

/** The `--output-last-message` path on this argv, if it carries one. */
function lastMessageFileIn(args: readonly string[]): string | null {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "--output-last-message") return args[i + 1]!;
  }
  return null;
}

/**
 * Empty the last-message file, and make sure the directory holding it exists.
 *
 * Read off the argv rather than passed in, `addDirsIn`' reason: the flag is the
 * adapter's decision, and a call site that had to remember to pass the path
 * separately is one that can forget. A CLI that was never asked for the file
 * reaches neither branch, so a Claude cycle touches no disk here.
 *
 * Failures are swallowed on purpose and this is the one place in this file where
 * that is right: everything downstream treats an absent file as "the CLI did not
 * write one", which is a real and expected state, and the stream still carries
 * the same text. A cycle refused for a temp file it did not need would be the
 * larger failure.
 *
 * **The directory is handed to the agent uid on every call**, because the server
 * that makes it is root and the CLI that writes into it is not. Made root's
 * 0755, every Codex cycle logged `Failed to write last message file …:
 * Permission denied (os error 13)` and the file was never there to prefer —
 * measured on the first real Codex run, 2026-10-07. Every call rather than only
 * the one that creates it, so a directory an older build left root's is
 * corrected on the next cycle instead of never.
 */
function clearLastMessageFile(args: readonly string[]): void {
  const file = lastMessageFileIn(args);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    // Removed before the chown, which throws on failure: a stale file left
    // behind by a chown that failed would be read as this cycle's last word.
    fs.rmSync(file, { force: true });
    handDirectoryToChild(path.dirname(file));
  } catch {
    // See above: an unwritable path costs the file, never the cycle.
  }
}

/**
 * `chownForChild` for a directory where a root chown must not follow a link:
 * inside the agents' own home, and in a checkout the seed makes one in.
 *
 * `$CODEX_HOME` is the agent uid's, so an agent can replace `last-message` with
 * a symlink to anything, and `chownSync` follows it: the next Codex cycle would
 * have root hand that target to the agent uid. Opened with `O_NOFOLLOW` and
 * re-owned through the descriptor, so a link fails the open instead. A checkout
 * is the branch's, and `seedDirectory`'s link at a component is the same case.
 */
function handDirectoryToChild(dir: string): void {
  const { uid, gid } = childCredentials();
  if (uid === undefined || gid === undefined) return;
  const fd = fs.openSync(
    dir,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    fs.fchownSync(fd, uid, gid);
  } finally {
    fs.closeSync(fd);
  }
}

/** What the CLI wrote there, or empty when it wrote nothing. */
function readLastMessageFile(args: readonly string[]): string {
  const file = lastMessageFileIn(args);
  if (!file) return "";
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* Which agent CLI a work cycle is                                     */
/* ------------------------------------------------------------------ */

/**
 * Claude Code, and the only adapter there is.
 *
 * Frozen because it is read on the hottest path in the loop and nothing may
 * write to it: `parseLine` is called once per line of every cycle's stdout, and
 * a field replaced under a run in flight would change what the *rest* of that
 * cycle's output means without changing anything already recorded.
 *
 * A module constant rather than a `globalThis` key on purpose. `CLAUDE.md`'s
 * rule is about long-lived *mutable* state, which silently stops accumulating
 * when dev re-evaluates the module; this holds nothing that accumulates, so a
 * fresh evaluation produces a value indistinguishable from the one it replaced.
 * That stops being true the moment anything here is cached rather than
 * constructed — see the trap at `orchestrator.ts:373`, and take a new key.
 */
const CLAUDE_ADAPTER: CycleAdapter = Object.freeze({
  bin: CLAUDE_BIN,
  buildArgs,
  parseLine: handleStreamLine,
});

/**
 * Codex, the second adapter, and everything about it that is not Claude Code.
 *
 * Frozen and a module constant for `CLAUDE_ADAPTER`'s reasons, which apply
 * unchanged. What is worth saying here is what the three fields buy: they are
 * the *whole* of the difference between the two providers inside the run loop.
 * The loop below spawns, watches, guards, parks and reconciles without
 * knowing which of these it is holding — with two exceptions: `providerRecordsSpend`,
 * which exists because one of the two cannot say what a cycle cost, and
 * `cycleTelemetryEnv`, which withholds a credential only the other one uses.
 */
const CODEX_ADAPTER: CycleAdapter = Object.freeze({
  bin: CODEX_BIN,
  buildArgs: buildCodexArgs,
  parseLine: handleCodexStreamLine,
});

/**
 * Pi, the third adapter, and every local run's.
 *
 * Its executable is **bubblewrap**, not Pi: `buildPiArgs` puts the sandbox's
 * argv first and Pi's command after it, so the whole Pi process — its
 * in-process file tools, its extensions, every command — is inside the
 * cycle's write set (`piSandboxArgs`). Spawning `PI_BIN` directly would leave
 * only the uid drop between a local cycle and every repository on the mount.
 */
const PI_ADAPTER: CycleAdapter = Object.freeze({
  bin: BWRAP_BIN,
  buildArgs: buildPiArgs,
  parseLine: handlePiStreamLine,
});

/**
 * The adapter this work cycle is spawned through.
 *
 * Called once per cycle, above the refusals that precede the charge and the argv
 * it decides, because that is the one place a run could ever be spawned as
 * something other than Claude Code — and the three fields have to be chosen
 * together for `CycleAdapter`'s reason.
 * Every cycle of every run reaches this, including a resumed one: an adapter
 * chosen once per *run* would be a choice a restart could not reproduce.
 *
 * Read off `runs.provider` and nothing else. A null is a row no door named a
 * provider for — `RunRow.provider` lists them — and it is Claude: the same
 * reading `budget.ts` and the run page's spend take, and the one that keeps
 * every run created before the column spawning exactly what it spawned then.
 *
 * There is no fallback here and there must not be one. A run never changes
 * provider, which is the single assumption that lets `runs.session_id` hold
 * whichever id the run's own CLI issued without a second column and without any
 * cycle having to ask which kind of id it is looking at. A switch on a wall — an
 * exhausted allowance, a refusal — would break that in the one place nothing
 * checks it: the next cycle would hand a Claude session id to `codex exec
 * resume`, which would refuse it, and the run would restart its conversation
 * from nothing while reporting that it had resumed.
 */
export function selectCycleAdapter(provider: RunProviderDTO | null): CycleAdapter {
  if (provider === "codex") return CODEX_ADAPTER;
  if (provider === "local") return PI_ADAPTER;
  return CLAUDE_ADAPTER;
}

/**
 * Whether this provider's cycles report what they cost.
 *
 * Claude Code's `result` event carries `total_cost_usd`, which is money this app
 * did not compute and may therefore record as measured fact. `codex exec`'s
 * `turn.completed` carries token counts and nothing else: no price, no model
 * rate card this app holds, and `docs/agent/architecture.md` forbids summing
 * figures from different populations into one total. So a Codex cycle's spend is
 * **genuinely unknown**, and every place the loop would otherwise treat
 * `costUSD: 0` as a reading has to be told that.
 *
 * A predicate rather than a fourth `CycleAdapter` field, deliberately. The
 * adapter is the three things the *spawn* needs — an executable, an argv, a
 * parser — and cost is not one of them; it is what the accounting after the
 * cycle may believe. Keeping it here also keeps the two readers of it beside
 * each other: the `+=` into `runs.spent_usd`, and `reconcileKilledCycle`, which
 * recovers an estimate by reading Claude's own transcripts and would answer for
 * a Codex run by finding nothing while looking exactly like a run that spent
 * nothing.
 *
 * Delegates rather than repeating the comparison, because the run page has to
 * agree with it: the loop withholding the `+=` and the page formatting the
 * resulting zero as `$0.00` would publish a measurement nobody made, and
 * `metering.md`'s first rule is that unknown must not render as zero. The page
 * is a `"use client"` file and cannot import this module, so the list itself
 * lives in `apiTypes.ts`, which both sides may read.
 */
export function providerRecordsSpend(provider: RunProviderDTO | null): boolean {
  return providerReportsSpend(provider);
}

/**
 * The ending's sentence for a run whose provider reports no cost: its dollars
 * are unknown, and what it says about the tokens depends on whether every cycle
 * reported them.
 *
 * "Its token count is measured" was the whole of it, and it was said of a run
 * whose cycles had been killed before they reported — a Codex cycle's tokens
 * arrive on `turn.completed` and nowhere else. `bankedTokens` is the run's
 * `spent_tokens_est`, which only a Codex cycle that ended without reporting
 * writes, so it also carries the fact across a restart that lost
 * `cutShort`: a later segment's ending still says the count is understated.
 */
export function unmeasuredSpendNotice(
  provider: RunProviderDTO | null,
  cutShort: boolean,
  bankedTokens: number,
): string {
  const dollars =
    provider === "local"
      ? "This run went to a local model, which nothing here has a price for, so its spend is unknown rather than $0."
      : `This run was spawned as ${RUN_PROVIDER_LABEL[provider ?? "claude"]}, which reports no cost, so its spend is unknown rather than $0.`;
  if (!cutShort && bankedTokens <= 0) return `${dollars} Its token count is measured.`;
  if (provider !== "codex") {
    return `${dollars} A work cycle ended before it reported its usage, so its token count is understated.`;
  }
  const counted =
    bankedTokens > 0
      ? `${bankedTokens.toLocaleString()} tokens of it are counted from the thread's session log rather than reported, and a request still running when a cycle ended is not in them.`
      : "None of that cycle's tokens could be read from the thread's session log either.";
  return `${dollars} A work cycle ended before Codex reported its usage, so its token count is understated. ${counted}`;
}

/**
 * Spawn one work cycle.
 *
 * `onSession` fires the moment the stream first names a session, and again if it
 * ever names a different one. The caller needs it before the promise settles:
 * the id is what makes the run resumable, and the events that lose it — a crash,
 * a restart, a kill — are exactly the ones that stop this promise settling at
 * all.
 *
 * `silenceMs` is the cycle's deadline, and it is a **required** argument for
 * `buildArgs`' reason one door over: a caller that could omit it would drop the
 * deadline by omission, and a dropped deadline is invisible until the day a
 * child hangs. See the watchdog below for what it measures and why it is
 * silence rather than wall clock.
 */
export function runIteration(
  runId: string,
  cwd: string,
  args: string[],
  // The adapter that built `args`, and the only thing here that knows what CLI
  // this is. Required and positioned beside the argv rather than defaulted for
  // `silenceMs`' reason two arguments down: a caller that could omit it would
  // read one provider's stdout with another's parser, and every symptom of that
  // is a cycle that reported nothing.
  adapter: CycleAdapter,
  // `spawnCommand(adapter.bin, [])`, resolved by the caller before the cycle is
  // charged: it throws for an executable that did not resolve, and a throw out
  // of this function is a cycle already counted. Required so that a caller
  // cannot put the lookup back below the charge by leaving it out.
  launcher: ReturnType<typeof spawnCommand>,
  telemetryRequired: boolean,
  silenceMs: number,
  onSession: (sessionId: string) => void,
  // Whether `cwd` is a run's slot under `.uf-worktrees`, which the writes made
  // there around the child — the mount points before it, the sweep after it —
  // ask `isSlotDirectory` of first. The caller's containment check is awaits
  // before the spawn and a whole cycle before the sweep, and anything that can
  // write the store can put a link at the slot in either. Required for
  // `silenceMs`' reason: a caller that could omit it would drop the check by
  // omission.
  cwdIsSlot: boolean,
  // Which GitHub credential this cycle gets. `cwd` cannot supply it — an
  // isolated run's cwd is its checkout under `.uf-worktrees`, not the
  // repository the token is about — so the caller resolves it from the
  // repository and hands it over.
  //
  // Defaulted to *none* rather than to the install-wide `GITHUB_TOKEN`, which
  // is `buildArgs`' rule for the run-cost limit read the one way round that
  // survives a default: a call site that says nothing must get the narrowest
  // credential, never the widest. The run loop always passes one.
  githubToken: string = "",
  // Set for a Pi cycle only: the managed policy's denied environment variables,
  // which `cycleEnv` strips with everything `piCycleEnv` strips. Null for
  // every other adapter, and for a call site that says nothing.
  piDeniedEnv: readonly string[] | null = null,
  // What this child's first `result` row is measured from. Display only, so
  // it is defaulted: omitting it measures from zero, which is right for a
  // child that resumed nothing and overstates only the feed for one that did.
  resumedLedger: IterationResult["resumedLedger"] = null,
  // `backgroundWaitCeiling`'s answer for this cycle: the value for the CLI's wait
  // on its background sub-agents. Null leaves the CLI's own 600 seconds, which
  // is what a Codex cycle gets (the variable is Claude Code's) and what a call
  // site that says nothing gets — the old behaviour rather than a guess.
  backgroundWaitMs: string | null = null,
  // Environment a plugin loaded on this cycle's argv reads its settings from —
  // TokenEconomizer's `TE_*` today. Empty for a call site that loads none.
  pluginEnv: Record<string, string> = {},
  // A Codex cycle's own `CODEX_HOME` (`prepareCodexCycleHome`), over the
  // shared one the server's environment names. Empty for a Claude cycle.
  cycleHomeEnv: Record<string, string> = {},
): Promise<IterationResult> {
  return new Promise((resolve) => {
    // Before the spawn and not before the run, because what has to be true is
    // the state of each tree at the moment the child constructs its sandbox.
    // Every tree the child is handed, since the list is applied to the working
    // directory and to each `--add-dir` alike.
    //
    // **Claude Code's sandbox only, and never a Codex cycle's.** The names are
    // the paths that sandbox binds `/dev/null` over; Codex's builds a different
    // three of its own and removes them itself. Run for a Codex cycle — whose
    // whole write set is `--add-dir` — the first real one left twelve empty
    // files and a `.gitignore` in a `.claude/` it created in each of six trees,
    // the operator's own bind-mounted `~/.claude` and `/tmp` among them, and a
    // `/tmp/.claude` makes `/tmp` an ancestor every chat turn then fills.
    //
    // A slot that no longer stands is left out of the list, because the fill
    // refuses a link only at `.claude` and follows one at the slot itself, so
    // through one it would make and re-own a `.claude/` in whatever directory
    // it points at. Only the
    // list: whether the cycle is spawned at all is the run loop's containment
    // check's decision, and this does not revisit it.
    //
    // Nor a Pi cycle's: its sandbox is this app's bubblewrap, which binds no
    // placeholder anywhere, so the fill would only litter the checkout.
    let mountPoints: MountPointResult = { created: [], problems: [] };
    if (adapter !== CODEX_ADAPTER && adapter !== PI_ADAPTER) {
      const slotStands = !cwdIsSlot || isSlotDirectory(cwd);
      if (!slotStands) {
        log(runId, `Sandbox mount points were not created in this cycle's checkout: ${slotGoneReason(cwd)}.`);
      }
      mountPoints = ensureSandboxMountPoints([...(slotStands ? [cwd] : []), ...addDirsIn(args)]);
    }
    if (mountPoints.created.length > 0) {
      // The directories rather than the two dozen paths, which are on the event
      // for anyone who wants them. Said once per tree and then never again,
      // since the second cycle finds everything already there.
      const trees = [...new Set(mountPoints.created.map((p) => path.dirname(p)))];
      log(
        runId,
        `Created ${mountPoints.created.length} mount point(s) in ${trees.join(", ")} ` +
          "so this cycle's tool calls do not fail constructing a sandbox",
        { sandboxMountPoints: mountPoints.created },
      );
    }
    for (const problem of mountPoints.problems) {
      log(runId, `Could not create a sandbox mount point: ${problem}`);
    }

    // The other half of the same sandbox, and the half that cannot be cleaned up
    // afterwards: the eleven paths it binds at the root of the checkout are
    // character devices *while a tool call is live*, and `git add -A` — which
    // this run is told to reach for — refuses to stage one. Rewritten every
    // cycle rather than once per run, so a `/run` cleared under the container or
    // a file somebody deleted comes back rather than being trusted from a spawn
    // that may have been days ago.
    const excludes = ensureSandboxExcludesFile();
    if (excludes.problem) {
      log(
        runId,
        `Could not write the sandbox's git excludes file (${excludes.problem}), so ` +
          "`git add -A` in this checkout will fail on the sandbox's own bind mounts " +
          "while a tool call is running",
      );
    }

    // Before the spawn, never after the read, and that order is the whole point:
    // the CLI does not write this file when its turn fails, so a stale one left
    // by the previous cycle of the same run would be read as this cycle's last
    // word — and this cycle's last word is what ends the run.
    clearLastMessageFile(args);

    // A Pi cycle's commands outlive every signal sent to it, so each process
    // of the cycle carries a mark the sweep in `finish` finds them by
    // (`PI_CYCLE_MARK_ENV`).
    const piMark = adapter === PI_ADAPTER ? piCycleMark() : null;

    // No shell: arguments are passed as an array, so a prompt containing
    // quotes, backticks, or semicolons is inert rather than interpreted.
    const env = cycleEnv(
      {
        ...(piMark === null ? {} : { [PI_CYCLE_MARK_ENV]: piMark }),
        ...cycleTelemetryEnv(runId, adapter, telemetryRequired),
        ...agentGitEnv(githubToken, excludes.path),
        ...(backgroundWaitMs === null ? {} : { [BACKGROUND_WAIT_ENV]: backgroundWaitMs }),
        ...pluginEnv,
        ...cycleHomeEnv,
        ...knowledgeEnv(getRun(runId)?.knowledge ?? null, getSettings().runAutoMemory),
        ...pythonCacheEnv(cwd),
      },
      adapter === PI_ADAPTER ? (piDeniedEnv ?? []) : null,
    );
    const child: AgentProcess = spawn(launcher.command, [...launcher.args, ...args], {
      cwd,
      env,
      // The uid `childEnv`'s strip only means something against: same process,
      // one step down, so `/proc/<server>/environ` and `/data` stop being
      // readable by the thing whose prompt came out of a repository.
      ...childCredentials(),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a kill reaches the builds, test runners and
      // servers the agent started. Those are what actually hold the working
      // tree; a signal aimed at the CLI alone leaves them running and writing
      // into a directory this run is about to resume into or hand off. Windows
      // has no process groups to signal, and `process.kill(-pid)` throws there.
      detached: getSettings().killProcessGroup && process.platform !== "win32",
    });

    // The largest child this container starts, and the one whose death costs
    // least: a cycle rather than every run the server is carrying.
    deprioritiseChildForOom(child.pid);

    procs.set(runId, child);

    /**
     * When this child last showed a sign of life, for the watchdog below.
     *
     * Assignment rather than a call so the two stream handlers stay one line
     * each: this is the hottest path in the loop, and the timer is armed once
     * rather than rescheduled per chunk.
     */
    let lastOutputAt = Date.now();

    const result: IterationResult = {
      exitCode: -1,
      costUSD: 0,
      resumedLedger,
      tokens: 0,
      contextTokens: 0,
      sessionId: null,
      finalText: "",
      isError: false,
      sawResult: false,
      subtype: null,
      resultTurns: null,
      apiError: null,
      errorText: null,
      startupFailureReason: null,
      terminalReason: null,
      apiDurationMs: null,
      stdoutLines: 0,
      stderrTail: "",
      subagentNames: new Map(),
      toolCalls: new Map(),
      unknownEventTypes: new Set(),
    };

    let stdoutBuf = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      lastOutputAt = Date.now();
      stdoutBuf += chunk;
      let nl: number;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          result.stdoutLines += 1;
          adapter.parseLine(runId, line, result, onSession);
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // Before the empty-text return: a child writing whitespace is still a
      // child that is running, and the watchdog asks about the process rather
      // than about the log.
      lastOutputAt = Date.now();
      const text = chunk.trim();
      if (!text) return;
      log(runId, text, { stream: "stderr" });
      // Keep the tail as well as logging it: a refusal the CLI writes only to
      // stderr is otherwise unavailable to the branch that decides whether the
      // run failed or the window is simply full.
      result.stderrTail = `${result.stderrTail}${text}\n`.slice(-STDERR_TAIL_LIMIT);
    });

    child.on("error", (err) => {
      result.isError = true;
      emit({
        runId,
        ts: Date.now(),
        kind: "error",
        payload: {
          message: `Failed to launch ${adapter.bin}: ${err.message}`,
        },
      });
    });

    let settled = false;
    let silenceTimer: NodeJS.Timeout | null = null;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      // Before anything else. `interruptRun` records the interrupt whether or
      // not there is still a child to signal, so a watchdog that fired after
      // the cycle had returned would stop a run whose cycle finished normally.
      if (silenceTimer) clearTimeout(silenceTimer);
      procs.delete(runId);
      if (stdoutBuf.trim()) {
        result.stdoutLines += 1;
        adapter.parseLine(runId, stdoutBuf.trim(), result, onSession);
      }
      // Whatever the child was inside, it is not inside it any more. A cycle
      // killed mid-call never sends the result that would have cleared it, so
      // without this the run page would keep counting up against a tool whose
      // process is gone. **After the residual line above and not before it**:
      // that line is whatever the child had not terminated with a newline, and
      // a heartbeat there would re-open a call nothing would ever close.
      clearToolProgress(runId);
      // The same sweep for the same reason: a killed cycle sends no
      // `task_notification`, and the CLI that would have sent it took its
      // sub-agents with it.
      clearSubagents(runId);
      // Whatever a Pi cycle's commands left running, now that its Pi is gone:
      // on a kill that is every command it had started, since no rung of the
      // ladder reaches one. Started here and awaited where this function
      // settles, because the run's folder is handed on the moment it does.
      const piSweep = piMark === null ? null : killPiCycleLeftovers(piMark);
      result.exitCode = code ?? -1;
      // The last message the CLI wrote, for a CLI that was asked to write one.
      // It outranks whatever the stream reported for the same reason `buildArgs`
      // prefers a flag to a heuristic: this is the CLI's own answer to "what did
      // the agent finish by saying", and `finalText` is what the `DONE` contract
      // and the run's report are read from. Silently ignored when the file is
      // not there, which is the measured shape of a failed turn — Codex does not
      // write it when `turn.failed` — and the stream's last agent message is
      // then what stands.
      const written = readLastMessageFile(args);
      if (written) result.finalText = written;
      // What the sandbox left at the root of the checkout, cleared now that the
      // child which made it is gone. The mirror of `ensureSandboxMountPoints`
      // above and deliberately the other way round: that list is created before
      // the spawn so bwrap does not fail on it, this one is removed after the
      // exit because bwrap succeeds and the empty files it makes outlive the
      // namespace. `sandboxMountPoints.ts` has both lists and the measurement.
      //
      // Asked of the slot again first, because the whole cycle has passed since
      // the last check and the sweep's `lstat` and `unlink` resolve every
      // component but the last: through a link they would delete from wherever
      // it points.
      const slotStands = !cwdIsSlot || isSlotDirectory(cwd);
      if (!slotStands) {
        log(runId, `The files the sandbox left behind were not cleared: ${slotGoneReason(cwd)}.`);
      }
      const swept: SweptMountPoints = slotStands
        ? sweepSandboxTreeRoot(cwd)
        : { removed: [], problems: [] };
      if (swept.removed.length > 0) {
        // Counted rather than named, as above: the paths are on the event for
        // anyone who wants them, and eleven of them is a wall of log.
        log(
          runId,
          `Removed ${swept.removed.length} empty file(s) the sandbox left at the ` +
            `root of ${cwd}, which no agent wrote`,
          { sandboxMountPointsRemoved: swept.removed },
        );
      }
      for (const problem of swept.problems) {
        log(runId, `Could not remove a file the sandbox left behind: ${problem}`);
      }
      if (piSweep === null) {
        resolve(result);
        return;
      }
      const settleAfterSweep = async () => {
        const sweep = await piSweep;
        if (sweep.killed.length > 0) {
          log(
            runId,
            `Stopped ${sweep.killed.length} process${sweep.killed.length === 1 ? "" : "es"} this work cycle's commands left running after Pi exited, so nothing of the cycle is still writing in ${cwd}.`,
            { piCycleLeftovers: sweep.killed },
          );
        }
        if (sweep.problem !== null) {
          log(
            runId,
            `Could not look for processes this work cycle left running (${sweep.problem}), so a command it started may still be writing in ${cwd}.`,
          );
        }
        resolve(result);
      };
      void settleAfterSweep();
    };

    // `close` is preferred because it means stdout has been fully drained, but
    // it waits for every inherited pipe to shut — and the agent's own children
    // hold those. A killed agent that leaves a grandchild behind would never
    // close, and the run would hold its folder until the next restart. `exit`
    // is the guarantee; the grace period is only there to let a normal exit
    // flush its last line through `close`.
    child.on("exit", (code) => {
      setTimeout(() => finish(code), 2_000).unref?.();
    });
    child.on("close", (code) => finish(code));

    /**
     * The deadline, and what "hung" is taken to mean.
     *
     * **Silence, not wall clock.** The clock is the time since the last thing
     * the child printed, and any stdout or stderr chunk resets it. Those are
     * two different guarantees and only this one is safe to apply to every run:
     * a cycle that is still reporting is working, however long it has been at
     * it, and killing one for its *duration* is `maxDurationMinutes` under
     * `enforcement: "live"` — a mode the operator opts into precisely because
     * it costs the in-flight cycle's work and turns its measured cost into an
     * estimate. Deriving this from that limit instead would have made
     * `between-cycles` a live mode without saying so, and `between-cycles` is
     * the default and the only mode whose accounting is exact.
     *
     * What it buys is the case nothing else here notices at all: this promise
     * settles only when the child says so, so a `claude` wedged on a socket
     * read, or an agent's own tool call blocked on a read with no timeout,
     * leaves it pending for the life of the process. The run stays `running`,
     * holding its folder against every other run in that subtree, its checkout
     * slot, and one of `maxConcurrentRuns` — until the container is restarted.
     * Nothing else looks: the live ticker is registered only for the two
     * non-default modes, the sweeper selects `paused` rows, and
     * `reconcileOnBoot` is a restart by definition.
     *
     * It goes through `interruptRun` rather than killing the child here, so
     * there is still exactly one kill path: the `SIGINT`-first ladder gives the
     * cycle its chance to report its own cost, the loop's post-cycle checkpoint
     * picks the interrupt up like any other, and `reconcileKilledCycle`
     * recovers what the cycle spent into `spent_usd_est`. What it deliberately
     * does *not* do is settle this promise itself: the run's folder is handed
     * to whatever is queued behind it the moment this function returns, so
     * resolving while a child might still be writing there would trade a held
     * slot for two agents in one working tree — the one thing the folder claim
     * exists to prevent. The ladder ends in `SIGKILL`, which is the strongest
     * answer there is.
     */
    const onSilence = () => {
      if (settled) return;
      // Re-armed rather than trusted, because output resets `lastOutputAt`
      // without touching the timer — cheap on the hot path, one extra wakeup
      // per busy cycle here.
      const agents = backgroundSubagentCount(runId);
      const allowedMs = quietDeadlineMs(silenceMs, agents);
      const quietFor = Date.now() - lastOutputAt;
      if (quietFor < allowedMs) {
        // Never past `silenceMs`, because the allowance is read now and a
        // sub-agent can end before it is up: the next look is at most one
        // configured deadline away rather than at the end of the longer one.
        armSilence(Math.min(allowedMs - quietFor, silenceMs));
        return;
      }
      const subagentNote =
        allowedMs > silenceMs
          ? ` with ${agents} background sub-agent${agents === 1 ? "" : "s"} running ` +
            `(which print nothing inside one tool call, so this deadline is the ` +
            `default rather than the ${fmtDuration(silenceMs)} configured)`
          : "";
      interruptRun(runId, {
        kind: "deadline",
        reason:
          `No output from ${adapter === CODEX_ADAPTER ? "Codex" : adapter === PI_ADAPTER ? "Pi" : "Claude Code"} for ${fmtDuration(allowedMs)}${subagentNote}, ` +
          `so this work cycle was ended. A cycle that has stopped reporting is not ` +
          `going to finish on its own, and one left running holds this run's folder ` +
          `and its place in the queue until the server restarts.`,
        pause: false,
        at: Date.now(),
      });
    };

    const armSilence = (ms: number) => {
      silenceTimer = setTimeout(onSilence, ms);
      // `unref` for the reason every other timer here has it: a deadline must
      // not be what keeps the process alive.
      silenceTimer.unref?.();
    };

    armSilence(silenceMs);
  });
}

/**
 * What a hook printed on stdout, trimmed, and that parsed when it is a JSON
 * object — the part of a `hook_response` the CLI itself reads.
 *
 * `output` only where a reply carries no `stdout` at all, which the pinned
 * CLI's schema never sends; it is what this read before `stdout` was found to
 * be the part the CLI parses.
 */
function hookStdout(ev: { stdout?: unknown; output?: unknown }): {
  output: string;
  reply: unknown;
} {
  const printed = typeof ev.stdout === "string" ? ev.stdout : ev.output;
  const output = typeof printed === "string" ? printed.trim() : "";
  let reply: unknown = null;
  if (output.startsWith("{")) {
    try {
      reply = JSON.parse(output);
    } catch {
      // Not JSON after all, so it is plain text and the event decides.
    }
  }
  return { output, reply };
}

/**
 * What a hook put into the agent's context, off the `hook_response` the CLI
 * reports it with — or null when it put nothing there.
 *
 * Measured against the pinned CLI rather than read off its docs
 * (`docs/verification/run-lifecycle-hooks-and-endings.md`). Only `stdout`, and
 * only from a hook whose `outcome` is `success`: `output` is stderr and stdout
 * together, in arrival order, and a hook's stderr reached the model only
 * through a refusal (`hookRefusal` reads that), never as context. Which part of
 * that stdout reaches it depends
 * on the event: a JSON object's `hookSpecificOutput.additionalContext` reached
 * it from `PreToolUse` and `PostToolUse` alike, and plain text reached it from
 * `SessionStart` and `UserPromptSubmit` and did **not** from `PostToolUse`. So a
 * JSON reply is read for that one field whatever the event, and plain text
 * counts only for the two events that inject it.
 *
 * Pure and tested because every way of being wrong is silent: a reader of
 * `output` logs a hook's warnings as context, and breaks a JSON reply that has
 * any stderr beside it into text that injects nothing; a reader of plain text
 * alone prints a JSON envelope and misses that it injected anything.
 */
export function hookInjection(ev: {
  hook_event?: unknown;
  stdout?: unknown;
  output?: unknown;
  outcome?: unknown;
}): string | null {
  if (ev.outcome !== undefined && ev.outcome !== "success") return null;
  const { output, reply } = hookStdout(ev);
  if (!output) return null;
  if (isJsonObject(reply)) {
    const specific = reply.hookSpecificOutput;
    const context =
      isJsonObject(specific) && typeof specific.additionalContext === "string"
        ? specific.additionalContext.trim()
        : "";
    return context || null;
  }
  return ev.hook_event === "SessionStart" || ev.hook_event === "UserPromptSubmit"
    ? output
    : null;
}

/** How each event that feeds a refusal back to the model is told in the log. */
const HOOK_REFUSALS = {
  PreToolUse: "refused the tool call",
  PostToolUse: "objected to the tool call after it ran",
  Stop: "refused to let the agent stop",
} as const;

/**
 * A hook that refused something, said in words — or null when it did not, or
 * when the refusal did not reach the model.
 *
 * `hookInjection` reads what a hook added; this reads what it took away, and
 * the two never overlap: a deny is a JSON reply with no `additionalContext`,
 * and an exit-2 hook has `outcome: "error"`. It exists for `readGuard`, whose
 * `PreToolUse` deny was otherwise on the run only as a `system:` row that
 * `describeEvent` drops, so the guard firing was invisible.
 *
 * Measured against the pinned CLI, not read off its docs
 * (`docs/verification/run-lifecycle-hooks-and-endings.md`). Three events carry
 * a refusal to the model, each in two spellings: `PreToolUse`, `PostToolUse`
 * and `Stop`, by `{"decision":"block","reason":…}` on stdout with exit 0 — and
 * on `PreToolUse` by `hookSpecificOutput.permissionDecision: "deny"` with its
 * `permissionDecisionReason` — or by exiting 2, whose whole stderr is the
 * reason. Exit 2 is `outcome: "error"` and exit 1 is too, but an exit 1 never
 * reached the model, so `exit_code` is read rather than the outcome alone.
 * `UserPromptSubmit` and `SessionStart` are left out on purpose: a blocked
 * prompt makes no request at all and ends the cycle with the reason as its
 * `result`, and a `SessionStart` exit 2 never reached the model.
 *
 * Stdout is read only from a hook that succeeded, as `hookInjection` does.
 *
 * Pure and tested because every wrong answer is silent: a reader of `outcome`
 * logs an exit 1 as the agent having been told something, and a reader of
 * `permissionDecisionReason` alone misses the `PostToolUse` and `Stop` block.
 */
export function hookRefusal(ev: {
  hook_event?: unknown;
  hook_name?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  output?: unknown;
  outcome?: unknown;
  exit_code?: unknown;
}): string | null {
  const event = ev.hook_event;
  if (event !== "PreToolUse" && event !== "PostToolUse" && event !== "Stop") {
    return null;
  }
  const refused = HOOK_REFUSALS[event];
  const name = String(ev.hook_name ?? event);

  if (ev.outcome === "error") {
    if (ev.exit_code !== 2) return null;
    const printed = typeof ev.stderr === "string" ? ev.stderr : ev.output;
    const reason = typeof printed === "string" ? printed.trim() : "";
    return reason
      ? `${name} hook exited 2 and ${refused}. The agent was told:\n${cutTo(reason, MAX_HOOK_FIELD_CHARS)}`
      : `${name} hook exited 2 and ${refused}, printing nothing.`;
  }
  if (ev.outcome !== undefined && ev.outcome !== "success") return null;

  const { reply } = hookStdout(ev);
  if (!isJsonObject(reply)) return null;
  const specific = reply.hookSpecificOutput;
  let reason: unknown;
  if (
    event === "PreToolUse" &&
    isJsonObject(specific) &&
    specific.permissionDecision === "deny"
  ) {
    reason = specific.permissionDecisionReason;
  } else if (reply.decision === "block") {
    reason = reply.reason;
  } else {
    return null;
  }
  const said = typeof reason === "string" ? reason.trim() : "";
  return said
    ? `${name} hook ${refused}. The agent was told:\n${cutTo(said, MAX_HOOK_FIELD_CHARS)}`
    : `${name} hook ${refused}, giving no reason.`;
}

/** How much of a refused command is kept. Long enough to name it, not to log it. */
const DENIAL_COMMAND_CHARS = 60;

/**
 * Refused tool calls off a `result` event, as `Tool (what) ×N`, commonest
 * first.
 *
 * The command is part of the label because `tool_name` alone is `Bash` —
 * confirmed on the wire — and "Bash ×7" is the difference between a line an
 * operator acts on and one they scroll past. Grouped, because a refusal
 * repeats: the agent retries and rephrases, and seven near-identical entries
 * are one fact.
 *
 * Pure and tested, because it reads a shape captured from one CLI build and
 * every field of it is optional here: a build that stops sending it, or renames
 * it, must yield an empty list rather than break the cycle that carried it.
 */
export function permissionDenials(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];

  const counts = new Map<string, number>();
  for (const entry of raw) {
    const e = entry as { tool_name?: unknown; tool_input?: unknown } | null;
    const name = String(e?.tool_name ?? "").trim();
    if (!name) continue;

    const command = String(
      (e?.tool_input as { command?: unknown } | null)?.command ?? "",
    )
      .replace(/\s+/g, " ")
      .trim();
    const label = command
      ? `${name} (${command.slice(0, DENIAL_COMMAND_CHARS)}${command.length > DENIAL_COMMAND_CHARS ? "…" : ""})`
      : name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label));
}

/**
 * Which `Task` call a forwarded message belongs to, or null for the main thread.
 *
 * `--forward-subagent-text` marks every delegated message with the id of the
 * `tool_use` block that started it. The SDK's own types put that key on the
 * envelope; the message object is read as a fallback because the whole point of
 * this function is that a shape captured from one build must fail *towards*
 * treating a sub-agent's words as a sub-agent's, and a key that moved would
 * otherwise silently promote them to the main thread's.
 */
function parentToolUseId(
  ev: Record<string, unknown>,
  message: Record<string, unknown> | undefined,
): string | null {
  for (const source of [ev, message]) {
    const raw = source?.parent_tool_use_id;
    if (typeof raw === "string" && raw) return raw;
  }
  return null;
}

/** What a `tool_use` block was, kept so the result answering it can name it. */
export interface ToolCall {
  name: string;
  /** `toolArgs`' one bounded line — the command, the path, the query. */
  command: string;
}

/** A tool call that came back an error, as the run's log records it. */
export interface ToolFailure {
  /** The call's own tool, or `tool` when the call was not seen this cycle. */
  name: string;
  command: string;
  /** What the tool said, flattened and clipped. */
  text: string;
  toolUseId: string;
  /** Present only for a delegated call — see `parentToolUseId`. */
  parentToolUseId?: string;
  subagent?: string;
}

/**
 * How much of a failed tool's output is kept.
 *
 * Enough to name the failure — a `403 … not accessible by personal access
 * token`, a compiler's first error — and not enough to be a log of the output.
 * `run_events` already grows without bound, so a tool result is recorded when
 * it failed and never otherwise.
 */
const TOOL_ERROR_TEXT_CHARS = 600;

/**
 * A `tool_result`'s own text. A string on the wire for most tools and an array
 * of content blocks for the ones that answer with several (a `Task`'s report,
 * anything returning an image beside its text) — both shapes measured against
 * the pin, which is why neither is inferred from the other.
 */
function toolResultText(content: unknown): string {
  const parts = Array.isArray(content) ? content : [content];
  const text = parts
    .map((part) => {
      if (typeof part === "string") return part;
      const block = part as { text?: unknown } | null;
      return typeof block?.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return text.length > TOOL_ERROR_TEXT_CHARS
    ? `${text.slice(0, TOOL_ERROR_TEXT_CHARS - 1)}…`
    : text;
}

/**
 * The failed tool calls carried by one `user` event, matched to the calls that
 * produced them.
 *
 * A tool's *outcome* arrives on a later event than its call, and until this
 * existed the whole of it was dropped: a `git push` that a token does not reach
 * left a `tool` row saying the command was attempted, no record of the 403, and
 * a run that finished `completed`. The operator's evidence was identical to a
 * push that worked.
 *
 * Errors only, deliberately. `run_events` grows without bound and a full tool
 * log would multiply it, where a failure is the line somebody is looking for.
 *
 * Pure, and separated from `handleStreamLine` for `permissionDenials`' reason:
 * it reads a shape captured from one CLI build, every field of it is optional
 * here, and both ways of being wrong are silent — a build that renames
 * `is_error` must go back to recording nothing rather than filing every
 * successful result as a failure.
 */
export function toolResultFailures(
  ev: Record<string, unknown>,
  acc: {
    toolCalls: ReadonlyMap<string, ToolCall>;
    subagentNames: ReadonlyMap<string, string>;
  },
): ToolFailure[] {
  const message = ev.message as
    | (Record<string, unknown> & { content?: unknown })
    | undefined;
  const blocks = Array.isArray(message?.content) ? message.content : [];

  // Off the envelope with the message as a fallback, exactly as a forwarded
  // turn's text is: a sub-agent's failed command must not read as the main
  // thread's, and a key that moved has to fail towards attributing it.
  const parent = parentToolUseId(ev, message);
  const subagent = parent !== null ? acc.subagentNames.get(parent) : undefined;

  const failures: ToolFailure[] = [];
  for (const block of blocks) {
    const b = block as Record<string, unknown> | null;
    // `=== true` rather than truthiness, which is what keeps a renamed or
    // re-typed field quiet: an undefined here is every successful tool result
    // in the cycle, and the log would be nothing else.
    if (b?.type !== "tool_result" || b.is_error !== true) continue;

    const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
    // The call, when it was seen this cycle. A stream this app joined
    // mid-conversation names the tool `tool` rather than dropping the failure:
    // the result text is the half an operator acts on.
    const call = id ? acc.toolCalls.get(id) : undefined;

    failures.push({
      name: call?.name ?? "tool",
      command: call?.command ?? "",
      text: toolResultText(b.content),
      toolUseId: id,
      ...(parent !== null
        ? { parentToolUseId: parent, ...(subagent ? { subagent } : {}) }
        : {}),
    });
  }

  return failures;
}

/**
 * What the cycle has cost after one `result` event, given what it stood at.
 *
 * **The two figures on that one event disagree about what they measure, and
 * this is the half that is cumulative.** `total_cost_usd` is the *session's*
 * running total, so a second `result` from the same child already contains
 * everything the first reported; `usage` beside it is only that stretch's own
 * and is still summed at the call site. Adding both costs charges the first
 * stretch twice, and nothing says so — the run page, the log and the exit code
 * are those of a cycle that went well.
 *
 * One child emits two terminal results whenever a turn ends while a background
 * sub-agent is still running and the same session is woken again when it
 * answers. Measured on run `075f7959`: `$7.025419` and `$9.330155` arrived in
 * the same millisecond, the first equal to the session's cumulative telemetry
 * at the instant that turn ended and the second to its total over all 110
 * requests, and `spent_usd` was stored as their sum — 75% above what the
 * session actually cost, on the figure `maxRunCostUSD` is compared against.
 *
 * Scoped to one child and never to the run, because across children the figure
 * needs a different rule: a `--resume`d child restores the ledger the previous
 * one saved and reports the running total from there, while a child that
 * opened a new session starts again from zero — which a fold across the run
 * would swallow. `cycleSpendOf` is that rule.
 *
 * The larger rather than the last, and a non-positive reading ignored: a
 * running total does not go backwards, so the two agree on every well-formed
 * stream, and where they differ it is because the field was absent, unparseable
 * or zero — which must leave a figure already reported standing rather than
 * erase it.
 */
export function cycleCostAfterResult(prevUSD: number, reported: unknown): number {
  const cost = Number(reported ?? 0);
  if (!Number.isFinite(cost) || cost <= 0) return prevUSD;
  return Math.max(prevUSD, cost);
}

/**
 * What one work cycle adds to `runs.spent_usd`, and the figure the next cycle
 * is measured from.
 *
 * **A resumed cycle reports its session's running total, not its own cost.**
 * `--resume` restores the ledger the previous child saved in the transcript's
 * `cost-state` record, and `total_cost_usd` is read off that ledger — read off
 * the pinned binary and 138 transcripts, not run; see
 * `docs/verification/metering-and-cost-run-spend.md`. Added whole, three $4 cycles stored
 * $24, and every guard built on `spent_usd` — `maxRunCostUSD` before a cycle
 * and on the live tick, `--max-budget-usd`'s remainder, the install limit —
 * stopped the run at half the money it was given.
 *
 * So the increase is banked, on `turnCostOf`'s rules, which the chat already
 * uses for the same figure. The whole figure is banked when:
 * - this cycle resumed nothing: the first cycle, a fresh start, or a pick-up
 *   whose session is gone;
 * - the CLI answered under a session other than the one it was asked for;
 * - there is no earlier figure;
 * - or the total went down, which a restored ledger cannot do.
 *
 * A cycle that reported nothing banks nothing — `reconcileKilledCycle`
 * estimates it into its own column. If it resumed the ledger it was asked for,
 * the old figure stays as the baseline, because that ledger is still the one
 * the next cycle restores. If it opened another ledger, the baseline is
 * cleared, because nobody saw that ledger's total. The CLI saves its ledger at
 * exit, and a child stopped by `SIGINT` still exits that way. The next cycle's
 * increase then includes the stopped cycle, which `spent_usd_est` already
 * holds: the guard's figure over-counts, and a ceiling can afford that
 * direction. Only `SIGKILL` leaves the old ledger standing.
 *
 * Pure and unit-tested because both ways of getting it wrong are silent: too
 * much stops a run short of its limit, too little lets it run past one.
 */
export function cycleSpendOf(o: {
  /** The previous reporting cycle's figure: `runs.session_cost_usd`. */
  sessionCostUSD: number | null;
  /** The session this cycle was spawned to `--resume`, or null for a new one. */
  resumedSessionId: string | null;
  /** The session the stream named, or null if it named none. */
  reportedSessionId: string | null;
  /** `IterationResult.costUSD`: the child's own fold, 0 when it reported none. */
  reportedUSD: number;
}): { costUSD: number; sessionCostUSD: number | null } {
  const continued =
    o.resumedSessionId !== null && o.reportedSessionId === o.resumedSessionId;
  if (o.reportedUSD <= 0) {
    const sameLedger =
      o.resumedSessionId !== null && (o.reportedSessionId === null || continued);
    return { costUSD: 0, sessionCostUSD: sameLedger ? o.sessionCostUSD : null };
  }
  return {
    costUSD: turnCostOf(o.sessionCostUSD, o.reportedUSD, continued),
    // Nothing to measure the next cycle from when the figure came with no id to
    // pin it to — the chat's rule, and the over-count direction: that one cycle
    // is banked whole rather than every later one short.
    sessionCostUSD: o.reportedSessionId === null ? null : o.reportedUSD,
  };
}

/**
 * Distinct `${cli}:${type}` pairs this *process* has already filed an ops event
 * for.
 *
 * A second guard beside `acc.unknownEventTypes`, because the two answer
 * different questions and need different lifetimes. The per-cycle set keeps the
 * run's own log to one line per type, which is what the operator reading *that
 * run* needs. This one keeps `ops_events` to one row per type per boot, which is
 * what the operator who has only noticed that runs look thinner than they used
 * to needs: a dated first sighting they can find without opening every run.
 *
 * Per boot rather than forever, so a restart re-files it — the table is capped
 * at 500 rows and a sighting evicted months later must not read as "this stopped
 * happening". Per cycle would be catastrophic here: `ops_events` is written a
 * handful of times per boot by design, so a renamed high-frequency type would
 * evict every restart and reconciliation record on the box within minutes.
 *
 * `globalThis`-pinned for the reason every long-lived singleton here is, under
 * its own key: module state resets on every request under `next dev`, and a
 * dedupe that forgets is the flood it exists to prevent.
 */
const unknownEventTypesReported = ((globalThis as unknown as {
  __ufUnknownStreamEvents?: Set<string>;
}).__ufUnknownStreamEvents ??= new Set<string>());

/**
 * Say, once, that a CLI sent an event type this build has no branch for.
 *
 * Shared by both parsers rather than written twice, because the whole of what
 * this fixes is that it *was* written once: the Codex parser announced its
 * unknowns and the Claude parser — the one on every run whose `provider` is
 * null, which is every run not created through `POST /api/runs` — dropped them
 * silently. Two copies is how that asymmetry came back a second time.
 *
 * **Never fatal.** An unrecognised type is a provider moving under a pin, and a
 * parser that threw on one would turn a cosmetic rename into every run on the
 * box failing. It is reported and then ignored, exactly as before.
 *
 * Two sinks with two lifetimes, per `unknownEventTypesReported`: the run's log,
 * where the reader of the odd run finds it, and one `ops_events` row per boot,
 * which outlives the run and its 30-day event retention.
 */
function noteUnknownStreamEvent(
  runId: string,
  cli: string,
  type: string,
  ev: Record<string, unknown>,
  acc: IterationResult,
): void {
  if (acc.unknownEventTypes.has(type)) return;
  acc.unknownEventTypes.add(type);

  log(
    runId,
    `This work cycle's CLI sent an event this app does not recognise: ` +
      `"${type}". ${cli}'s event vocabulary has moved, and whatever that ` +
      `event carried — a session id, a cost, a stop reason — is not being ` +
      `read. Reported once per event type per cycle.`,
    { stream: "stdout", raw: ev },
  );

  // The type and the CLI and nothing else. `ops.ts` forbids handing this a
  // payload object, and an unrecognised event's body is the one place a prompt
  // or a folder path could be hiding — it is unparsed by definition.
  const seen = `${cli}:${type}`;
  if (unknownEventTypesReported.has(seen)) return;
  unknownEventTypesReported.add(seen);
  recordOpsEvent("warn", "stream.unknown_event", { cli, type, runId });
}

/* ------------------------------------------------------------------ */
/* What a cycle is still inside                                        */
/* ------------------------------------------------------------------ */

/**
 * Tool calls the running cycle has not come back from, per run.
 *
 * **Held here and never persisted, which is the whole design.** Claude Code
 * restates a running tool every 30 seconds for as long as it runs — measured
 * against 2.1.266, a 95-second `Bash` produced heartbeats at 30, 60 and 90 and
 * then its result — so a twenty-minute build is forty statements of one fact
 * with a 30-day retention on them. `run_events` already carries one
 * high-frequency type this app had to start dropping by name, and the
 * `thinking_tokens` note in `handleStreamLine` has the measurement: 64% of the
 * rows on this install. A row per heartbeat would be that defect with a second
 * cause, in exchange for a fact worth nothing once the tool has answered.
 *
 * It leaves by the bus on a topic of its own rather than through `emit()`,
 * because `emit()` is persist-then-publish and its one subscriber may assume
 * every frame it is handed is a row with an id it can reconnect from.
 * `subscribeToolActivity` is the second door and `toolActivity` is the way a
 * page that joined mid-call learns what is open without waiting up to 30
 * seconds for the next heartbeat.
 *
 * `globalThis`-pinned under its own key, for the reason every long-lived
 * singleton here is: module state resets on every request under `next dev`.
 */
const liveTools = ((globalThis as unknown as {
  __ufLiveToolsV1?: Map<string, Map<string, RunToolActivityDTO>>;
}).__ufLiveToolsV1 ??= new Map<string, Map<string, RunToolActivityDTO>>());

/**
 * One `tool_progress` frame read as "this call is still open".
 *
 * Pure and exported for its test, because every way of getting the arithmetic
 * wrong is silent: a strip that says a build has been running for eleven
 * seconds when it has been running for eleven minutes reads as a healthy cycle,
 * which is the one reading this exists to correct.
 *
 * **The first heartbeat decides `startedAt` and no later one moves it.**
 * `elapsed_time_seconds` is whole seconds measured on the CLI's clock and each
 * frame crosses a pipe, so recomputing the start every 30 seconds would walk
 * the operator's duration backwards and forwards by a second or two forever.
 * What the later frames carry is `seenAt`.
 *
 * Null for a frame with no call to key on, rather than an entry under an empty
 * id — a strip that draws one anonymous row per heartbeat is worse than one
 * that draws nothing.
 */
export function toolProgressReading(
  ev: Record<string, unknown>,
  calls: ReadonlyMap<string, ToolCall>,
  live: ReadonlyMap<string, RunToolActivityDTO>,
  now: number,
): RunToolActivityDTO | null {
  // `parent_tool_use_id` is the running call's own id and `tool_use_id` is the
  // heartbeat's, `<id>-heartbeat-<n>`, minted afresh every 30 seconds. Keying
  // on the second would put one row per half minute on the strip, each of them
  // the same tool. The suffix strip is the fallback for the same reason the
  // parser prefers a flag to a heuristic everywhere else: it is what to do when
  // the field this reads moves, not the first thing to try.
  const parent =
    typeof ev.parent_tool_use_id === "string" ? ev.parent_tool_use_id : "";
  const own = typeof ev.tool_use_id === "string" ? ev.tool_use_id : "";
  const toolUseId = parent || own.replace(/-heartbeat-\d+$/, "");
  if (!toolUseId) return null;

  // The call this cycle already logged, which is where the command comes from:
  // a heartbeat carries a tool's name and never its arguments, and "Bash" alone
  // says less than the log line four screens up already said.
  const call = calls.get(toolUseId);

  // `Number` rather than a `typeof` test, which is the leniency the rest of
  // this parser deliberately refuses elsewhere: there, a coerced value would
  // change what a run is *recorded* as having cost or said. Here the only thing
  // downstream is a duration on a strip, and the two ways of being wrong are
  // not equal — a figure that arrives as a string still dates the call
  // correctly, where refusing it silently loses however long the tool had
  // already been running before this page was told about it.
  const elapsed = Number(ev.elapsed_time_seconds);
  const startedAt =
    live.get(toolUseId)?.startedAt ??
    now - (Number.isFinite(elapsed) && elapsed > 0 ? elapsed * 1_000 : 0);

  // A retry is the CLI waiting on a wall rather than a tool doing work, and it
  // is the one variant of this event that is not simply "still going". Read
  // defensively and dropped whole when either half is missing: half a retry
  // drawn as a retry is a claim about how many attempts are left.
  const r = ev.subagent_retry as Record<string, unknown> | undefined;
  const attempt = Number(r?.attempt);
  const maxRetries = Number(r?.max_retries);
  const retry =
    Number.isFinite(attempt) && Number.isFinite(maxRetries)
      ? { attempt, maxRetries }
      : null;

  return {
    toolUseId,
    // The log's name first. A `Task` call arrives here as `Agent` — the CLI's
    // internal name for that tool — and one page must not have two names for
    // one call. The CLI's word is the fallback for a stream this app joined
    // after the call was made.
    name: call?.name ?? (typeof ev.tool_name === "string" ? ev.tool_name : "tool"),
    command: call?.command || null,
    startedAt,
    seenAt: now,
    retry,
  };
}

/** Record one heartbeat and tell whoever is watching. */
function noteToolProgress(
  runId: string,
  ev: Record<string, unknown>,
  acc: IterationResult,
): void {
  const open = liveTools.get(runId) ?? new Map<string, RunToolActivityDTO>();
  const entry = toolProgressReading(ev, acc.toolCalls, open, Date.now());
  if (entry === null) return;
  open.set(entry.toolUseId, entry);
  liveTools.set(runId, open);
  publishToolActivity(runId);
}

/**
 * Forget the calls that have answered, or all of them when a cycle ends.
 *
 * The cycle-end sweep is not belt and braces: a cycle killed mid-call never
 * sends the result that would clear it, and an entry nothing removes is a strip
 * that says a run which stopped an hour ago is still inside `npm test`.
 */
function clearToolProgress(runId: string, answered?: readonly string[]): void {
  const open = liveTools.get(runId);
  if (open === undefined) return;
  if (answered === undefined) {
    liveTools.delete(runId);
  } else {
    let removed = false;
    for (const id of answered) removed = open.delete(id) || removed;
    if (!removed) return;
    if (open.size === 0) liveTools.delete(runId);
  }
  publishToolActivity(runId);
}

/**
 * Every call a `user` event answers, whether it worked or not.
 *
 * Deliberately not `toolResultFailures`, which is about the half of these that
 * the log records: a successful result is still the end of a call, and reading
 * only the failures would leave every call that worked on the strip until the
 * cycle ended.
 */
function answeredToolUseIds(ev: Record<string, unknown>): string[] {
  const message = ev.message as
    | (Record<string, unknown> & { content?: unknown })
    | undefined;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const ids: string[] = [];
  for (const block of blocks) {
    const b = block as Record<string, unknown> | null;
    if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
      ids.push(b.tool_use_id);
    }
  }
  return ids;
}

/**
 * What this run is inside right now, longest-running first.
 *
 * The order is the point: one strip may carry several calls — the CLI runs up
 * to ten tools at once — and the one an operator is deciding about is the one
 * that has been going longest.
 */
export function toolActivity(runId: string): RunToolActivityDTO[] {
  return [...(liveTools.get(runId)?.values() ?? [])].sort(
    (a, b) => a.startedAt - b.startedAt,
  );
}

/**
 * The live-only half of the run stream, on its own bus topic.
 *
 * The suffix cannot collide with a run's own topic: run ids are UUIDs and carry
 * no colon.
 */
export function subscribeToolActivity(
  runId: string,
  fn: (tools: RunToolActivityDTO[]) => void,
): () => void {
  const topic = `${runId}:tools`;
  bus.on(topic, fn);
  return () => void bus.off(topic, fn);
}

function publishToolActivity(runId: string): void {
  bus.emit(`${runId}:tools`, toolActivity(runId));
}

/**
 * The sub-agents each running cycle has started and not seen end, per run.
 *
 * `liveTools`' design for `liveTools`' reasons — in memory, never a row, on a
 * bus topic of its own, cleared whole by `finish()` — and a separate map rather
 * than more entries in that one, because the two sets answer different
 * questions about different spans: an open call leaves the strip at its
 * `tool_result`, and a background sub-agent's `tool_result` is its launch. The
 * fold and the reasons it is not read off `run_events` are `liveSubagents.ts`'s.
 *
 * Nothing here outlives the cycle that produced it, and nothing has to: in
 * `-p` mode the CLI holds its process open while a background agent runs and
 * kills the lot when it exits, so a sub-agent cannot be running in a cycle
 * whose child is gone.
 *
 * A new `globalThis` key rather than a second shape under `__ufLiveToolsV1`,
 * which a dev hot reload would hand back with the old shape.
 */
const liveSubagents = ((globalThis as unknown as {
  __ufLiveSubagentsV1?: Map<string, SubagentFold>;
}).__ufLiveSubagentsV1 ??= new Map<string, SubagentFold>());

/** Fold one stream line in, and tell whoever is watching if it moved anything. */
function noteSubagentEvent(runId: string, ev: Record<string, unknown>): void {
  const before = liveSubagents.get(runId) ?? NO_SUBAGENTS;
  const after = foldSubagentEvent(before, ev, Date.now());
  if (after === before) return;
  liveSubagents.set(runId, after);
  publishSubagentActivity(runId);
}

/** The cycle is over, and so is everything it had running. */
function clearSubagents(runId: string): void {
  if (!liveSubagents.delete(runId)) return;
  publishSubagentActivity(runId);
}

/** Background sub-agents the CLI has running for this run's cycle, for the silence deadline. */
function backgroundSubagentCount(runId: string): number {
  return backgroundSubagents(liveSubagents.get(runId) ?? NO_SUBAGENTS);
}

/** What `/runs/live` draws for this run's sub-agents right now. */
export function subagentActivity(runId: string): LiveSubagentsDTO {
  return subagentSummary(liveSubagents.get(runId) ?? NO_SUBAGENTS);
}

/** `subscribeToolActivity`'s door for the sub-agent roster. */
export function subscribeSubagentActivity(
  runId: string,
  fn: (subagents: LiveSubagentsDTO) => void,
): () => void {
  const topic = `${runId}:subagents`;
  bus.on(topic, fn);
  return () => void bus.off(topic, fn);
}

function publishSubagentActivity(runId: string): void {
  bus.emit(`${runId}:subagents`, subagentActivity(runId));
}

/** The `type` of a top-level `attachment` event's payload, or undefined when it has none. */
function attachmentSubtype(ev: Record<string, unknown>): unknown {
  const attachment = ev.attachment;
  return typeof attachment === "object" && attachment !== null && "type" in attachment
    ? attachment.type
    : undefined;
}

/**
 * The CLI's sentence off a result's `errors` array, or null when there is none.
 *
 * `errors` is `z.array(z.string())` on the error variants of the result schema
 * (`error_during_execution`, `error_max_turns`, `error_max_budget_usd`,
 * `error_max_structured_output_retries`) and absent on `success`, which carries
 * `result` instead, read out of the 2.1.319 binary. Its description calls it
 * the failure message of a known startup failure, which is the measured
 * refusal of a `--resume` of an unknown id: no `result` string, one entry.
 * More than one entry is unmeasured, so they are joined into one line rather
 * than the first taken and the rest lost, and anything that is not a string is
 * skipped rather than trusted, as a build that moves the field must not break
 * the cycle that carried it.
 */
function resultErrorsSentence(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const messages = raw.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
  );
  return messages.length === 0 ? null : messages.join(" ");
}

/** Interpret one line of Claude Code's `stream-json` output. */
function handleStreamLine(
  runId: string,
  line: string,
  acc: IterationResult,
  onSession: (sessionId: string) => void,
) {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line);
  } catch {
    log(runId, line, { stream: "stdout" });
    return;
  }

  const type = String(ev.type ?? "");

  // The CLI's own word that it refused to start, on a `result`. Read ahead of
  // the session id below because it decides whether that id is one.
  const startupFailureReason =
    type === "result" &&
    typeof ev.startup_failure_reason === "string" &&
    ev.startup_failure_reason !== ""
      ? ev.startup_failure_reason
      : null;

  // Announced on change rather than only latched, so the run's row learns its
  // session id while the cycle is still running. Every event carries the id, so
  // the change guard is what keeps this from being one callback per line; the
  // emptiness guard is load-bearing too, because `nextPrompt` and `--resume`
  // key on *having* a session and an empty string would claim one that is not
  // there.
  //
  // Not on a result that names a startup failure. Measured (2.1.319, a corrupt
  // `.claude.json`): its `session_id` is minted for that result alone — not the
  // id `--resume` was given, and no transcript is written under it. Adopted, it
  // replaces the run's real session on the row, so the pick-up after the
  // operator repairs the file finds no transcript, starts the task over, and
  // the conversation is gone.
  if (
    startupFailureReason === null &&
    typeof ev.session_id === "string" &&
    ev.session_id &&
    ev.session_id !== acc.sessionId
  ) {
    acc.sessionId = ev.session_id;
    onSession(ev.session_id);
  }

  // Ahead of every branch, because four of them return and each carries part
  // of a sub-agent's life: the `tool_use` that opens it, the `tool_result`
  // that ends a foreground one, the heartbeat, and the `system:task_*` events
  // that are the only word that a background one has ended.
  noteSubagentEvent(runId, ev);

  if (type === "assistant") {
    const message = ev.message as
      | (Record<string, unknown> & { content?: unknown[]; model?: unknown })
      | undefined;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    // Claude Code writes provider refusals — not logged in, credit exhausted,
    // usage limit reached — as an assistant turn attributed to `<synthetic>`
    // rather than to a model. Recorded on first sight only: `finalText` is
    // last-write-wins by design, so any later text would otherwise erase the
    // one message that says why the cycle ended.
    const synthetic = message?.model === "<synthetic>";

    // A delegated turn, forwarded by `--forward-subagent-text`. It is a
    // different voice and it is kept apart from the main thread's in all three
    // places that would otherwise absorb it:
    //
    //   `finalText`  — what the `DONE` test is run against, matched per line,
    //                  so a sub-agent reporting "DONE" would end a run whose
    //                  main thread had not finished. It is also the cycle's
    //                  stop reason and its report.
    //   `apiError`   — latched on first sight and never cleared except by the
    //                  CLI's own verdict, so a sub-agent that met a wall would
    //                  park a run whose cycle then completed normally.
    //   `kind`       — its own, so `cycleOutputs` cannot file it as the cycle's
    //                  report and the log can set it as somebody else speaking.
    //                  A report that silently interleaves two voices is worse
    //                  than one that omits the second.
    const parent = parentToolUseId(ev, message);

    // The window this turn was billed against, kept for `startsFresh`. The sum
    // is the whole of what a request carries — fresh input, what was written to
    // cache and what was read back from it — so it is the size of the
    // conversation at that moment rather than any one price band of it. Last
    // one wins: what the next cycle would resume into is the state the last
    // turn left, not the largest the cycle ever reached.
    //
    // Skipped for a forwarded sub-agent turn, whose usage is its own session's
    // and is discarded when it answers, and skipped for a zero, which is what a
    // `<synthetic>` refusal reports and is not a reading of anything.
    if (parent === null) {
      const usage = (message?.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      const window =
        n(usage.input_tokens) +
        n(usage.cache_creation_input_tokens) +
        n(usage.cache_read_input_tokens);
      if (window > 0) acc.contextTokens = window;
    }

    for (const b of blocks as Array<Record<string, unknown>>) {
      if (b.type === "text" && typeof b.text === "string") {
        if (parent !== null) {
          emit({
            runId,
            ts: Date.now(),
            kind: "subagent",
            payload: {
              text: b.text,
              parentToolUseId: parent,
              // The `subagent_type` off the `Task` call that opened it, when
              // that call was seen this cycle. A name is what makes the line
              // readable — "sub-agent" alone says only that it is not the main
              // thread, which the indent already says.
              ...(acc.subagentNames.get(parent)
                ? { name: acc.subagentNames.get(parent) }
                : {}),
            },
          });
          continue;
        }
        acc.finalText = b.text;
        if (synthetic && acc.apiError === null) acc.apiError = b.text;
        emit({
          runId,
          ts: Date.now(),
          kind: "assistant",
          payload: { text: b.text },
        });
      } else if (b.type === "tool_use") {
        // A `Task` call names the sub-agent it is handing work to, and its own
        // block id is what every forwarded message from that sub-agent carries.
        // Recorded so those messages can be labelled; per cycle, because the
        // ids are.
        const id = typeof b.id === "string" ? b.id : "";
        const subagentType = (b.input as { subagent_type?: unknown } | null)
          ?.subagent_type;
        if (id && typeof subagentType === "string" && subagentType) {
          acc.subagentNames.set(id, subagentType);
        }
        // What this call was, for the result that answers it: a `tool_result`
        // carries the id and nothing else, so a failure can only be reported as
        // the command it failed on by something that saw the command.
        if (id) {
          acc.toolCalls.set(id, {
            name: String(b.name ?? "tool"),
            command: toolArgs(b.input),
          });
        }
        // Bounded before it is stored. `b.input` for a `Write` or an `Edit` is
        // the file itself, and the log has only ever rendered one clipped line
        // of it, so the whole of the difference was storage — see
        // `clipToolInput`, which keeps the field that names the call.
        const stored = clipToolInput(b.input);
        emit({
          runId,
          ts: Date.now(),
          kind: "tool",
          payload: {
            name: b.name,
            input: stored.input,
            ...(stored.truncatedFrom !== undefined
              ? { truncatedFrom: stored.truncatedFrom }
              : {}),
            // A tool call a sub-agent made, rather than one the main thread
            // made. Same reasoning as the text above: unattributed, a `Grep`
            // between two of the main thread's lines reads as the main
            // thread's.
            ...(parent !== null
              ? {
                  parentToolUseId: parent,
                  ...(acc.subagentNames.get(parent)
                    ? { subagent: acc.subagentNames.get(parent) }
                    : {}),
                }
              : {}),
          },
        });
      }
      // Everything else — `thinking` above all — is deliberately dropped. The
      // flag forwards a sub-agent's reasoning as well as its text, and a run
      // that delegates twice would bury its own log in somebody else's working
      // out. Named here rather than left to fall through, because a shape that
      // arrives and is silently ignored is indistinguishable from one that
      // never arrived.
    }
    return;
  }

  // Tool output going back up — the main thread's own, and a sub-agent's when
  // `--forward-subagent-text` is on. A *successful* one is dropped by name for
  // the reason `thinking` is: these carry whole file reads and command output,
  // and the log already shows the call that produced them.
  //
  // A failed one is the exception and it is the whole of this branch. It is
  // still not the run's own report and must not be mistaken for one, so it
  // touches none of the three things a forwarded turn is kept out of:
  // `finalText`, which the `DONE` test is matched against per line; `apiError`,
  // which latches on first sight; and the `assistant` kind, which
  // `cycleOutputs` takes the last of as the cycle's report. It has its own
  // kind, like a delegated turn, rather than a flag on `tool`.
  // A tool the CLI has not come back from, restated every 30 seconds for as
  // long as that is true. Held in memory and published live rather than logged
  // — `liveTools` has the measurement and the reason — so this branch writes
  // no row and the feed below gains no line.
  //
  // Named here rather than left to `noteUnknownStreamEvent`, which is what used
  // to answer it: an event whose whole content is "still working" is the one
  // kind of event that must not be filed as a vocabulary the app has lost.
  if (type === "tool_progress") {
    noteToolProgress(runId, ev, acc);
    return;
  }

  // The provider's own reading of the account's two windows. Nothing consumes it
  // since the card that showed it was removed, and the provider emits it on most
  // turns, so it is named here only to keep the fallback below from filing a
  // routine event as a vocabulary this app has lost.
  if (type === "rate_limit_event") return;

  // The CLI's framing of one queued message (`state` is `started`, `completed`
  // or `cancelled` on the pin, with `queued`, `discarded` and `refused` in its
  // schema), written around the `result` it brackets. Measured on 2.1.319 on a
  // `--resume` of a deferred tool call, which is the only cycle that wrote any:
  // a `command_uuid`, a state and the session id, so no cost, no session change
  // and no stop reason that the `result` beside it does not state better. The
  // `refused` and `discarded` states are in the schema and were never seen; a
  // message that was not processed should show as a cycle with no `result`,
  // which `cycleDidNoWork` already reads, but that is inferred and not
  // measured. Stored, it would be a row per frame that `describeEvent` has no
  // line for. Dropped by name, like `rate_limit_event`, rather than left to be
  // filed as a vocabulary the app has lost on every resumed cycle.
  if (type === "command_lifecycle") return;

  // A hook's result a second time. With `--include-hook-events`, which
  // `buildArgs` passes on every cycle, the CLI writes the `system:hook_response`
  // the branch below stores and then yields this top-level event for the same
  // hook, carrying the same `stdout` and `stderr` (measured on 2.1.319, plan e4
  // cycle D4). It is not stored because `clipHookEvent` bounds the printed
  // fields of a hook event's own top level, and these sit under `attachment`: a
  // hook that prints on every call would be kept twice, the second time
  // unclipped. It is not read because the CLI describes `attachment` as an
  // internal union whose wire shape is still pending, while `hookInjection`
  // reads a `hook_response` whose fields were measured.
  //
  // One subtype, by name. Every other `attachment` — an at-mentioned file, a
  // hook that blocked — is unmeasured here and carries content, so it still
  // falls to `noteUnknownStreamEvent` below. A deny list that covered the whole
  // type would lose those silently, the way the `thinking_tokens` note says.
  if (type === "attachment" && attachmentSubtype(ev) === "hook_success") return;

  if (type === "user") {
    // Before the failures and over all of them: a call that answered is a call
    // that is no longer running, and the successful ones are the majority the
    // log deliberately does not record.
    clearToolProgress(runId, answeredToolUseIds(ev));

    for (const failure of toolResultFailures(ev, acc)) {
      emit({
        runId,
        ts: Date.now(),
        kind: "tool_error",
        payload: { ...failure },
      });

      // And, when the words say so, the second statement about the same
      // failure: that a *policy* refused it rather than the work being
      // impossible. Beside the row above and never instead of it — a
      // non-match must leave the tool failure exactly as it was, and a match
      // must not move it somewhere a reader looking for failed calls will not
      // look. The reason is carried verbatim: this recognises text read out of
      // one CLI build and never executed, so what it decided has to be
      // checkable against what the tool actually said.
      const sandbox = sandboxRefusal(failure.text);
      if (sandbox) {
        emit({
          runId,
          ts: Date.now(),
          kind: "sandbox",
          payload: {
            ...sandbox,
            name: failure.name,
            command: failure.command,
            toolUseId: failure.toolUseId,
          },
        });
      }
    }
    return;
  }

  if (type === "result") {
    // Authoritative per-iteration accounting from the CLI itself.
    acc.sawResult = true;
    // Assigned through `cycleCostAfterResult` rather than accumulated, and the
    // `+=` on tokens four lines down is deliberately not the same shape: see
    // that function for why one of these two fields is a session running total
    // and the other is not.
    const before = acc.costUSD;
    acc.costUSD = cycleCostAfterResult(acc.costUSD, ev.total_cost_usd);
    // What this stretch added, for the row below. A second result is measured
    // from this child's own first. The first is measured from the resumed
    // session's last total, on `cycleSpendOf`'s rules, because a `--resume`d
    // child reports its session's running total while `acc` starts at zero —
    // measured from zero, three resumed cycles of $3, $5 and $2 read $3, $8 and
    // $10 on rows a reader adds up.
    const ledger = acc.resumedLedger;
    const cost =
      before > 0
        ? acc.costUSD - before
        : turnCostOf(
            ledger?.costUSD ?? null,
            acc.costUSD,
            ledger !== null && acc.sessionId === ledger.sessionId,
          );

    const usage = (ev.usage ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" ? v : 0);
    acc.tokens +=
      n(usage.input_tokens) +
      n(usage.output_tokens) +
      n(usage.cache_creation_input_tokens) +
      n(usage.cache_read_input_tokens);

    // Recorded before it is judged. `isError` collapses every non-success
    // subtype into one boolean, which is the right shape for the exit-code
    // test and the wrong one for the loop's spend-limit branch — that has to
    // know *which* non-success this was.
    if (typeof ev.subtype === "string" && ev.subtype) acc.subtype = ev.subtype;
    if (ev.subtype && ev.subtype !== "success") acc.isError = true;
    if (startupFailureReason !== null) acc.startupFailureReason = startupFailureReason;
    // Read for `refusedWithoutApiCall`: the reason from the last result, the
    // API time from the largest, so a later refusal cannot hide an earlier
    // stretch that called the API.
    acc.terminalReason =
      typeof ev.terminal_reason === "string" && ev.terminal_reason ? ev.terminal_reason : null;
    if (typeof ev.duration_api_ms === "number" && Number.isFinite(ev.duration_api_ms)) {
      acc.apiDurationMs = Math.max(acc.apiDurationMs ?? 0, ev.duration_api_ms);
    }
    acc.resultTurns = typeof ev.num_turns === "number" ? ev.num_turns : null;
    if (typeof ev.result === "string" && ev.result) acc.finalText = ev.result;
    // The CLI's sentence for a result that says it failed, kept apart from
    // `apiError` (see `errorText`). Read from `is_error` and not from the
    // subtype: the measured refusal of a resume whose deferred tool is gone is
    // `subtype: "success"`, so the branch above filed it as a clean result and
    // the run ended on a bare exit code with the one sentence that says what to
    // change nowhere on the row. Only the text is taken. Whether such a result
    // fails the cycle stays the exit code's to say, which is 1 on every shape
    // measured; an exit-0 `is_error` result is unmeasured, and promoting it to
    // `isError` would change what ends a run on a guess.
    //
    // From `errors` when there is no `result` string, which is the shape of a
    // refused resume (`error_during_execution`, zero turns): the CLI's only
    // account of why sits there, and it was read by nobody.
    if (ev.is_error === true) {
      const said =
        typeof ev.result === "string" && ev.result.trim()
          ? ev.result
          : resultErrorsSentence(ev.errors);
      if (said) acc.errorText = clipCliSentence(said);
    }

    // Second-best source for a refusal, behind the `<synthetic>` message: the
    // CLI summarises the failure here too. `??=` because the summary can be
    // empty or generic where the assistant turn carried the real sentence.
    if (
      ev.subtype &&
      ev.subtype !== "success" &&
      typeof ev.result === "string" &&
      ev.result &&
      acc.apiError === null
    ) {
      acc.apiError = ev.result;
    }

    // A tool call the agent made and nothing could answer.
    //
    // `chat.ts` has read this since it shipped, on the grounds that a chat
    // which quietly could not run `gh` reads as a chat that found no issues.
    // The same argument is stronger here and was learned the expensive way: a
    // run whose every `git commit` was refused reads as a run that decided not
    // to commit, and it takes reading a transcript by hand to tell the two
    // apart. Counted by tool rather than listed, because a refusal repeats —
    // the agent retries, rephrases, and retries again.
    const denials = permissionDenials(ev.permission_denials);
    if (denials.length > 0) {
      log(
        runId,
        `Refused tool calls this cycle: ${denials.join(", ")}. The agent asked ` +
          "and nothing was there to approve, so those calls did not run.",
        { denials },
      );
    }

    emit({
      runId,
      ts: Date.now(),
      kind: "result",
      payload: {
        subtype: ev.subtype,
        // What this result *added*, not the number the CLI printed. The feed
        // renders one of these per stretch and a reader adds them up, so on the
        // two-result cycle `cycleCostAfterResult` describes the raw figure would
        // put the whole session's total on the second row and invite exactly the
        // double-count the field above no longer makes. A resumed cycle's first
        // row is the same double-count across children, which `cost` above
        // measures away.
        costUSD: cost,
        numTurns: ev.num_turns,
        durationMs: ev.duration_ms,
      },
    });
    return;
  }

  if (type === "system") {
    // Dropped by name, and only this one. The CLI emits `thinking_tokens`
    // several times per assistant turn carrying `{estimated_tokens,
    // estimated_tokens_delta, uuid, session_id}` and nothing else — no text, no
    // decision, nothing any reader of this log could act on — and `describeEvent`
    // drops every `system:` line from the feed anyway, so each one was a
    // synchronous SQLite insert and a bus publish for a row nothing would ever
    // read. Measured on this install: 72,307 of 113,073 `run_events` rows (64%)
    // and 16.4 MB of 47 MB of payload in eight days, against 2,898 for the next
    // largest `system` subtype. `eventRetentionDays` is 30, so the steady state
    // is roughly four times that.
    //
    // By name rather than by a shape test, and one subtype rather than a
    // category, because the rest of them do carry information — `init` holds the
    // tool list and the session id, `hook_response` is read four lines below,
    // and `task_progress` is three orders of magnitude rarer. A rule broad
    // enough to cover a future content-free subtype would be broad enough to
    // lose those, silently, the way a deny list fails open.
    //
    // `task_started`, `background_tasks_changed`, `task_updated` and
    // `task_notification` are now the source `runTasks.ts` reduces into the run
    // page's background-task panel, and these rows are the only record of them.
    // That the log feed drops the line is not evidence the row is unread.
    //
    // The hook lifecycle is the other exception, and it is a volume one too.
    // `--include-hook-events` makes the CLI report every hook it runs as a
    // `hook_started` and a `hook_response`, and this install's catch-all
    // `PostToolUse` hook fires on every tool call: two rows per call, against
    // roughly one per call the log holds today, so the median cycle's log would
    // have grown 2.7-fold with rows the feed never draws — rows that also take
    // the live tile's fifty-event tail and the run page's replay budget from
    // the lines that are drawn. What is dropped is a hook that succeeded and
    // printed nothing, and the `hook_started` before every response, which
    // carries nothing its response does not. Anything a hook printed is kept,
    // not only what `hookInjection` reads as context: a `PreToolUse` deny or a
    // `PostToolUse` block is a JSON reply with no `additionalContext` in it,
    // and it is the one record of a guard hook such as `readGuard` firing.
    // Kept clipped (`clipHookEvent`), because `output` repeats `stdout` and
    // `stderr` and a hook that prints on every call stored all of it twice.
    const hookNoise =
      ev.subtype === "hook_started" ||
      ev.subtype === "hook_progress" ||
      (ev.subtype === "hook_response" &&
        ev.outcome === "success" &&
        (typeof ev.output !== "string" || ev.output.trim() === ""));
    if (ev.subtype !== "thinking_tokens" && !hookNoise) {
      emit({
        runId,
        ts: Date.now(),
        kind: "log",
        payload: {
          message: `system:${ev.subtype ?? ""}`,
          raw: String(ev.subtype ?? "").startsWith("hook_") ? clipHookEvent(ev) : ev,
        },
      });
    }

    // A hook that wrote into the session's context, said in words.
    //
    // The event above already carries it, but only inside `raw` behind a
    // message that reads `system:hook_response` — and `describeEvent` drops
    // every `system:`-prefixed line, deliberately, to keep the CLI's own
    // chatter out of the feed. So what a plugin put in front of the agent was
    // on the run's log and invisible on it at the same time. That is the wrong
    // shape for the one kind of opening context this app does not otherwise
    // record: `iteration` holds the prompt, and hook output is the half of what
    // the session opened with that the prompt does not contain.
    //
    // Any event, because a tool hook injects too: `hookInjection` reads what
    // reached the model rather than what the hook printed, so a `PostToolUse`
    // hook that fires on every tool call and prints nothing the agent sees —
    // the case that used to justify naming two events here — still logs
    // nothing.
    if (ev.subtype === "hook_response") {
      const injected = hookInjection(ev);
      if (injected) {
        // Under `MAX_LOG_CHARS`, so this is the only cut and the line does not
        // arrive already shortened for storage and then shortened again.
        log(
          runId,
          `${String(ev.hook_name ?? ev.hook_event)} hook added this to the agent's context:\n${cutTo(injected, MAX_HOOK_FIELD_CHARS)}`,
        );
      }
      // The other half of what a hook can say to the agent: a refusal. Separate
      // from the injection above because the two never come from one reply.
      const refusal = hookRefusal(ev);
      if (refusal) log(runId, refusal);
    }
    return;
  }

  // A type none of the branches above claimed. `assistant`, `user`, `result`,
  // `system`, `tool_progress`, `rate_limit_event`, `command_lifecycle` and a
  // `hook_success` `attachment` are what
  // `--output-format stream-json` was measured to write, so anything here means
  // the pin has moved — and the symptom of missing that is a cycle with no cost,
  // no session id and no stop reason, which every page in this app renders as a
  // cycle that simply had nothing to say.
  noteUnknownStreamEvent(runId, "Claude Code", type, ev, acc);
}

/**
 * One argv word, unquoted the way a POSIX shell would, or null when `s` is not
 * exactly one word.
 *
 * Small on purpose: it reads the quoting `codex exec` writes around a command
 * and nothing more, so anything it is unsure of — a second word, an unclosed
 * quote — is a null, and the caller keeps the text as it was.
 */
function singleShellWord(s: string): string | null {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      out += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i += 1;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
          out += s[i + 1];
          i += 2;
        } else {
          out += s[i];
          i += 1;
        }
      }
      if (i >= s.length) return null;
      i += 1;
    } else if (c === "\\") {
      if (i + 1 >= s.length) return null;
      out += s[i + 1];
      i += 2;
    } else if (/\s/.test(c)) {
      return null;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/**
 * The command a Codex `command_execution` ran, without the shell around it.
 *
 * The pinned CLI reports every command as `/bin/bash -lc <one quoted word>` —
 * `/bin/bash -lc ls` and `/bin/bash -lc 'cat does-not-exist.txt'`, measured —
 * and stored that way every Codex command would open with the same twelve
 * characters on the log, and `toolInventory`'s count of how often a stack's
 * tools are invoked would read `/bin/bash` as the command each time and count
 * none of them. A wrapper it cannot read cleanly is kept as it was: a command
 * that reads oddly is better than one that vanished.
 */
export function unwrapCodexShell(command: string): string {
  const m = /^(?:\/usr)?(?:\/bin\/)?(?:bash|sh|zsh) -l?c (.+)$/s.exec(command.trim());
  if (!m) return command.trim();
  return singleShellWord(m[1]) ?? m[1];
}

/** A tool call a Codex item stands for, in the Claude log's vocabulary. */
export interface CodexToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** What one Codex item says, read the way the Claude stream's tool events are. */
export type CodexItemReading =
  | {
      kind: "tool";
      calls: CodexToolCall[];
      /** Set only on a completed item that did not succeed. */
      failure: Omit<ToolFailure, "toolUseId"> | null;
    }
  // Known, with nothing for the log: a reasoning item, which the Claude
  // parser's `thinking` rule drops by name, or an item that names no type.
  | { kind: "ignored" }
  // A type this build has no reading for.
  | { kind: "unknown" };

/**
 * Read one Codex item as the `tool` and `tool_error` events a Claude cycle's
 * log carries. Pure, and under test.
 *
 * **One vocabulary, not two.** Every reader of a run's tool calls — the log
 * (`logLine.ts`), the touched-files scan (`runTouchScan.ts`, which reads the
 * path at `input.file_path`), the stack tools' invocation count
 * (`toolInventory.ts`, which reads a `Bash` call's `input.command`) and the
 * live tile — was written against Claude Code's tool names, so a Codex item is
 * stated in those names rather than in a second shape each reader would have
 * to learn and the next reader would forget:
 *
 * - `command_execution` is a `Bash` call, its command unwrapped from the
 *   `/bin/bash -lc` the CLI puts round it.
 * - `file_change` is one `Write` (`add`), `Edit` (`update`) or `Delete` per
 *   path, each with `file_path`: one item names every file one patch touched —
 *   measured with two — and the touched-files scan counts one path per event.
 * - `mcp_tool_call` is `mcp__<server>__<tool>`, the name Claude Code gives the
 *   same call, with its arguments as the input.
 * - `web_search` is `WebSearch` and `todo_list` is `TodoWrite`.
 *
 * Codex has no item for a file *read* — it reads with shell commands — so a
 * Codex run's touched files are what it wrote; a `cat` is a `Bash` row and
 * guessing a path out of it would be inventing a read.
 *
 * **The Claude rule for outcomes holds: a call that failed is on the log as a
 * `tool_error`, and one that worked is only the call.** Measured on the pinned
 * 0.153.4: a command that exited 1 came back `status: "failed"` with
 * `exit_code: 1`, and an MCP tool that answered `isError` came back `status:
 * "failed"` with `error: null` and its words in `result.content` — so failure
 * is read off the status and the exit code, and its text off whichever of the
 * two carries it. `declined` (a command the execpolicy refused) fails too.
 */
export function readCodexItem(
  item: Record<string, unknown>,
  completed: boolean,
): CodexItemReading {
  const type = typeof item.type === "string" ? item.type : "";
  const status = typeof item.status === "string" ? item.status : "";
  const unsuccessful = completed && (status === "failed" || status === "declined");

  switch (type) {
    case "":
    case "reasoning":
      return { kind: "ignored" };

    case "command_execution": {
      const command = unwrapCodexShell(typeof item.command === "string" ? item.command : "");
      const exit = typeof item.exit_code === "number" ? item.exit_code : null;
      const failed = unsuccessful || (completed && exit !== null && exit !== 0);
      const output = toolResultText(item.aggregated_output);
      return {
        kind: "tool",
        calls: [{ name: "Bash", input: { command } }],
        failure: failed
          ? {
              name: "Bash",
              command: toolArgs({ command }),
              text: output || (exit !== null ? `exit code ${exit}` : status),
            }
          : null,
      };
    }

    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const calls: CodexToolCall[] = [];
      for (const change of changes) {
        const c = change as { path?: unknown; kind?: unknown } | null;
        if (typeof c?.path !== "string" || !c.path) continue;
        const name = c.kind === "add" ? "Write" : c.kind === "delete" ? "Delete" : "Edit";
        calls.push({ name, input: { file_path: c.path } });
      }
      return {
        kind: "tool",
        calls,
        failure: unsuccessful
          ? {
              name: calls[0]?.name ?? "Edit",
              command: calls.map((call) => String(call.input.file_path)).join(", "),
              text: "the file change was not applied",
            }
          : null,
      };
    }

    case "mcp_tool_call": {
      const server = typeof item.server === "string" ? item.server : "mcp";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const name = `mcp__${server}__${tool}`;
      const input =
        item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
          ? (item.arguments as Record<string, unknown>)
          : {};
      const error = item.error as { message?: unknown } | null | undefined;
      const errorText = typeof error?.message === "string" ? error.message : "";
      const failed = unsuccessful || (completed && errorText !== "");
      const result = item.result as { content?: unknown } | null | undefined;
      return {
        kind: "tool",
        calls: [{ name, input }],
        failure: failed
          ? {
              name,
              command: toolArgs(input),
              text: (errorText ? toolResultText(errorText) : toolResultText(result?.content)) || status,
            }
          : null,
      };
    }

    case "web_search":
      return {
        kind: "tool",
        calls: [{ name: "WebSearch", input: { query: typeof item.query === "string" ? item.query : "" } }],
        failure: null,
      };

    case "todo_list":
      return {
        kind: "tool",
        calls: [{ name: "TodoWrite", input: { todos: Array.isArray(item.items) ? item.items : [] } }],
        failure: null,
      };

    default:
      return { kind: "unknown" };
  }
}

/**
 * Latch an `error` event or error item as the cycle's refusal, the way the
 * Claude parser latches `apiError` — and retire it when the turn completed.
 */
function latchCodexNotice(acc: IterationResult, message: string): void {
  acc.apiError ??= message;
  if (acc.sawResult) settleCodexNotice(acc);
}

/**
 * Read a notice on a turn that `turn.completed` reported as finished as
 * log-only, which is the Claude path's `recovered` rule for the wording that
 * rule cannot match.
 *
 * Codex's `error` events include the transport retries ("Reconnecting… n/5")
 * that precede a successful connection as well as a failure, and an error item
 * is a notice about one tool. Left latched, either one was read by the run loop
 * as the cycle's refusal and ended a run that had finished its work `failed`,
 * "Codex refused the request: Reconnecting… 1/5", before the `DONE` test was
 * reached. Success is read from the CLI's own verdict — `turn.completed`, and
 * no `turn.failed` — and never from the notice's text; `turn.failed` is the
 * verdict that files a real reason, so it is left alone.
 *
 * The allowance wall and the content refusal are kept by name, for the reason
 * `recovered` excludes the wall: one that somehow came with a completed turn
 * must still stop the run rather than re-spawn into itself.
 */
function settleCodexNotice(acc: IterationResult): void {
  if (acc.isError || acc.apiError === null) return;
  if (isCodexUsageLimit(acc.apiError) || isCodexPolicyRefusal(acc.apiError)) return;
  acc.apiError = null;
}

/**
 * One line of a Pi cycle's `--mode json` stdout, folded into the cycle's totals.
 *
 * Read off events measured on Pi 1.7.0 against Splash (2026-11-28) and Pi's
 * json.md, the same way `handleCodexStreamLine` reads Codex's:
 *
 * - The **session header** names the session, once, first.
 * - **`message_end`** carries each completed message whole. An assistant one is
 *   the turn's text, its usage and its stop reason; the `message_update` deltas
 *   before it are skipped, because a row per delta would fill `run_events` and
 *   their usage stays zero until the end on a server that reports it late.
 * - A server error is **not** a non-zero exit: Pi exits 0 with the failed turn
 *   as an assistant message whose `stopReason` is `error` (measured against a
 *   refused connection), after up to three retries of its own. So the error is
 *   latched off that message, and a later turn that completed clears it — last
 *   write wins, `handleCodexStreamLine`'s rule for retry notices.
 * - **`agent_settled`** is the terminal event, not `agent_end`, which retries
 *   and compaction can follow. A killed cycle ends without one (measured), so
 *   `sawResult` stays false and the loop reads it as a cycle that did not
 *   finish, as it does a killed Claude cycle.
 *
 * Tool calls are written at `tool_execution_start` under Claude Code's names
 * and with its `file_path` (`piToolForLog`), because the touched-files reading
 * and the feed key on those; only a failed result is written, `toolResultFailures`'
 * rule that `run_events` records failures rather than every output.
 *
 * Money stays zero, `providerReportsSpend`'s rule: Pi's own `cost` is computed
 * from the zero rates `piModelsJson` writes, so it is not a reading.
 */
function handlePiStreamLine(
  runId: string,
  line: string,
  acc: IterationResult,
  onSession: (sessionId: string) => void,
) {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line);
  } catch {
    // Pi's stdout is reserved for JSONL (its json.md), so this is the format
    // moving; the bytes are the only evidence there is.
    log(runId, line, { stream: "stdout" });
    return;
  }
  const type = String(ev.type ?? "");
  switch (type) {
    case "session": {
      const sessionId = ev.id;
      if (typeof sessionId === "string" && sessionId && sessionId !== acc.sessionId) {
        acc.sessionId = sessionId;
        onSession(sessionId);
      }
      return;
    }

    // Known and carrying nothing this app reads; named so that they are not
    // reported as unrecognised. `message_update` is every streamed delta.
    case "message_update":
    case "message_start":
    case "agent_start":
    case "agent_end":
    case "turn_start":
    case "tool_execution_update":
    case "queue_update":
    case "entry_appended":
    case "session_info_changed":
    case "thinking_level_changed":
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
    case "compaction_start":
      return;

    case "turn_end":
      acc.resultTurns = (acc.resultTurns ?? 0) + 1;
      return;

    case "message_end": {
      const message = (ev.message ?? {}) as Record<string, unknown>;
      if (message.role !== "assistant") return;
      const usage = (message.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      // The four fields a request is billed in, as the Claude parser sums them.
      // `reasoning` is already inside `output` (Pi's message-types.md), and
      // `totalTokens` is these four, so neither is added.
      acc.tokens += n(usage.input) + n(usage.output) + n(usage.cacheRead) + n(usage.cacheWrite);
      // The resident window of this turn, last one wins: `startsFresh` asks what
      // resuming would cost, which is the state the last turn left.
      const window = n(usage.input) + n(usage.cacheRead) + n(usage.cacheWrite);
      if (window > 0) acc.contextTokens = window;

      const stopReason = String(message.stopReason ?? "");
      if (stopReason === "error" || stopReason === "aborted") {
        const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : stopReason;
        acc.isError = true;
        acc.apiError = errorMessage;
        acc.errorText = errorMessage;
        return;
      }
      // A turn that completed retires whatever an earlier attempt latched.
      acc.isError = false;
      acc.apiError = null;
      acc.errorText = null;
      // Not an error to Pi's JSON mode, which exits 0 on it (its text mode
      // exits 1): the reply simply stops, and the cycle ends on it looking
      // like one that chose to.
      if (stopReason === "length") {
        log(
          runId,
          "Pi's reply was cut off at the output limit the model is declared with, so this turn ended on an unfinished reply.",
          { stream: "stdout" },
        );
      }
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks as Array<Record<string, unknown>>) {
        if (block?.type !== "text" || typeof block.text !== "string" || !block.text.trim()) continue;
        acc.finalText = block.text;
        emit({ runId, ts: Date.now(), kind: "assistant", payload: { text: block.text } });
      }
      return;
    }

    case "tool_execution_start": {
      const id = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      const tool = piToolForLog(String(ev.toolName ?? "tool"), ev.args);
      if (id) acc.toolCalls.set(id, { name: tool.name, command: toolArgs(tool.input) });
      const stored = clipToolInput(tool.input);
      emit({
        runId,
        ts: Date.now(),
        kind: "tool",
        payload: {
          name: tool.name,
          input: stored.input,
          ...(stored.truncatedFrom !== undefined ? { truncatedFrom: stored.truncatedFrom } : {}),
        },
      });
      return;
    }

    case "tool_execution_end": {
      if (ev.isError !== true) return;
      const id = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      const call = id ? acc.toolCalls.get(id) : undefined;
      const result = (ev.result ?? {}) as Record<string, unknown>;
      emit({
        runId,
        ts: Date.now(),
        kind: "tool_error",
        payload: {
          name: call?.name ?? String(ev.toolName ?? "tool"),
          command: call?.command ?? "",
          text: toolResultText(result.content),
          toolUseId: id,
        },
      });
      return;
    }

    case "compaction_end": {
      // Read off the stream, which a Claude cycle's compactions never were for a
      // local run: those were looked for in the meters' transcripts, where a
      // local session is not.
      const outcome = (ev.result ?? null) as Record<string, unknown> | null;
      const reason = typeof ev.reason === "string" ? ev.reason : "threshold";
      const before = typeof outcome?.tokensBefore === "number" ? outcome.tokensBefore : null;
      const after = typeof outcome?.estimatedTokensAfter === "number" ? outcome.estimatedTokensAfter : null;
      log(
        runId,
        outcome
          ? `Pi compacted this conversation (${reason})${
              before !== null && after !== null
                ? `: about ${before.toLocaleString("en-US")} tokens before and ${after.toLocaleString("en-US")} after`
                : ""
            }.`
          : `Pi could not compact this conversation (${reason}): ${String(ev.errorMessage ?? (ev.aborted ? "aborted" : "no reason given"))}.`,
        { stream: "stdout" },
      );
      return;
    }

    case "auto_retry_start":
      log(
        runId,
        `Pi is retrying a request to the local server (attempt ${String(ev.attempt ?? "?")} of ${String(ev.maxAttempts ?? "?")}): ${String(ev.errorMessage ?? "")}`,
        { stream: "stdout" },
      );
      return;

    case "auto_retry_end":
      if (ev.success === false) {
        const finalError = typeof ev.finalError === "string" ? ev.finalError : "the local server did not answer";
        acc.isError = true;
        acc.apiError = finalError;
        acc.errorText = finalError;
      }
      return;

    case "agent_settled":
      acc.sawResult = true;
      acc.subtype = acc.isError ? "error" : ev.aborted === true ? "aborted" : "success";
      return;

    default:
      noteUnknownStreamEvent(runId, "Pi", type, ev, acc);
  }
}

/**
 * A Pi tool call as the log and the touched-files reading name a Claude one:
 * `Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob`, `LS`, with the path as
 * `file_path`. Pi's own input is kept beside it, so nothing it said is lost.
 * An MCP tool is `mcp__<server>__<tool>` in both CLIs and passes unchanged.
 */
export function piToolForLog(name: string, args: unknown): { name: string; input: unknown } {
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const withPath = () => (typeof input.path === "string" ? { file_path: input.path, ...input } : input);
  switch (name) {
    case "read":
      return { name: "Read", input: withPath() };
    case "write":
      return { name: "Write", input: withPath() };
    case "edit":
      return { name: "Edit", input: withPath() };
    case "bash":
      return { name: "Bash", input };
    case "grep":
      return { name: "Grep", input };
    case "find":
      return { name: "Glob", input };
    case "ls":
      return { name: "LS", input };
    default:
      return { name, input: args };
  }
}

/**
 * Interpret one line of `codex exec --json` output.
 *
 * A different vocabulary from `handleStreamLine`'s and not a translation of it.
 * The events are `thread.started`, `turn.started`, `turn.completed`,
 * `turn.failed`, `item.started`, `item.updated`, `item.completed` and `error`,
 * measured off the pinned binary; the item kinds under them are
 * `agent_message`, `reasoning`, `command_execution`, `file_change`,
 * `mcp_tool_call`, `web_search`, `todo_list` and `error`. The tool kinds reach
 * the log in Claude Code's vocabulary — `readCodexItem` says why and how — so
 * every reader of a run's calls reads a Codex run without knowing it is one.
 *
 * **Nothing here goes silently**, and nothing in the Claude parser does either:
 * both hand a `type` they have no branch for to `noteUnknownStreamEvent`. A
 * second format doubles the ways a pin can move under this app, and the symptom
 * of a missed rename is a cycle that reports no cost, no session and no stop
 * reason — indistinguishable on every page from a cycle that simply had nothing
 * to say. The `default:` arm below is the whole of this parser's share of that;
 * the bounding, the wording and the durable record are one function so that the
 * two parsers cannot drift apart again.
 */
function handleCodexStreamLine(
  runId: string,
  line: string,
  acc: IterationResult,
  onSession: (sessionId: string) => void,
) {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line);
  } catch {
    // Stdout under `--json` was measured to be pure JSONL — tracing, warnings
    // and the "Reading additional input from stdin" notice all go to stderr — so
    // unlike the Claude path, where the CLI genuinely interleaves plain text,
    // this branch means the format changed. It is logged as the line itself for
    // the same reason either way: the bytes are the only evidence there is.
    log(runId, line, { stream: "stdout" });
    return;
  }

  const type = String(ev.type ?? "");

  switch (type) {
    case "thread.started": {
      // The id `runs.session_id` holds for a Codex run, and the id
      // `codex exec resume` takes. It is the run's *own* provider's id and it
      // never crosses providers, which is what lets one column carry both.
      const threadId = ev.thread_id;
      if (typeof threadId === "string" && threadId && threadId !== acc.sessionId) {
        acc.sessionId = threadId;
        onSession(threadId);
      }
      return;
    }

    // Nothing to record. Named rather than left to the default so that it is
    // known-and-ignored instead of unrecognised, which is the distinction the
    // log line below exists to make.
    case "turn.started":
      return;

    // A tool item's *call* is written at its first sight — `item.started`,
    // which the pinned CLI sends for a command, a file change and an MCP call
    // before running them — so a twenty-minute build is on the log while it
    // runs, as a Claude cycle's `tool_use` is. Its outcome waits for
    // `item.completed`.
    case "item.started":
    case "item.updated":
      noteCodexItem(runId, ev, false, acc);
      return;

    case "turn.completed": {
      // The cycle's terminal event, and the counterpart of Claude's `result`.
      acc.sawResult = true;
      acc.subtype = "success";
      settleCodexNotice(acc);

      // **Assigned, never accumulated.** One `codex exec` invocation is one
      // turn, so at most one of these arrives per cycle and the two shapes agree
      // today. They stop agreeing the moment `usage` turns out to be the
      // thread's running total rather than this turn's, which is the reading
      // that has not been measured here — and of the two, assigning is the one
      // that is merely stale where summing would be double-counting.
      const usage = (ev.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      // `cached_input_tokens`, `cache_write_input_tokens` and
      // `reasoning_output_tokens` are all reported beside these two and none is
      // added: in OpenAI's accounting they are *breakdowns* of the input and
      // output figures, so adding them would count the same tokens twice.
      acc.tokens = n(usage.input_tokens) + n(usage.output_tokens);

      // `contextTokens` is deliberately left at zero, which `startsFresh` reads
      // as "no reading" rather than as "small". There is no reading to give it:
      // it wants the resident window the *last* turn was billed against, and
      // `usage.input_tokens` here is the whole turn's input summed over every
      // request in it. Handing that over would inflate with the amount of work
      // done rather than with the amount said, which is the exact confusion
      // `IterationResult.contextTokens` is documented against — and it feeds a
      // decision that throws conversations away.

      // **`costUSD` stays zero, and it is not a measurement of anything.**
      // `turn.completed` carries token counts and no money, this app has no
      // price list for these models, and `docs/agent/architecture.md` forbids
      // mixing cost populations — so a figure derived here would be summed into
      // `runs.spent_usd` beside Claude's measured dollars and into the window
      // meters that read them. The run loop is what keeps that zero from
      // reading as a measured $0; see `providerRecordsSpend`.
      return;
    }

    case "turn.failed": {
      acc.isError = true;
      const error = (ev.error ?? {}) as Record<string, unknown>;
      const message = typeof error.message === "string" ? error.message : "";
      // **Last write wins, which is the opposite of the Claude path's `??=`.**
      // Codex reports transport retries as `error` events too — five
      // "Reconnecting… n/5" lines were measured before the real failure — so a
      // first-sight latch would park a run on a retry notice that was followed
      // by a successful connection. `turn.failed` is the CLI's own verdict and
      // arrives once, so letting it overwrite whatever an `error` line latched
      // is what puts the real reason in front of the operator.
      if (message) acc.apiError = message;
      acc.subtype = "error";
      return;
    }

    case "error": {
      // A notice, not a verdict: the retry lines above arrive here, and so does
      // the message of a failure that never reaches `turn.failed`. Latched only
      // when nothing better has been said, so `turn.failed` can still replace
      // it, and logged either way because a run that spent five minutes
      // reconnecting should say so. A turn that went on to complete retires it
      // — see `settleCodexNotice`.
      const message = typeof ev.message === "string" ? ev.message : "";
      if (message) {
        latchCodexNotice(acc, message);
        log(runId, message, { stream: "stdout" });
      }
      return;
    }

    case "item.completed": {
      const item = (ev.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? "");
      if (itemType === "agent_message") {
        // Last write wins, the same shape as the Claude parser's `finalText`:
        // the last thing the agent said is what the `DONE` contract is read
        // against and what the run reports. `--output-last-message` names the
        // same string in a file, and `runIteration` prefers that file when the
        // CLI wrote one — see there for why a turn that fails does not.
        const text = item.text;
        if (typeof text === "string" && text) {
          acc.finalText = text;
          // The agent's words on the log and the Report tab, which read only
          // `assistant` events. Every `agent_message` is the main thread's:
          // Codex has no sub-agent voice here, so there is no
          // `parentToolUseId` to route on and none is written.
          emit({ runId, ts: Date.now(), kind: "assistant", payload: { text } });
        }
      } else if (itemType === "error") {
        const message = item.message;
        if (typeof message === "string" && message) latchCodexNotice(acc, message);
      } else {
        noteCodexItem(runId, ev, true, acc);
      }
      return;
    }

    default: {
      noteUnknownStreamEvent(runId, "Codex", type, ev, acc);
    }
  }
}

/**
 * Write one Codex tool item onto the run's log as a Claude cycle's would be.
 *
 * The call at the item's first sight and never again — `acc.toolCalls`, the
 * Claude parser's own per-cycle map from a call's id to what it was, is the
 * record of having written it — and a failure when the completed item says
 * so. An item type this build cannot read is reported once per cycle like an
 * unknown event, so a renamed item does not turn the log quiet in silence.
 */
function noteCodexItem(
  runId: string,
  ev: Record<string, unknown>,
  completed: boolean,
  acc: IterationResult,
): void {
  const item = (ev.item ?? {}) as Record<string, unknown>;
  // The two kinds read for their words rather than as tool calls; only their
  // completed form says anything, and the parser reads that itself.
  if (item.type === "agent_message" || item.type === "error") return;

  const reading = readCodexItem(item, completed);
  if (reading.kind === "unknown") {
    noteUnknownStreamEvent(runId, "Codex", `item:${String(item.type)}`, ev, acc);
    return;
  }
  if (reading.kind === "ignored") return;

  const id = typeof item.id === "string" ? item.id : "";
  if (!id || !acc.toolCalls.has(id)) {
    for (const call of reading.calls) {
      // Bounded before it is stored, `handleStreamLine`'s rule for its own
      // `tool` rows: a todo list or an MCP call's arguments can be long.
      const stored = clipToolInput(call.input);
      emit({
        runId,
        ts: Date.now(),
        kind: "tool",
        payload: {
          name: call.name,
          input: stored.input,
          ...(stored.truncatedFrom !== undefined
            ? { truncatedFrom: stored.truncatedFrom }
            : {}),
        },
      });
    }
    if (id) {
      acc.toolCalls.set(id, {
        name: reading.calls[0]?.name ?? "tool",
        command: reading.calls.map((call) => toolArgs(call.input)).join(", "),
      });
    }
  }

  if (reading.failure) {
    emit({
      runId,
      ts: Date.now(),
      kind: "tool_error",
      payload: { ...reading.failure, toolUseId: id },
    });
  }
}

/* ------------------------------------------------------------------ */
/* The loop                                                            */
/* ------------------------------------------------------------------ */

/**
 * Callers sharing one aggregation, the shape `scanUsage` already uses.
 *
 * `globalThis`-pinned for the reason every other long-lived value here is: a
 * fresh module evaluation in dev would silently stop coalescing.
 */
const globalSnapshot = globalThis as unknown as {
  __ufSnapshotInflight?: Promise<UsageSnapshot> | null;
};

/**
 * A fresh read of the transcripts, as the guard sees it.
 *
 * Exported because a review spawn is billed against the same 5-hour window a
 * work cycle is, and refusing one while that window is already over its ceiling
 * has to use the same numbers the loop does — not a second, subtly different
 * reading of them.
 *
 * **Concurrent callers share one aggregation.** `scanUsage` coalesces the file
 * reads and nothing coalesced what comes after them, which is the expensive
 * half on a large history: a filter and a full allocation per caller, then
 * `buildSessionBlocks` plus two more filters plus three `groupBy` rollups over
 * everything the process has ever parsed. `liveGuardTick` states that property
 * and works around it by taking one snapshot for every live guard; the pre-cycle
 * guard is the path every run takes and it had no such sharing, so N runs
 * reaching a cycle boundary together did N full-history aggregations back to
 * back, on the one event loop.
 *
 * Coalescing on the in-flight promise rather than on a time window is
 * deliberate, and it is the *only* shape whose staleness is no larger than what
 * `scanUsage` already accepts: a caller that joins sees the reading as of the
 * moment that aggregation started, which is exactly "at most one refresh
 * stale". It is also self-scaling, where a fixed cache window is not — the
 * slower the aggregation, the wider the window in which arrivals join it, so it
 * costs nothing on a history small enough not to need it and shares almost
 * everything on one large enough that a run is waiting on it.
 *
 * The snapshot object is therefore shared between callers and must stay
 * read-only. Nothing has ever written to one; `buildSnapshot`'s output is
 * derived, and the two things that act on it — `evaluateBudget` and
 * `evaluateInstanceBudget` — are pure.
 */
export async function currentSnapshot(): Promise<UsageSnapshot> {
  const running = globalSnapshot.__ufSnapshotInflight;
  if (running) return running;

  const started = buildCurrentSnapshot().finally(() => {
    if (globalSnapshot.__ufSnapshotInflight === started) {
      globalSnapshot.__ufSnapshotInflight = null;
    }
  });

  globalSnapshot.__ufSnapshotInflight = started;
  return started;
}

async function buildCurrentSnapshot(): Promise<UsageSnapshot> {
  const settings = getSettings();
  // Both are cached and neither throws, so this costs a transcript scan and,
  // at most once every five minutes, one HTTP request. The guard reads the
  // provider's own window fractions when they are there: a figure that can be
  // up to five minutes old but is on the right scale beats one that is
  // instant and low by a factor of four, which is what a fraction guard
  // measured against a typed ceiling was.
  const [{ entries }, plan] = await Promise.all([
    scanUsage(),
    settings.planUsageFromApi ? planUsage() : Promise.resolve(null),
  ]);
  const filtered = settings.includeSidechains
    ? entries
    : entries.filter((e) => !e.isSidechain);
  return buildSnapshot(
    filtered,
    limitConfig(settings),
    Date.now(),
    settings.sessionResetOverrideAt,
    plan,
  );
}

/**
 * Recover an estimate of what a killed work cycle spent.
 *
 * Cost is normally read from the CLI's own `result` event, which a cycle killed
 * mid-flight never emits — so without this it contributes $0 to a run that very
 * much burned tokens. The estimate comes from the same transcript pipeline the
 * dashboard uses: same dedupe key, same price table, same cache-TTL weighting.
 * It is kept in its own column rather than added to `spent_usd`, which stays a
 * floor of what the CLI itself measured.
 *
 * **It returns both sides of the display-versus-guard split, because a killed
 * cycle is exactly where collapsing them costs money.** `costUSD` is the
 * displayed figure and it is what `spent_usd_est` and the run's own log carry;
 * `costGuardUSD` is the same turns priced as `guardCostOf` prices them (an
 * unpriced model at the fallback rate, cache writes of unknown TTL at the
 * dearer class) and is what the pre-cycle check, the live ticker and
 * `--max-budget-usd`'s remainder read. Summing `costUSD` alone left the guard
 * side of a run on an unpriced model at $0 however much it burned — so `maxRunCostUSD` could never fire on a run
 * whose cycles are always killed before they report, which is precisely the run
 * this function exists for. `metering.md`'s rule, at the one site that had it
 * backwards.
 *
 * Bounded by session *and* by the cycle's own time range, because a resumed
 * session copies earlier turns forward into the same file carrying their
 * original timestamps.
 *
 * Understates by at most the final turn: a record Claude Code had not finished
 * flushing when it died is left unconsumed by the incremental reader, and if the
 * process never writes again it stays that way.
 */
async function reconcileKilledCycle(
  sessionId: string | null,
  from: number,
): Promise<{ costUSD: number; costGuardUSD: number; tokens: number } | null> {
  if (!sessionId) return null;
  try {
    const { entries } = await scanUsage();
    const to = Date.now();
    let costUSD = 0;
    let costGuardUSD = 0;
    let tokens = 0;
    for (const e of entries as UsageEntry[]) {
      if (e.sessionId !== sessionId || e.ts < from || e.ts > to) continue;
      costUSD += e.costUSD;
      costGuardUSD += e.costGuardUSD;
      tokens += totalTokens(e.tokens);
    }
    return costUSD > 0 || costGuardUSD > 0 || tokens > 0
      ? { costUSD, costGuardUSD, tokens }
      : null;
  } catch {
    // An unreadable transcript directory is not a reason to fail a run that has
    // already stopped. The figure stays understated and the run says so.
    return null;
  }
}

/**
 * Put every task a run was started for into this run's name.
 *
 * Asked of `tasks.ts` rather than read off `run_tasks` here, which is the
 * boundary `recordRunTasks` names in that file: this module decides what a run
 * may do and what it costs, and no loop, guard, occupancy check or budget on
 * this side reads that table. `unaskedTaskClaims` is the one reader.
 *
 * **All of them, in the order they were named.** A run holding one of three
 * tasks it was started for does the work for three and can close one, because
 * `complete_task` refuses what was not claimed in its own name — the defect
 * that made a run's link a list. Each task is claimed on its own, so one that
 * cannot be claimed leaves the others claimed.
 *
 * **Every refusal is a log line and never a failure**, and that direction is the
 * decision. A task somebody dropped, a task another run still holds, a task the
 * operator deleted between pressing Run and the run starting — none of them says
 * anything about whether this run can do the work it was given, and a run that
 * refused to start over the state of a row on a backlog would be this app
 * turning a note into a lock. `taskTransitionRefusal` writes the sentence; it is
 * repeated to the operator on the run's own log because the alternative is a
 * board that silently disagrees with the run page about who holds what.
 *
 * **Asked once, when the run first starts, and never again on a pick-up.** This
 * fires at the top of every segment, and it used to claim every link each time:
 * an open task the run had given back with `release_task`, or that the operator
 * had released from it, was claimed for it again whenever it came back from a
 * park, a stack wait or a restart, reversing either decision at a moment set by
 * the park rather than by anybody. So each link is asked for once and recorded
 * as asked, whatever the board answered, and a later segment asks for nothing:
 * a run holds afterwards exactly what it held when it started, less what it gave
 * back, whether or not it ever parked. The operator's pick-up of a finished run
 * is not a new start either. A claim never released needs nothing restated,
 * since restating it would be `from === to`, which writes nothing.
 *
 * A task marked operator-only is refused by the same rule and takes the same
 * path: a log line naming the flag, and the run carries on with the rest.
 *
 * Exported for `tasks.test.ts`, which pins that last sentence against a seeded
 * run row rather than by driving a run: the refusal is the board's and the
 * direction it falls is this function's, and neither needs a spawn to show.
 */
export function claimTasksForRun(id: string): void {
  for (const link of unaskedTaskClaims(id)) {
    claimTaskForRun(id, link);
    recordTaskClaimAsked(id, link.id);
  }
}

/**
 * The vault pointer for a run about to open a conversation, or null for a run
 * it does not consider — which is then in neither arm.
 *
 * Not considered, `priorReadsFor`'s list with one addition:
 *
 *   - **A Codex or local-model run**, for that function's reason: the arms are
 *     Claude Code's, and the vault skill a pick is read through is too.
 *   - **Dreaming's writer**, whose task is the vault itself.
 *   - **A run with the vault skill off or unavailable.** The skill's switch is
 *     the operator's answer to whether unattended agents are told a vault
 *     exists, and naming its notes in a prompt is telling them. A vault with no
 *     ranked search is skipped too, and says so on the run's log: the pointer
 *     exists because search alone names the wrong notes, and grep would name
 *     more of them.
 *   - **A shutdown in progress**, which would otherwise be held open by a
 *     classifier for a run that is about to be parked.
 *
 * Says what it decided on the run's own log in every outcome, as the holdout
 * arm of the prior-read pointer does: a run that was shown nothing and one that
 * was never asked read identically otherwise.
 */
async function vaultPointerFor(
  id: string,
  run: RunRow,
  projectNote: { note: ProjectNote; vaultRoot: string } | null,
): Promise<(VaultPointer & { vaultRoot: string }) | null> {
  if (run.provider === "codex" || run.provider === "local") return null;
  if (run.origin_ref?.startsWith("dreaming:")) return null;
  if (run.knowledge === "none") return null;
  if (isShuttingDown()) return null;
  const skill = prepareVaultSkill();
  if (skill.kind !== "ready") return null;
  if (skill.searchScript === null) {
    // The one skip that is a property of the vault rather than of the run or of
    // a switch, so it is said: otherwise a vault without the script reads,
    // from every run on it, exactly like a vault where nothing ever applied.
    log(
      id,
      `No vault pointer for this run: the vault at ${skill.vaultPath} has no ranked search ` +
        `(${SEARCH_SCRIPT_CANDIDATES.join(" or ")}), and without one the pointer would name ` +
        `whatever shares a word with the task. The vault skill is still offered.`,
    );
    return null;
  }

  const pointer = await resolveVaultPointer({
    runId: id,
    task: run.prompt,
    taskTitles: tasksLinkedToRun(id).flatMap((t) => (t.title ? [t.title] : [])),
    vaultRoot: skill.vaultPath,
    searchScript: skill.searchScript,
    project: projectNote ? { note: projectNote.note, repoName: path.basename(run.folder_repo ?? run.repo_root ?? "") } : null,
  });
  const cost = `$${pointer.costUsd.toFixed(4)}`;
  if (pointer.projectPicks.length > 0) {
    log(
      id,
      `The opening prompt carries ${pointer.projectPicks.length === 1 ? "one fact" : `${pointer.projectPicks.length} facts`} from the project note: ` +
        pointer.projectPicks.map((p) => `${p.id} (${p.section})`).join(", ") + ".",
      { projectNote: { facts: pointer.projectPicks.map((p) => p.id) } },
    );
  }
  const named = pointer.picks.map((p) => `“${p.title}”`).join(", ");
  // Every outcome carries the same meta, so how often the vault says "nothing
  // relevant" is a count of log rows as well as of the export's.
  const meta = { vaultPointer: { arm: pointer.arm, outcome: pointer.outcome, candidates: pointer.candidates?.length ?? null } };
  if (pointer.failure !== null) {
    log(id, `No vault pointer for this run: ${pointer.failure}. It starts without one (${cost} spent asking).`, {
      vaultPointer: { ...meta.vaultPointer, failure: pointer.failure },
    });
  } else if (pointer.outcome === "none-no-candidates") {
    log(id, `The vault's search found no note to put before the gate, so the opening prompt names none (${cost}).`, meta);
  } else if (pointer.picks.length === 0) {
    log(
      id,
      `The gate read ${pointer.candidates?.length ?? 0} candidate notes and found none that bears on this task, so the opening prompt names none (${cost}).`,
      meta,
    );
  } else if (pointer.arm === "pointer") {
    log(id, `The opening prompt names ${pointer.picks.length} vault ${pointer.picks.length === 1 ? "note" : "notes"} for this task: ${named} (${cost}).`, meta);
  } else {
    log(
      id,
      `This run is in the vault pointer's holdout, so the opening prompt does not name the ${pointer.picks.length} ${pointer.picks.length === 1 ? "note" : "notes"} that bear on its task: ${named} (${cost}).`,
      meta,
    );
  }
  return { ...pointer, vaultRoot: skill.vaultPath };
}

/**
 * The vault's note on this run's repository, for a run about to open a
 * conversation, or null.
 *
 * Considered for the runs `vaultPointerFor` considers, without its two further
 * skips: the note is found by its `repo:` field rather than by search, so a
 * vault without ranked search still has it, and reading it is synchronous, so
 * nothing is held open across a shutdown. Unlike a pick it is named in both
 * arms of the pointer's holdout, because it bears on every task in the
 * repository; the iteration event records its path, so a read-back of that
 * holdout can set reads of it aside.
 */
function projectNoteFor(id: string, run: RunRow): { note: ProjectNote; vaultRoot: string } | null {
  if (run.provider === "codex" || run.provider === "local") return null;
  if (run.origin_ref?.startsWith("dreaming:")) return null;
  if (run.knowledge === "none") {
    log(id, "Started with knowledge off: no auto-memory, no vault project note and no vault pointer.");
    return null;
  }
  const repository = run.folder_repo ?? run.repo_root;
  if (!repository) return null;
  const skill = prepareVaultSkill();
  if (skill.kind !== "ready") return null;
  const name = path.basename(repository);
  const found = findProjectNote(skill.vaultPath, repository);
  if (found.note === null) {
    log(
      id,
      found.claimed.length === 0
        ? `No project note for ${name}: no note in the vault has \`type: project\` and \`repo: ${name}\`.`
        : `No project note for ${name}: ${found.claimed.join(", ")} claim it and none could be read.`,
    );
    return null;
  }
  const others = found.claimed.filter((rel) => rel !== found.note?.path);
  log(
    id,
    `The opening prompt names ${name}'s project note: ${found.note.path}` +
      (others.length > 0 ? ` (also claiming ${name}, not named: ${others.join(", ")}).` : "."),
    { projectNote: { path: found.note.path, claimed: found.claimed.length } },
  );
  return { note: found.note, vaultRoot: skill.vaultPath };
}

function claimTaskForRun(id: string, link: RunTaskDTO): void {
  if (link.status === null) {
    log(id, `A task this run was started for has been deleted (${link.id}).`);
    return;
  }

  const claimed = updateTask(link.id, { status: "claimed" }, { kind: "run", runId: id });
  if (!claimed.ok) {
    log(id, `This run was started for a task it could not claim: ${claimed.error}`);
    return;
  }
  // Only when this run is the holder. A task already claimed by a *different*
  // run reaches here as an allowed no-op — `from === to` — and saying "claimed"
  // about it would be this app reporting a write it did not make.
  if (claimed.task.claimedByRunId === id) {
    log(id, `Claimed a task this run was started for: “${claimed.task.title}”.`);
  } else {
    log(
      id,
      `“${claimed.task.title}”, which this run was started for, is already held by run ${claimed.task.claimedByRunId?.slice(0, 8) ?? "nobody"}; this run has not claimed it.`,
    );
  }
}

/**
 * What one cycle gets of the taskboard: nothing, a config file, or a reason.
 *
 * `ReadGuardDelivery`'s three cases and for its reason — "off" and "could not be
 * built" are different answers and collapsing them would either say nothing when
 * a feature the operator switched on silently failed, or say something on every
 * cycle of every run that never asked for it.
 */
type RunTaskboardDelivery =
  | { kind: "off" }
  | { kind: "ready"; mcpConfigPath: string }
  // A Codex cycle's: the same token in a headers file its MCP client reads
  // through `http_headers_helper`, written and removed like the config above.
  | { kind: "headers"; headersPath: string }
  // A Pi cycle's: the token itself, which `preparePiCycleDir` writes into the
  // cycle's own `mcp.json` and `releasePiCycleDir` removes with it.
  | { kind: "pi"; token: string }
  | { kind: "unavailable"; reason: string };

/**
 * Mint this run's capability if it does not have one, and write the cycle's
 * config file naming it.
 *
 * `null` ownership on `writeMcpConfig` is deliberate and is the opposite of the
 * chat's: this file is read by a child in the agents' uid, which is not in
 * `UF_CHAT_GID` and must not be. `writeMcpConfig`'s docblock and
 * `docs/agent/security.md` carry what that costs and why the run tool list is
 * bounded to answer for it.
 *
 * A failure is degraded rather than refused — the read guard's choice, not the
 * Codex rules' — because a cycle with no board still does the work it was given,
 * where a cycle refused over a config file does none of it.
 */
function prepareRunTaskboard(
  runId: string,
  provider: RunProviderDTO | null,
): RunTaskboardDelivery {
  if (!getSettings().taskboardForRuns) return { kind: "off" };

  try {
    // The same capability, in the shape each CLI reads: a Claude cycle's
    // `--mcp-config` file, or the headers file a Codex cycle's helper reads.
    // Revoked by the same `revokeRunCapabilities` in `startRun`'s `finally`.
    if (provider === "local") return { kind: "pi", token: mintRunCapability(runId) };
    if (provider === "codex") {
      const headersPath = writeMcpHeaders(mintRunCapability(runId), null);
      // The helper is one string the CLI splits into a command and its
      // arguments, so a path with whitespace in it would be read as two. Never
      // one this app writes — `uf-mcp-<hex>/headers.json` under the config base
      // — and refused here rather than handed to a CLI that would mis-read it.
      if (/\s/.test(headersPath)) {
        removeMcpConfig(headersPath);
        return {
          kind: "unavailable",
          reason: `The taskboard headers file landed at a path with whitespace (${headersPath}), which the Codex CLI's headers helper cannot take.`,
        };
      }
      return { kind: "headers", headersPath };
    }
    return {
      kind: "ready",
      mcpConfigPath: writeMcpConfig(mintRunCapability(runId), null),
    };
  } catch (err) {
    return {
      kind: "unavailable",
      reason: `The taskboard tool config could not be written: ${(err as Error).message}`,
    };
  }
}

/**
 * Everything a cycle's prompt consumed at the spawn, beside the session and
 * the run's settings: what `startRun`'s `handBack` gives the attempt that
 * replaces a cycle which did no work.
 */
interface HandedMessage {
  followUp: string | null;
  /** `runs.follow_up_is_note` for it, written back with it. */
  followUpIsNote: number;
  pendingPushback: string | null;
  justRetriggered: boolean;
  backgroundNotice: string | null;
}

export async function startRun(id: string): Promise<void> {
  const run = getRun(id);
  if (!run) throw new Error(`No such run: ${id}`);

  // Claim the run itself before anything else can. The conditional UPDATE is
  // the whole guard: two callers racing to promote the same queued run both
  // reach here, and exactly one sees a row change.
  //
  // COALESCE rather than an unconditional write: a run coming back from a pause
  // keeps its original start instant, so `started_at` stays the one anchor every
  // reading of this run's age is taken from.
  //
  // The park it is coming back from is closed off into `paused_ms` in the same
  // statement, and that is what keeps `maxDurationMinutes` a terminus under its
  // new meaning: the guard subtracts this total, so what only ever goes up is
  // the time the run *worked*. Closed here rather than at the `paused`→`queued`
  // flip, because a run waiting on `maxConcurrentRuns` is not working either.
  // Done in SQL so the row is never observed between the two writes; the same
  // instant feeds the local below.
  const claimedAt = Date.now();
  const claim = db()
    .prepare(
      `UPDATE runs
          SET status = 'running',
              started_at = COALESCE(started_at, ?),
              resume_at = NULL,
              paused_ms = paused_ms
                + CASE WHEN paused_at IS NULL THEN 0 ELSE ? - paused_at END,
              paused_at = NULL
        WHERE id = ? AND status = 'queued'`,
    )
    .run(claimedAt, claimedAt, id);
  if (claim.changes !== 1) return;

  // A live guard's verdict is about a cycle in flight, and this loop has none
  // yet, so one found here was written for a loop that has already ended —
  // after that loop's `finally` cleared the map, with no loop left to consume
  // it and nothing else that deletes it. Left standing, the pre-scan below
  // applies it and a run just picked up, perhaps with the very limit it names
  // raised, ends having spawned nothing under a reason that no longer holds.
  // Only the guard kind: an operator's stop against a `running` row is a
  // request about this run whenever it landed, and `liveGuardTick`'s identity
  // test is the first line against the stale verdict; this is the second.
  const staleGuard = interrupts.get(id);
  if (staleGuard?.kind === "guard") {
    interrupts.delete(id);
    log(
      id,
      `Discarded a live budget verdict recorded after this run's last work cycle had ended: ${staleGuard.reason}`,
    );
  }

  const startedAt = run.started_at ?? claimedAt;
  /**
   * What the UPDATE above just wrote. Hydrated from the row for the same reason
   * `spentUSD` below is: this call may be a resume, and every guard in this
   * frame has to subtract the parks of previous segments too. No park can open
   * while this frame runs — `paused_at` is only written on the way out of it —
   * so this stays correct for the life of the run loop without being re-read.
   */
  const pausedMs =
    (run.paused_ms ?? 0) +
    (run.paused_at === null ? 0 : Math.max(0, claimedAt - run.paused_at));
  emit({
    runId: id,
    ts: Date.now(),
    kind: "status",
    payload: { status: "running", started_at: startedAt },
  });

  // Hydrated from the row, not zeroed: this call may be a resume, and the
  // continuation path it then takes (`continuationPrompt` plus `--resume`) is
  // selected purely by whether there is a session id to resume into.
  let spentUSD = run.spent_usd;
  let spentTokens = run.spent_tokens;
  let spentEstUSD = run.spent_usd_est;
  /**
   * The same recovered estimate charged at the guard rate, which is what every
   * `spentGuardUSD` below is built from. Separate from `spentEstUSD` for
   * `costUSD`/`costGuardUSD`'s reason: `guardCostOf` prices some turns dearer
   * than `costOf` does, and an unpriced model contributes $0 to the displayed
   * figure and the fallback rate to this one, so a run whose cycles are always
   * killed before they report had a guard reading of exactly zero.
   *
   * Hydrated from `spent_usd_est` because that column is the *displayed*
   * estimate and there is no guard column beside it — so what survives a
   * restart or a pick-up is a floor, and this segment's own killed cycles are
   * the part that is charged correctly. Understating a guard is the direction
   * that admits a cycle it should have refused, so it is named here rather than
   * left to be inferred from a column name.
   */
  let spentGuardEstUSD = run.spent_usd_est;
  let spentEstTokens = run.spent_tokens_est;
  /**
   * The CLI's last running total, which the next resumed cycle's figure is
   * measured from. Hydrated because a pick-up resumes the same ledger. See
   * `cycleSpendOf`.
   */
  let sessionCostUSD = run.session_cost_usd;
  let iterations = run.iterations;
  let doneRetriggers = run.done_retriggers;
  /**
   * Whether the most recent work cycle replied DONE. Hydrated for the same
   * reason `doneRetriggers` is: a segment that ends before any cycle completes
   * has learnt nothing new about what the agent last said.
   */
  let reportedDone = run.reported_done !== 0;
  let sessionId: string | null = run.session_id;
  // Cycles the removed context ceiling ended and refunded. Nothing increments
  // it any more; it is carried so a run that earned refunds before the removal
  // keeps them in `refundedCycles`.
  const earlyEnds = run.early_ends ?? 0;
  // How many guard-cut cycles have been refunded, over the run's whole life
  // rather than this segment's: every cut ends a segment. See
  // `MAX_PAUSES_PER_RUN`.
  let guardRefunds = run.guard_refunds ?? 0;
  /** Parks for a stack over the run's whole life. See `MAX_STACK_WAITS_PER_RUN`. */
  let stackWaits = run.stack_waits ?? 0;
  /** Refused cycles that had spent, refunded. See `refundedCyclesSql`. */
  let workedRefunds = run.worked_refunds ?? 0;
  /**
   * Whether this run has ever run a work cycle that did something. Not
   * `iterations > 0`: every refund puts the counter back to zero, so a run that
   * worked and paid reads as one that never started — and `blocked`, the
   * ending for "nothing ran, nothing was spent", is chosen on this.
   */
  const everWorked = (): boolean =>
    ranWorkCycle({
      iterations,
      refundedCycles: refundedCyclesOf({
        guard_refunds: guardRefunds,
        stack_waits: stackWaits,
        early_ends: earlyEnds,
        worked_refunds: workedRefunds,
      }),
    });
  /** The operator's message for the first cycle of this segment, if any. */
  let followUp: string | null = run.follow_up ?? null;
  /**
   * What a validator found missing, for the cycle its verdict just bought.
   *
   * In the loop's frame and never on the row, unlike `follow_up`, and the
   * difference is what each survives: an operator's note is written before the
   * run is picked up and has to outlive a restart, where this is produced at a
   * boundary and consumed at the very next spawn. A restart in between drops the
   * text, and dropping it is right — the run comes back through `reopenRun`,
   * which starts a fresh segment, and a sentence about a cycle that never
   * happened would be delivered into a conversation that has moved on.
   */
  let pendingPushback: string | null = null;
  /**
   * Where the next boundary starts reading verdicts from: the start of the
   * earliest cycle no boundary has read for, or null when the last one did.
   *
   * On the row, unlike `pendingPushback`, because what it guards against is a
   * verdict landing *during* a park. A cycle that parks breaks out above the
   * boundary, which reads nothing, and the first boundary after the resume used
   * its own cycle's start — so a `not-finished` that landed during the wait
   * was older than every boundary that could have read it, and the run ended
   * `completed` still holding the task the check had judged unfinished.
   */
  let verdictsUnreadSince: number | null = run.verdicts_unread_since ?? null;
  let stopReason = "";
  let finalStatus: RunStatus = "completed";
  /** Set only by the needs-review branch, so any other ending clears the row. */
  let needsReviewReason: string | null = null;
  /**
   * `runs.ending_code`, set beside `finalStatus` at every terminal branch and
   * left null by every park. A terminal row reaching the `finally` with this
   * still null is a `break` that forgot to say how the run ended — it reads as
   * unknown, which is true, rather than as the default status's code.
   */
  let endingCode: RunEndingCode | null = null;
  let lastExit = 0;
  let workDir = workDirOf(run);
  let incompleteIteration = false;
  /** Set when the run is stepping aside rather than ending. */
  let pausedUntil: number | null = null;
  /**
   * Whether the ending this loop writes is the shutdown's, which is the only
   * thing that may set `restart_closed` on it. See `shutdownRuns`.
   */
  let closedByRestart = false;
  /**
   * Whether that park is waiting out a refusal, which is what `refusal_pauses`
   * counts.
   */
  let refusalPark = false;
  /** The next prompt should be the DONE pushback rather than the continuation. */
  let justRetriggered = false;
  /**
   * The window the last cycle of **this segment** ended on, for `startsFresh`.
   *
   * Zero at the top of a segment on purpose, which is what stops a picked-up
   * run from restarting its first cycle: nothing here has read a window yet,
   * and a run resumed after a park is already opening on the conversation it
   * left. `transientRetries`' reasoning — this is a fact about a stretch of
   * work, not about the run, and it is not worth a column.
   */
  let lastContextTokens = 0;
  let cyclesThisSegment = 0;
  let resumeRetried = false;
  /**
   * What `handBack` gave the next attempt, read once by its prompt. Cast so the
   * compiler does not narrow it to null for good: it is set inside `handBack`,
   * an assignment TypeScript does not follow out of a closure.
   */
  let handedBack = null as HandedMessage | null;
  /** Transient API failures retried since the last cycle that got through. */
  let transientRetries = 0;
  /**
   * Whether this segment has already said its workflow's guard had nothing to
   * read. Held here rather than on the row for the reason `transientRetries` is
   * — it is about this stretch of work, not about the run for ever — and it
   * keeps a twenty-cycle run from writing the same line twenty times.
   */
  let saidUnenforceable = false;

  /**
   * Take a session id as the run's own, and record it immediately.
   *
   * `session_id` used to be written only in the post-cycle UPDATE, so anything
   * that stopped a first cycle from *returning* — a spawn failure, a container
   * restart mid-cycle — left the column null however far the cycle had actually
   * got. Picking that run back up then had no session to resume and re-sent the
   * original task: a literal restart, with the previous attempt's work still on
   * the branch and nothing telling the new agent it was there.
   */
  const adoptSession = (sid: string | null) => {
    if (sid === sessionId) return;
    sessionId = sid;
    db().prepare("UPDATE runs SET session_id = ? WHERE id = ?").run(sid, id);
  };

  /**
   * Go back to a session this cycle's failed resume left, with the figure its
   * ledger stood at, both on the row in one statement.
   *
   * The baseline used to be restored in this frame only, while `adoptSession`
   * wrote the id — and the post-cycle UPDATE had already stored the failed
   * cycle's null, because the stream named another ledger. A segment that then
   * ended before the retry spawned (a guard, Stop, a park, a shutdown) left the
   * row naming the session with no figure to measure it from, so the next
   * pick-up banked its whole running total: $3 and $2 of work stored as $8.
   */
  const returnToSession = (sid: string | null, costUSD: number | null) => {
    sessionId = sid;
    sessionCostUSD = costUSD;
    db()
      .prepare("UPDATE runs SET session_id = ?, session_cost_usd = ? WHERE id = ?")
      .run(sid, costUSD, id);
  };

  /**
   * Give the attempt that replaces a cycle which did no work the message that
   * cycle was handed, on the row as well.
   *
   * The clear at the spawn rests on the cycle having had its message delivered,
   * and a `--resume` the CLI refuses with no turn has not: the measured refusal
   * writes no transcript, so neither the operator's note, the DONE pushback nor
   * the stopped-tasks note reached any model. The retry used to be sent the
   * continuation instead — the note dropped in silence, and a run that had said
   * DONE billed a cycle that said it again. On the row because a park before
   * the retry's spawn starts a segment from it. The stopped-tasks note stays in
   * this frame, `pendingPushback`'s way: read again, its boundary would be the
   * refused attempt's own `iteration` event, which nothing follows.
   */
  const handBack = (m: HandedMessage) => {
    followUp = m.followUp;
    pendingPushback = m.pendingPushback;
    justRetriggered = m.justRetriggered;
    handedBack = m;
    if (m.followUp !== null) {
      db()
        .prepare("UPDATE runs SET follow_up = ?, follow_up_is_note = ? WHERE id = ?")
        .run(m.followUp, m.followUpIsNote, id);
    }
  };

  /**
   * Park on the stacks this run is waiting to be answered about.
   *
   *
   * The caller sets `finalStatus`, where the compiler can see it: TypeScript
   * does not widen a narrowed `let` for an assignment inside a closure, so the
   * ending's `waiting-for-stack` branches would no longer typecheck.
   */
  const parkForStack = (asked: StackWaitRequest[]) => {
    // `reportedDone`'s trap from the `needs-review` branch: hydrated from the
    // row, so a break that does not clear it writes a stale DONE.
    reportedDone = false;
    // Refunded on `guard_refunds`' terms and for the default cap's sake —
    // see `MAX_STACK_WAITS_PER_RUN`. `request_stack` refuses at the bound,
    // so a charged park is reachable only for a run attached before it.
    if (stackWaits < MAX_STACK_WAITS_PER_RUN) iterations -= 1;
    stackWaits += 1;
    // The fact and nothing else: the run page's card already says what
    // the wait means, and the log and the lists need which stack.
    stopReason = `Asked for ${asked
      .map((wait) => `${wait.name} (${wait.binaries.join(", ")})`)
      .join("; ")}.`;
    log(id, stopReason);
  };

  const applyInterrupt = (it: Interrupt) => {
    const outcome = interruptOutcome(it);
    stopReason = outcome.reason;
    finalStatus = outcome.status;
    endingCode = outcome.ending;
    pausedUntil = outcome.resumeAt;
    closedByRestart = it.kind === "shutdown";
  };

  // Registered on the line before the `try`, so its `finally` is what takes it
  // off again: a shutdown waits on this entry, and one left behind holds a
  // later shutdown for its whole grace.
  const loop: RunLoop = { reconciled: 0 };
  runLoops.set(id, loop);

  // Everything that can throw belongs inside the try. Parsing the budget blob
  // outside it used to leave the row stuck at 'running' with the finally never
  // reached — which, now that a live row holds its folder, would block that
  // folder until the next restart.
  try {
    const budget = JSON.parse(run.budget) as BudgetPolicy & {
      permissionMode: PermissionMode;
    };
    const policy = normalizePolicy(budget);
    const settings = getSettings();

    // Fixed for the run, because it decides what the child is spawned with. A
    // Settings edit mid-run must not leave one cycle exporting and the next not,
    // which would read as the run's spend jumping backwards.
    // Claude Code's export, and never a Codex cycle's: that CLI's exporter is
    // not this app's ingest format, so the variables would be set for nothing
    // and the post-cycle "a paid cycle reported nothing" check would read a
    // Codex cycle as a broken export. A Codex run's live figure is its rollout.
    const liveSpendTelemetry = run.provider !== "codex" && needsLiveSpendTelemetry(policy);
    if (liveSpendTelemetry) {
      log(
        id,
        "Live spending limits are enforced from Claude Code's own per-request telemetry, which arrives while a cycle works. Expect a lag of a few seconds rather than an exact cut-off.",
      );
    }
    if (
      run.provider === "codex" &&
      policy.enforcement !== "between-cycles" &&
      policy.maxRunTokens !== null
    ) {
      log(
        id,
        "This run's token limit is read mid-cycle from Codex's own session file, on the live-guard tick, so expect it to stop a little past the limit rather than exactly at it. Its spending limit in dollars cannot act: Codex reports no cost.",
      );
    }

    // The board says who is doing the work before the work starts, not after.
    //
    // **At the run's start rather than at the first tool call**, which is the
    // decision to preserve. A claim written when a work cycle first calls
    // `list_my_tasks` is a claim a run never writes if the setting is off, if
    // the model never opens the tool, or if the cycle dies before it does — so
    // the operator's board would show `open` for work already in flight, and the
    // chat tool that exists to stop two agents taking one brief would be reading
    // it. Here it is a fact about the run having started, which is what
    // `run_tasks` records.
    //
    // Deliberately **not** gated on `taskboardForRuns`: the claim is this app
    // writing down what it just did, and the setting is about what an agent may
    // do. A run started from a task with the board switched off still holds it.
    //
    // Reached on every segment, and it asks only on the first: a pick-up that
    // claimed again would take back a task the run or the operator released.
    claimTasksForRun(id);

    // Once per segment for the Codex notice's reason: three things that differ
    // from a Claude run and that nothing else on the run's log would mention.
    if (run.provider === "local") {
      const signIn = getLocalSignIn();
      log(
        id,
        signIn
          ? `This run's work cycles run in Pi inside this install's sandbox and go to ${signIn.baseUrl} as ${run.model ?? signIn.model}, not to Anthropic. Their spend is unknown rather than $0, and the branch cannot land or be delivered until a frontier model's review approves it. Pi carries no Claude Code plugins, hooks or sub-agents. ${
              signIn.contextTokens === null
                ? `No context window was given at sign-in, so Pi assumes ${PI_DEFAULT_CONTEXT_TOKENS.toLocaleString("en-US")} tokens and compacts against that.`
                : `Pi is told the model's context window is ${signIn.contextTokens.toLocaleString("en-US")} tokens and compacts against that.`
            }`
          : "This run is a local-model run and the local provider is signed out, so its next work cycle will be refused. Sign in under Settings.",
      );
    }

    // The repository root proved again before a checkout is cut from it or its
    // `.git` is handed to a cycle's write set, and refused as an unproven
    // `workDir` is. It was proved inside the mount once, at creation, and
    // whatever can write the mount root can put a link at it since; through one,
    // `ensureWorktree` added this run's checkout from the repository it pointed
    // at, copied that repository's seed files in, and the cycle's sandbox could
    // write its `.git`. The per-spawn check below does not catch it for an
    // isolated run, whose `workDir` is a real slot under the store. `diff.ts` is
    // imported here rather than at the top for `handoffSeededRefusal`'s reason.
    const { repoPathFor } = await import("./diff");
    const repoRoot = run.repo_root === null ? null : repoPathFor(run.repo_root);
    if (run.repo_root !== null && repoRoot === null) {
      throw new Error(`Repository root changed underneath the run: ${run.repo_root}`);
    }

    if (run.isolation === "worktree" && run.worktree_path && repoRoot) {
      workDir = await ensureWorktree(run, repoRoot);
    }

    // Which of the operator's path-scoped rules this repository has no file
    // for: decided on a local run's first segment, once the checkout exists,
    // and read off the row by every later one (`piSkippedRules` has why it is
    // never decided per cycle). A folder git cannot list skips nothing, which
    // is the prompt every local run had before the column.
    let piSkippedRuleNames: string[] = [];
    if (run.provider === "local" && run.pi_skipped_rules === null) {
      const listed = await git(workDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
      if (listed.ok) {
        piSkippedRuleNames = piSkippedRules(piOperatorRules().rules, listed.stdout.split("\0").filter(Boolean));
      }
      db().prepare("UPDATE runs SET pi_skipped_rules = ? WHERE id = ?").run(JSON.stringify(piSkippedRuleNames), id);
      if (piSkippedRuleNames.length > 0) {
        log(
          id,
          `No file in this repository matches the paths of ${piSkippedRuleNames.join(", ")} in the operator's rules, so this run's work cycles are spawned without ${piSkippedRuleNames.length === 1 ? "it" : "them"}.`,
        );
      }
    } else if (run.provider === "local" && run.pi_skipped_rules !== null) {
      const stored: unknown = JSON.parse(run.pi_skipped_rules);
      piSkippedRuleNames = Array.isArray(stored) ? stored.filter((name): name is string => typeof name === "string") : [];
    }

    // After the checkout exists and before the first cycle, so the baseline is
    // the repository as this run found it. Only a run's first segment takes
    // one; a resumed or reopened run is compared against the same start.
    try {
      await recordGitDirBaseline(id, workDir);
    } catch (err) {
      log(
        id,
        `This run's repository git directory could not be read before its first work cycle, so its end cannot say what changed there: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // The credential this run's cycles get, chosen once from the *repository*
    // rather than from `workDir` — an isolated run's cwd is its checkout under
    // `.uf-worktrees`, which no operator writes a token entry for. Resolved
    // here rather than per cycle because it is process configuration, fixed at
    // boot, and a run whose token changed between cycles would be a run that
    // pushed from one repository and not another with nothing saying why.
    const github = githubTokenFor(run.repo_root ?? run.folder);

    // The files earlier runs on this repository opened most, and which arm of
    // the holdout this run is in. Here for `github`'s reason: once per segment,
    // synchronously, because what it is built from — runs created before this
    // one — cannot change while this one works. After `ensureWorktree`, because
    // every path it names is proved to exist in the checkout this run will have.
    // A run with isolation off is checked against its repository, which is
    // what the paths are relative to whatever subfolder its cycles start in —
    // proved again first, because it was proved inside the mount only at
    // creation, and every path is judged contained against wherever a link
    // planted there since points. One that fails gets no pointer.
    const repository = run.folder_repo ?? run.repo_root;
    if (repository) recordLiveSiblings(id, repository);
    const priorReads = priorReadsFor({
      runId: id,
      createdAt: run.created_at,
      repository: run.folder_repo ?? run.repo_root,
      root:
        run.isolation === "worktree" && run.worktree_path
          ? workDir
          : run.folder_repo === null
            ? null
            : repoPathFor(run.folder_repo),
      provider: run.provider,
      originRef: run.origin_ref,
      continuesRun: run.continues_run,
    });

    // The vault notes that bear on this run's task, and which arm of their
    // holdout it is in. Once per segment and only for a segment that opens a
    // conversation, because the block is orientation for a fresh one and a
    // resumed conversation already holds it; a fresh start later in the segment
    // is sent the same picks, since the task they were picked for has not
    // changed. Before the loop rather than beside `nextPrompt`, so that a Stop
    // pressed while the gate is answering is read by the loop's first check
    // and no cycle is spawned behind it.
    // The repository's own note first, for every run there rather than half,
    // because its sections are judged beside the vault's notes below and the
    // ones that bear on this task are inlined in both arms.
    const projectNote = sessionId === null ? projectNoteFor(id, run) : null;
    const vaultPointer = sessionId === null ? await vaultPointerFor(id, run, projectNote) : null;

    if (github.scope === "repository") {
      log(id, `GitHub credential scoped to ${github.key}`, { githubScope: github.key });
    } else if (github.scope === "none" && github.key !== null) {
      // Configured to have none, which is different from having none because
      // nothing was set — and the failure it produces looks identical: a `gh`
      // command refused inside a tool call.
      log(id, `No GitHub credential: ${github.key} is configured to get none`);
    }

    // Once per pick-up rather than per cycle, because `process.env` is fixed for
    // the life of this process: a line on every cycle would be the same line
    // eleven times. A reopened run says it again, and that is not redundant —
    // the container may have been recreated under a different compose file
    // since, which is the whole reason this is worth recording.
    //
    // These reach the agent whatever this app does (`CONTEXT_SHAPING_ENV`), and
    // until now nothing said so. A run whose agent compacted at a third of the
    // usual window looked identical to one that did not.
    const shaping = contextShapingEnv();
    if (shaping.length > 0) {
      log(
        id,
        `Context-shaping environment reaching this run's agent: ${shaping
          .map((v) => `${v.key}=${v.value}`)
          .join(", ")}. Set on this container, not by this app.`,
        { contextShapingEnv: shaping },
      );
    }

    // Same cadence and same reason as the line above: the server's own value
    // wins over the app's rule, and nothing else would say a run's agent waits
    // for its sub-agents for a length of time nobody set on the run.
    const operatorWait = operatorBackgroundWait(process.env);
    if (operatorWait !== null && run.provider !== "codex" && run.provider !== "local") {
      log(
        id,
        `${BACKGROUND_WAIT_ENV}=${operatorWait} is set on this container, so each ` +
          "work cycle waits that long for its background sub-agents and this app does " +
          "not shorten it to the run's time limit.",
        { backgroundWaitEnv: operatorWait },
      );
    }

    for (;;) {
      const preScan = interrupts.get(id);
      if (preScan) {
        applyInterrupt(preScan);
        break;
      }

      // A Codex run's fraction guards read the Codex account's own windows
      // (`codexGuardSnapshot`): Claude's transcripts describe a population a
      // Codex cycle is not in. Every other run reads Claude's, as before.
      const snapshot =
        run.provider === "codex" ? await codexGuardSnapshot() : await currentSnapshot();

      // A scan that could not read part of the tree answers with a short entry
      // list, and short understates every window below — which is the direction
      // that lets a guard admit a cycle it should have refused. Say so on the
      // run's own log, because the `budget` event beneath this one is
      // indistinguishable from a clean reading of a quiet week.
      // Not for a Codex run, whose windows above were read off no transcript.
      const scanFailures = run.provider === "codex" ? [] : lastScanReadFailures();
      if (scanFailures.length > 0) {
        log(
          id,
          `Budget evaluated against a partial transcript scan: ${scanFailures.length} ` +
            `${scanFailures.length === 1 ? "path" : "paths"} could not be read ` +
            `(${scanFailures[0].path}: ${scanFailures[0].message}). The window ` +
            `figures below are a floor.`,
          { readFailures: scanFailures.length },
        );
      }

      // Off the row on every pass rather than hydrated once, because the grant
      // is written there at the boundary below and the cycle it pays for is
      // the next pass — and off the row at all so a restart meets the cap the
      // run was already under. Held for the pass: the post-cycle cap check and
      // the live guard judge this cycle against the same figure that admitted
      // it, and nothing writes the column between here and that check.
      const grantedCycles = getRun(id)?.validation_cycles ?? 0;

      const verdict: BudgetVerdict = evaluateBudget(
        policy,
        snapshot,
        {
          iterations,
          spentUSD,
          spentTokens,
          spentGuardUSD: spentUSD + spentGuardEstUSD,
          spentGuardTokens: spentTokens + spentEstTokens,
          startedAt,
          pausedMs,
          // What this task has cost before. Read here rather than inside the
          // guard so `evaluateBudget` stays a pure function of numbers.
          costBaseline: costBaselineFor(run),
          grantedCycles,
        },
        Date.now(),
      );

      emit({
        runId: id,
        ts: Date.now(),
        kind: "budget",
        payload: {
          allowed: verdict.allowed,
          reason: verdict.allowed ? null : verdict.reason,
          code: verdict.allowed ? null : verdict.code,
          disposition: verdict.allowed ? null : verdict.disposition,
          // Whether the refusal above is one this run may be ended on. A
          // `no_ceiling` verdict is real and is recorded as one, and the run
          // carries on anyway — so without this the event says `allowed: false`
          // beside a cycle that then started, which reads as the log
          // disagreeing with itself.
          enforceable: enforceableForRun(verdict),
          meters: verdict.meters,
          weeklyFraction: snapshot.weekly.fraction,
          sessionFraction: snapshot.session.fraction,
          // How old the provider's percentage was, when that is what the two
          // fractions above came from. It is cached for five minutes and
          // served for up to an hour under a refusal, so without this a
          // verdict reached on an hour-old reading is indistinguishable in
          // the log from one reached a second after the window moved. Null is
          // "the reading was derived here, from transcripts", which has no age
          // to report — not "the reading was fresh".
          weeklyPlanAgeMs: planReadingAgeMs(snapshot, snapshot.weekly, Date.now()),
          sessionPlanAgeMs: planReadingAgeMs(snapshot, snapshot.session, Date.now()),
        },
      });

      // A refusal this run may not be ended on — `no_ceiling`, and only that:
      // the fraction guard's reading has gone, which on a stock install means
      // the provider's percentage was not readable this minute rather than the
      // operator having failed to configure anything. Carried past, the answer
      // this app already gives an instance limit it cannot read and a live
      // spending limit whose telemetry never arrived, because ending the run
      // instead turns one endpoint's outage into a stopped fleet. The condition
      // is refused where there is a person: every door a person presses that
      // makes a run or puts one back asks `windowGuardRefusal` (directly, or
      // through `fractionGuardRefusal`) before anything is created. The doors
      // are listed in docs/agent/budgets-and-guards/window-guard-doors.md, which
      // also names the later workflow creators (`advanceInstanceRound`,
      // `stepPass`, `settleBlock`'s emitted runs, `driveReviewItem`'s fix round)
      // that do not ask, on purpose.
      //
      // Not silent, and no longer a second sentence beside the record: the
      // event above carries `enforceable`, and both consumers read it — the
      // feed row says the guard could not be read and the run carried on, and
      // stdout gets `run.guard_unreadable` at `info`. That is per cycle and
      // true per cycle, which is what the latch here used to be protecting the
      // operator from writing twenty times.
      if (!verdict.allowed && enforceableForRun(verdict)) {
        stopReason = verdict.reason;
        if (verdict.disposition === "pause") {
          // The ordinary path for a well-behaved live-resume run: the cycle
          // finished on its own and the *next* one is what gets refused, so
          // nothing is thrown away.
          finalStatus = "paused";
          pausedUntil = verdict.resumeAt;
        } else {
          // Hitting a guard before any work happened is a different outcome
          // from running out mid-task; surface it distinctly so it is not
          // mistaken for a completed run.
          finalStatus = everWorked() ? "stopped" : "blocked";
          endingCode = guardEnding(verdict.code);
        }
        break;
      }

      // This run's own guards said yes; the *install* may still say no. Read
      // here for `enforceInstanceBudget`'s reason one scope wider — this is the
      // moment the run is about to commit to spending and nothing has been
      // spawned yet — and ahead of the workflow check because it is the widest
      // limit: a run refused by it would be refused whatever workflow it
      // belongs to, and halting a whole instance over a limit that is not about
      // that instance would take down blocks that are not the problem.
      const installReading = installBudgetReading();
      const installVerdict = installReading.verdict;
      if (installVerdict) {
        emit({
          runId: id,
          ts: Date.now(),
          kind: "budget",
          payload: {
            allowed: false,
            scope: "install",
            code: installVerdict.code,
            reason: installVerdict.reason,
            disposition: "stop",
            enforceable: true,
            meters: installVerdict.meters,
          },
        });
        stopReason = installVerdict.reason;
        finalStatus = everWorked() ? "stopped" : "blocked";
        endingCode = guardEnding(installVerdict.code);
        break;
      }

      // This run's own guards said yes; the workflow it belongs to may still
      // say no. Evaluated here, off the snapshot that was just read, because
      // this is the one moment a member is about to commit to spending and
      // nothing has been spawned yet — the "between nodes" check, which for the
      // default single-cycle run is literally between two blocks. A tripped
      // instance guard halts *every* member through `stopInstance`, this run
      // included, so what comes back is an interrupt on the next line rather
      // than a verdict to act on here.
      //
      // Imported here rather than at the top of the file: `workflows.ts`
      // imports this module for `createRun` and `stopRun`, and a static import
      // back would make the pair a cycle. This call is already inside an async
      // function, past the point where both modules are fully evaluated.
      const { enforceInstanceBudget, instanceHeadroom } = await import("./workflows");
      const instanceGuard = enforceInstanceBudget(id, snapshot);
      if (instanceGuard?.kind === "halted") {
        // One row, on the run whose check found it. The instance carries the
        // verdict for the workflow; this is what makes *this* run's log explain
        // why it stopped, rather than only naming the workflow that stopped it.
        emit({
          runId: id,
          ts: Date.now(),
          kind: "budget",
          payload: {
            allowed: false,
            scope: "workflow",
            code: instanceGuard.verdict.code,
            reason: instanceGuard.verdict.reason,
            disposition: "stop",
            meters: instanceGuard.verdict.meters,
          },
        });
      } else if (instanceGuard?.kind === "unenforceable" && !saidUnenforceable) {
        // Not acted on — see `INSTANCE_ENFORCEABLE_CODES` — but never silent: a
        // guard with nothing to read refuses nothing and looks exactly like a
        // guard that was never reached. Once per segment, not once per cycle.
        saidUnenforceable = true;
        log(
          id,
          `This run's workflow has a limit that cannot be enforced right now: ${instanceGuard.verdict.reason}`,
        );
      }

      // What the install's and the workflow's dollar limits leave this cycle, the
      // tighter of the two, read here off the figures the two checks above just
      // passed, so a limit already reached has ended the run before this and
      // what is read is positive. Read whether or not the run has a limit of its
      // own: the cycle is handed the smaller of the two (`cycleBudgetUSD`), and a
      // run's own limit larger than this headroom capped its telemetry above
      // it. Neither a Codex cycle nor a local one is handed a `--max-budget-usd`
      // at all. The reason it exists is the telemetry reading other runs are
      // judged by: a cycle is taken in it at most at its budget, and its ingest
      // token is in its own environment
      // (`docs/agent/metering/run-spend-readings.md`).
      //
      // Read once for the pass, here and not at the spawn, so the argv and the
      // row stamped below are one figure. It is stale by the awaits between,
      // and what other runs spend meanwhile is the overshoot a guard read once
      // at the door has always left.
      const cycleHeadroom =
        run.provider !== "codex" && run.provider !== "local"
          ? tighterHeadroom(installReading.headroom, instanceHeadroom(id))
          : null;

      // A session whose transcript is gone is restarted rather than resumed.
      // The pinned CLI deletes its own transcripts 30 days after they were last
      // written, and `sweepTranscripts` never lists a file the CLI removed
      // first, so `session_id` can outlive what it names. A `--resume` of it
      // exits 1 with a `result` event and no API call, which is not the shape
      // `looksLikeResumeFailure` retries, so each pick-up was charged a cycle
      // and ended `failed` on a bare exit code, because nothing on the row
      // changes. Both measured:
      // `docs/verification/run-lifecycle-resume-and-transcripts.md`. Dropped
      // by clearing the loop's session, `startsFresh`'s reason below: every
      // branch downstream already asks "is there a session", and the restart it
      // then takes, with `priorWorkNotice`, is the one a picked-up run gets.
      //
      // Only `absent` acts. A wrong working directory or an expired credential
      // leaves the file where it was, so both still reach the resume and end
      // the way they did. The first cycle of a segment only, for
      // `looksLikeResumeFailure`'s reason: later, the id is one this segment
      // just used. Claude Code's tree only: a Codex session is not one of its transcripts, and a local cycle
      // writes under its own config directory. Above the pre-spawn re-check
      // because this awaits a walk, and a Stop pressed during it must still win.
      //
      // A local cycle's session is a Pi session file in its own store, looked up
      // the way `buildPiArgs` will hand it over, so a store that lost it reads
      // as gone here rather than as a fresh session answering a continuation.
      //
      // Nor one whose header records another directory: Pi would work there
      // rather than in this cycle's (`piSessionStanding`).
      const piStanding =
        sessionId !== null && cyclesThisSegment === 0 && run.provider === "local"
          ? piSessionStanding(id, sessionId, workDir)
          : null;
      if (
        sessionId !== null &&
        cyclesThisSegment === 0 &&
        run.provider !== "codex" &&
        (run.provider === "local"
          ? piStanding !== null && piStanding.kind !== "resumable"
          : (await sessionTranscriptPresence(sessionId)) === "absent")
      ) {
        log(
          id,
          piStanding?.kind === "elsewhere"
            ? `Pi recorded this run's session (${sessionId}) in ${piStanding.cwd} and would work there rather than in ${workDir}, so this work cycle starts over from the task instead of resuming it. The work so far is still on disk.`
            : `${run.provider === "local" ? "Pi" : "Claude Code"} no longer has the transcript of this run's session (${sessionId}), so this work cycle starts over from the task instead of resuming it. The work so far is still on disk.`,
        );
        adoptSession(null);
        // Text this app resolved for that session — a pushback, a restart or
        // needs-review notice, a stack resume — describes a conversation that
        // is gone. The operator's note is kept, and `nextPrompt` appends it to
        // the task as it does for any pick-up with no session. Cleared on the
        // row as well, or a later segment of the new conversation delivers it.
        if (followUp !== null && run.follow_up_is_note === 0) {
          followUp = null;
          db().prepare("UPDATE runs SET follow_up = NULL WHERE id = ?").run(id);
        }
      }

      // Re-check before committing to a cycle. The guard at the top of the loop
      // ran before an `await` that takes seconds on a large ~/.claude, and
      // `stopRun` promises "it will not start another work cycle" for a stop
      // landing in exactly that window — without this the operator is told
      // spending stopped and is then billed for a whole further cycle. It is
      // also what picks up the halt above: an instance guard that tripped has
      // already signalled this run through the one door a stop goes through.
      const preSpawn = interrupts.get(id);
      if (preSpawn) {
        applyInterrupt(preSpawn);
        break;
      }

      // Every refusal that can stop a cycle before its child exists is taken
      // here, above the increment and the clears of `followUp` and
      // `pendingPushback` below. A cycle refused here was never spawned, so it
      // is charged no work cycle and its message is still undelivered: below
      // them, a one-cycle run refused at its first spawn could not be picked up
      // the way its own stop reason says to, and a pick-up's note was cleared
      // although nothing ever received it.
      //
      // Four are taken again below them, immediately before `runIteration`,
      // and refund instead: a stop, the slot, and both containment checks
      // here, for every run, isolated or not. Between here and there are
      // awaits — a Codex cycle's home, the TokenEconomizer catalog and the
      // seed's install-wide queue — and a Stop pressed in any of them was told
      // no further cycle would start, while a link planted at the slot, the
      // folder or the repository root in any of them is followed by the spawn.
      // Moving those awaits up here would not let the checks stay here: the
      // seed's `sessionId === null` gate reads the fresh-start decision below
      // the increment, and the synchronous stretch after the last await (the
      // argv, the read boundary's listing, the board's config file) is still
      // time another process can plant one in. So each gives back what the
      // increment and the clears took, with the `iterations -= 1` and
      // `handBack(handed)` a refused resume takes, before it stops or throws;
      // what none can give back is the cycle's `iteration` event. The checks
      // here stay as well, ahead of everything a cycle sets up.
      //
      // A run can last hours, and the working directory was validated once when
      // it was created. Re-checking before every spawn means a folder that has
      // since been replaced by a symlink out of the mount cannot be handed to a
      // process that writes files.
      const stillContained = resolveWorkspaceFolder(
        workDir,
        describeFolder(workDir).mountId,
      );
      if (stillContained !== workDir) {
        throw new Error(`Working directory changed underneath the run: ${workDir}`);
      }
      // And the repository root, whose `.git` the write set below names: an
      // isolated run's `workDir` is a slot under the store, which a link at the
      // repository root does not move.
      if (repoRoot !== null && repoPathFor(repoRoot) === null) {
        throw new Error(`Repository root changed underneath the run: ${repoRoot}`);
      }

      // The `pkill`/`killall` denial, for the provider that cannot carry it on
      // an argv. **The cycle is refused rather than degraded when it is not
      // there**, which is the one place this differs from the read guard and the
      // vault skill below: those degrade to a cycle that reads more or knows
      // less, and this would degrade to a cycle that can kill the server
      // supervising every run in flight. `codexRules.ts` carries what the file
      // is, why it is a file rather than a flag, and what it does not cover.
      let codexHomeEnv: Record<string, string> = {};
      if (run.provider === "codex") {
        const rules = prepareCodexRules();
        if (rules.kind === "unavailable") {
          throw new Error(
            `Refusing to spawn a Codex work cycle: ${rules.reason}`,
          );
        }
        // The operator's `~/.claude` rules, as the `AGENTS.md` Codex reads.
        // Degraded rather than refused, unlike the denial above: a cycle
        // without the operator's style rules still does its work, where one
        // without the denial could end every run in the container.
        const instructions = prepareCodexInstructions();
        if (instructions.kind === "unavailable") {
          log(id, `Codex is running this cycle without your ~/.claude rules: ${instructions.reason}`);
        }
        // A `CODEX_HOME` of the cycle's own, whose `config.toml` no other cycle
        // can reach before this cycle's trust write: with that write failing a
        // cycle loads its repository's `.codex/config.toml`, and in the shared
        // home any cycle could fail it for another (`codexCycleHome.ts`).
        // Refused, not degraded, since the shared home is what it replaces.
        const home = await prepareCodexCycleHome(id);
        if (home.kind === "unavailable") {
          throw new Error(`Refusing to spawn a Codex work cycle: ${home.reason}`);
        }
        codexHomeEnv = home.env;
      }

      // Read per cycle, so a sign-out reaches a parked run before its next cycle
      // rather than after it. Refused rather than degraded: without the sign-in
      // the only thing this cycle could do is go to Anthropic under a model id
      // Anthropic does not have, or under the operator's plan, which is the one
      // thing a local run exists not to spend.
      let local: { signIn: LocalSignIn; model: string } | null = null;
      if (run.provider === "local") {
        const signIn = getLocalSignIn();
        if (!signIn) {
          throw new Error(
            "Refusing to spawn a local-model work cycle: the local provider is signed out. Sign in under Settings and reopen the run.",
          );
        }
        // Before the charge, like the sign-in: an install that cannot confine a
        // Pi cycle refuses every one of them, and `piSandboxRefusal` says why.
        // The per-run write set is checked again at the argv, where it exists.
        const refusal = piSandboxRefusal({
          confinement: currentSandbox().state,
          restrictsEgress: currentManagedConfinement().restrictsEgress,
          writableRoots: [],
        });
        if (refusal) throw new Error(`Refusing to spawn a local-model work cycle: ${refusal}`);
        local = { signIn, model: run.model ?? signIn.model };
      }

      // The executable, resolved here and handed to `runIteration`. `spawnCommand`
      // throws for a `CLAUDE_BIN` or `CODEX_BIN` that resolved to nothing at boot,
      // and thrown from inside `runIteration` that arrived below the increment and
      // the clear: a cycle charged and a note consumed for a child that never
      // existed. Resolved with no argv, so `runIteration` puts the cycle's own
      // after it and the PATH rule stays `spawnCommand`'s.
      //
      // The adapter is chosen here for the same reason and is the one binding the
      // cycle is built and read with: the executable, the flags and the parser of
      // what comes back are one choice, and splitting them is how a cycle ends up
      // spawned as one CLI and read as another.
      const adapter = selectCycleAdapter(run.provider);
      const launcher = spawnCommand(adapter.bin, []);

      // Node's `spawn` throws on a NUL byte in any argument. The argv is not
      // built until after the increment, so the texts `nextPrompt` joins into its
      // one prompt argument are read here, where a refusal still charges nothing
      // and leaves the note on the row to be replaced.
      const nulText = (
        [
          ["The task", run.prompt],
          ["The message this cycle would carry", followUp],
          ["The check's pushback", pendingPushback],
          ["The isolation preamble", run.isolation === "worktree" ? settings.isolationPreamble : null],
          ["The continued-work prompt", settings.continuedWorkPrompt],
          ["The continuation prompt", settings.continuationPrompt],
          ["The done-pushback prompt", settings.donePushbackPrompt],
        ] as const
      ).find(([, text]) => text?.includes("\0"));
      if (nulText) {
        throw new Error(
          `Refusing to spawn a work cycle: ${nulText[0]} contains a NUL byte, which a process argument cannot carry. Replace it and reopen the run.`,
        );
      }

      // Read before the increment below: what the next prompt needs to know is
      // how much this run had already been charged for *before* the cycle it is
      // about to open, which is what says whether opening with the task again
      // is a first attempt or a restart on top of existing work.
      const priorCycles = iterations;
      iterations += 1;

      // Drop the resume when the conversation this cycle would inherit is
      // already past what the operator is willing to pay for on every turn of
      // it. Done *here*, by clearing the loop's own session id, rather than by
      // teaching `nextPrompt` and `buildArgs` a second mode: every branch
      // downstream already asks "is there a session", and the cycle-1 path it
      // then takes — the task again, under `priorWorkNotice`, pointed at the
      // branch the work is on — is the handoff a picked-up run already gets.
      // Inventing a second way to say the same thing is how the two drift.
      //
      // The old session id is written off with it, and that is the intended
      // reading rather than a loss: `adoptSession` overwrites the column with
      // whatever this cycle opens, so a spawn that fails here leaves the run
      // reopening into the same restart it was about to make anyway.
      // Read into a local so the line below can name it: `startsFresh` takes
      // the null and answers false for it, but a message that quotes the
      // threshold has to have one to quote.
      const freshStartAt = settings.freshStartContextTokens;
      if (
        freshStartAt !== null &&
        startsFresh({
          sessionId,
          contextTokens: lastContextTokens,
          threshold: freshStartAt,
          justRetriggered,
          followUp,
        })
      ) {
        // On the run's own log, because nothing else would ever mention it. A
        // cycle that opened fresh looks, from every page in this app, exactly
        // like a cycle that resumed — same run, same branch, same counter — and
        // the one visible difference is a bill that moved for no stated reason.
        log(
          id,
          `Starting this work cycle fresh rather than resuming: the last one ended on about ${Math.round(lastContextTokens / 1000)}k tokens of context, past the ${Math.round(freshStartAt / 1000)}k this install restarts at. The task is sent again and the work so far is on disk; nothing of the previous conversation carries over.`,
        );
        adoptSession(null);
      }

      // Read for a Claude Code cycle only: a Codex or Pi cycle's stream has no
      // such events, so the answer would be null at the price of a query.
      const backgroundNotice = handedBack
        ? handedBack.backgroundNotice
        : run.provider === "codex" || run.provider === "local"
          ? null
          : previousCycleStoppedTasksNotice(id);
      handedBack = null;
      const handed: HandedMessage = {
        followUp,
        followUpIsNote: run.follow_up_is_note,
        pendingPushback,
        justRetriggered,
        backgroundNotice,
      };
      const prompt = nextPrompt({
        sessionId,
        followUp,
        justRetriggered,
        task: run.prompt,
        isolationPreamble:
          run.isolation === "worktree" ? settings.isolationPreamble : null,
        priorCycles,
        worktreeBranch:
          run.isolation === "worktree" ? run.worktree_branch : null,
        continuedFrom:
          run.continues_run && run.isolation === "worktree" && run.worktree_branch
            ? {
                runId: run.continues_run,
                branch: run.worktree_branch,
                base: run.worktree_base,
              }
            : null,
        continuedWork: settings.continuedWorkPrompt,
        priorReads:
          priorReads?.arm === "pointer" && priorReads.paths.length > 0
            ? priorReadsNotice(priorReads.paths)
            : null,
        vaultPointer:
          vaultPointer?.arm === "pointer" && vaultPointer.picks.length > 0
            ? vaultPointerNotice(vaultPointer.picks, vaultPointer.vaultRoot)
            : null,
        projectNote: projectNote
          ? projectNoteNotice(projectNote.note, projectNote.vaultRoot, vaultPointer?.projectPicks ?? [])
          : null,
        continuation: settings.continuationPrompt,
        donePushback: settings.donePushbackPrompt,
        // Consumed here and cleared below, exactly as `followUp` is: a verdict
        // buys one cycle and says its piece into that cycle, and a run that
        // parks or crashes after this point has already had it delivered.
        validation: pendingPushback,
        backgroundNotice,
        // Read off the same policy the loop's own exits read, so the promise
        // the opening prompt makes and the rule that ends the run cannot drift:
        // `continueAfterDone` is the flag at 6862 that sends a DONE agent back
        // in, and `maxIterations === 1` is the cap at 6883 that ends the run
        // before a second cycle could exist.
        endsOnDone: !policy.continueAfterDone && policy.maxIterations !== 1,
      });
      justRetriggered = false;

      // Cleared here rather than after the cycle returns, because this is the
      // point of no return for the message: a run that parks, crashes or is
      // killed from here on has already had it delivered, and replaying it on
      // the next pick-up would say the same thing twice into a conversation
      // that has already acted on it. Except a cycle that did no work, which
      // delivered nothing and gives `handed` back to its replacement.
      pendingPushback = null;
      if (followUp !== null) {
        followUp = null;
        db()
          .prepare("UPDATE runs SET follow_up = NULL, follow_up_is_note = 0 WHERE id = ?")
          .run(id);
      }

      emit({
        runId: id,
        ts: Date.now(),
        kind: "iteration",
        payload: {
          n: iterations,
          prompt,
          resuming: sessionId,
          // The holdout's record, on every cycle that opened a conversation for
          // a run the pointer considered: the arm and how many files it had to
          // name, in both arms. The arm is `inHoldout(id)` and recomputable for
          // ever; whether there was anything to show is not, once the logs it
          // was ranked from are swept, so it is written down here beside the
          // prompt it shaped.
          ...(sessionId === null && priorReads
            ? {
                priorReads: {
                  arm: priorReads.arm,
                  // The count stays a count, so a row from before the list was
                  // logged and one after read the same way; the list is beside it.
                  paths: priorReads.paths.length,
                  files: priorReads.paths,
                  // Whether the arm is this run's own draw or its chain's: a
                  // continuation is dealt the arm of the run it carries on.
                  basis: priorReads.basis,
                  // Which fixed ranking the list came from, and when it was taken.
                  treatment: priorReads.treatment,
                },
              }
            : {}),
          // The vault pointer's record, on the same cycles and for the same
          // reason. `paths` rather than a count, because whether a run then
          // opened a named note is the first thing a read-back asks, and the
          // tool events it is matched against carry paths.
          ...(sessionId === null && vaultPointer
            ? {
                vaultPointer: {
                  arm: vaultPointer.arm,
                  paths: vaultPointer.picks.map((p) => p.path),
                  costUsd: vaultPointer.costUsd,
                  // What the gate was shown and why it named what it did: the
                  // abstention rate is the share of runs whose outcome is one of
                  // the `none-` kinds, and `root` is what a later `Read` is
                  // tested against to say it went into the vault.
                  candidates: vaultPointer.candidates,
                  outcome: vaultPointer.outcome,
                  failure: vaultPointer.failure,
                  root: vaultPointer.vaultRoot,
                },
              }
            : {}),
          // In both arms, so a read-back of the pointer's holdout can tell a
          // read of the repository's note, which every run was shown, from a
          // read of a judged pick.
          ...(sessionId === null && projectNote
            ? {
                projectNote: {
                  path: projectNote.note.path,
                  root: projectNote.vaultRoot,
                  facts: (vaultPointer?.projectPicks ?? []).map((p) => p.id),
                },
              }
            : {}),
        },
      });

      // Taken here rather than immediately before the spawn so the row and this
      // frame agree on one instant. What sits between is `buildArgs` and one
      // containment check, and the direction of the error is the safe one: the
      // bound can only reach further into this cycle's own telemetry, never
      // back into the previous cycle, whose figures the UPDATE below has
      // already folded into `spent_usd`.
      const cycleStartedAt = Date.now();
      // The earlier of the two, so a cycle that follows one whose boundary was
      // never reached — a park's resume — reads the verdicts that landed in between. Still read once: the
      // boundary that reads them clears this, and every later cycle starts
      // after that read.
      const verdictsSince = Math.min(verdictsUnreadSince ?? cycleStartedAt, cycleStartedAt);
      verdictsUnreadSince = verdictsSince;

      // Frozen here for the same reason: the limit this cycle is spawned
      // with is derived from it, and the two `+=` lines after the cycle
      // returns move it. Held so the branch that reports a cycle stopped at
      // its limit can say what that limit was rather than recomputing it
      // from a total that now includes the cycle itself.
      const spentGuardBeforeCycle = spentUSD + spentGuardEstUSD;

      // The same fact as the event above, on the row. The event only reaches a
      // page that is streaming this one run's log; everything that renders a
      // run as a *row* — the runs list, the run's own stat block — reads the
      // row, and until this was written it said `iterations = 0` for the whole
      // of the first cycle. Cleared in the post-cycle UPDATE below, so between
      // cycles it is null rather than naming a cycle that has already returned.
      //
      // `active_started_at` travels with it because a workflow instance's guard
      // reads this run's in-flight spend and has nowhere else to learn where the
      // cycle began — see the column's note on `RunRow`. `active_budget_usd`
      // with it, off the same three inputs `buildArgs` is handed below, so the
      // cap on that reading is the argv's own figure. Null on the cycles whose
      // argv carries none: a local one (see `maxRunCostUSD` below), a Codex
      // one, whose CLI takes no such flag, and a Claude run with no limit of its
      // own when neither the install nor its workflow has a dollar limit.
      db()
        .prepare(
          "UPDATE runs SET active_iteration = ?, active_started_at = ?," +
            " active_budget_usd = ? WHERE id = ?",
        )
        .run(
          iterations,
          cycleStartedAt,
          local || run.provider === "codex"
            ? null
            : cycleBudgetUSD(
                policy.maxRunCostUSD,
                spentGuardBeforeCycle,
                cycleHeadroom?.leftUSD ?? null,
              ),
          id,
        );

      // Resolved per cycle, for the reason the sandbox policy below is: a run
      // outlives the plugin list it started under, and each stored path is
      // re-proved contained at the moment it is used rather than trusted from
      // when it was switched on.
      const plugins = enabledPluginDirs();
      if (plugins.missing.length > 0) {
        // On the run's own log rather than left to be inferred. An agent that
        // stops receiving a plugin behaves exactly like one that never had it,
        // so nothing else in this app would ever mention it.
        log(
          id,
          `Enabled plugin${plugins.missing.length === 1 ? "" : "s"} not loaded for this cycle — no longer inside a workspace mount, or no longer a plugin directory: ${plugins.missing.join(", ")}`,
        );
      }
      for (const broken of plugins.broken) {
        log(
          id,
          `Enabled plugin not loaded for this cycle — its manifest is refused: ${broken.path} (${broken.error})`,
        );
      }

      // Same cycle, same reason, and deliberately *not* the run-scoped
      // `settings` a few lines up: the switch and the mount behind it are read
      // afresh here so that both reach a run already in flight, which is what
      // the plugin switch beside it does and what the settings page says both
      // of them do. The contrast with `liveSpendTelemetry` is the point — that
      // one is pinned for the run because changing it mid-run would make the
      // run's own spend appear to jump backwards, and nothing here has that
      // property.
      const vaultSkill = prepareVaultSkill();
      if (vaultSkill.kind === "unavailable") {
        log(
          id,
          `Vault skill not loaded for this cycle — ${vaultSkill.reason}. This cycle answers from its own knowledge instead.`,
        );
      }

      // Same cycle and the same argument, with one difference worth stating:
      // this one is safe to move under a run in flight in a way the file price
      // list next door is not. A hook is code the CLI runs, not text in the
      // cached prefix, so an operator switching it off because a run is
      // fighting it gets that at the next cycle and pays nothing for the
      // change.
      const readGuard = prepareReadGuard();
      if (readGuard.kind === "unavailable") {
        log(
          id,
          `Read guard not loaded for this cycle — ${readGuard.reason}. This cycle may re-read files it has already read.`,
        );
      }

      // Off the segment's `settings` rather than a fresh read, unlike the read
      // guard above: the plugin's slash commands are listed in the session's
      // system prompt, so switching it between two cycles of one run would cost
      // a full rewrite of the cached prefix at the resume.
      const tokenEconomizer = tokenEconomizerFor(settings, run.provider);
      if (tokenEconomizer.kind === "unavailable") {
        log(id, `TokenEconomizer not loaded for this cycle — ${tokenEconomizer.reason}.`);
      } else if (tokenEconomizer.kind === "ready") {
        const teEnv = childEnv(tokenEconomizer.env);
        await ensureTokenEconomizerCatalog(teEnv, childCredentials());
        // The plugin applies a deny list only to the checkout whose session
        // produced it, and this repository's work is spread across reused
        // worktree slots, so a slot would otherwise wait for a list of its own.
        // Before a new session only: a resumed one meeting a changed tool list
        // pays to write its whole cached prefix again.
        if (
          sessionId === null &&
          run.isolation === "worktree" &&
          settings.tokenEconomizerToolprune === "auto"
        ) {
          // Asked here and again by the seed once its turn in the queue comes:
          // `te` runs in the slot and writes its settings file, and the awaits
          // since the containment check above, the catalog's and the queue's,
          // are where a link can have been planted there.
          const slotStands = () => isSlotDirectory(workDir);
          const seed: SlotSeed = slotStands()
            ? await seedTokenEconomizerSlot({
                slot: workDir,
                slotStands,
                env: teEnv,
                credentials: childCredentials(),
              })
            : { kind: "slot-gone" };
          if (seed.kind === "slot-gone") {
            log(id, `TokenEconomizer's deny list was not copied into this checkout: ${slotGoneReason(workDir)}.`);
          } else if (seed.kind === "seeded") {
            log(
              id,
              `TokenEconomizer: this checkout now leaves out ${seed.tools.length} tool${seed.tools.length === 1 ? "" : "s"} this repository's runs have not used (${seed.tools.join(", ")}). \`te toolprune restore\` gives them back.`,
            );
          } else if (seed.kind === "failed") {
            log(
              id,
              `TokenEconomizer's deny list was not copied into this checkout — ${seed.reason}. This cycle loads every tool.`,
            );
          }
        }
      }

      // The board's tool surface for this cycle, or nothing at all.
      //
      // Read per cycle rather than fixed for the run, the read guard's rule
      // rather than `liveSpendTelemetry`'s: an operator who has just decided an
      // unattended agent should not be writing to their database gets that at
      // the next cycle rather than at the next restart. What it costs is one
      // cold prefix on that cycle, because `TASKBOARD_NOTICE` leaves the
      // appended system prompt with it — `buildArgs` carries why that is the
      // right way round.
      //
      // The **file** is per cycle even though the token it holds is per run.
      // A cycle killed mid-flight leaves one config behind, which the `finally`
      // below removes; a per-run file would be a live capability sitting on disk
      // across every park and resume the run takes.
      const taskboard = prepareRunTaskboard(id, run.provider);
      if (taskboard.kind === "unavailable") {
        log(
          id,
          `Taskboard tools not loaded for this cycle — ${taskboard.reason}. This cycle cannot complete or file a task.`,
        );
      }

      // What this cycle may write, if anything confines it at all. Read per
      // cycle rather than per run for the reason the containment check above is:
      // a run outlives the policy it started under, and an operator who has
      // just switched one on gets it at the next cycle rather than at the next
      // restart. `workDir` and `repoRoot` are the locals the checks above
      // re-proved, not the row: an isolated run's checkout is assigned after
      // the row is read, and the repository root was proved only at creation.
      const sandbox = sandboxSettings({ kind: "run", workDir, repoRoot });
      const confinement = currentSandbox().state;
      if (sandbox.kind === "unconfined" && confinement !== "none") {
        // The one shape this can take on an install that asked for a sandbox: a
        // path the CLI would drop from a write set, so there is no per-run set
        // at all. Said on the run's own log rather than left to be inferred —
        // the install-wide policy still applies and the cycle still works, which
        // is exactly why nothing else here would ever mention it.
        log(
          id,
          `No per-run write set for this cycle: ${sandbox.reason}. The install's managed sandbox policy still applies; this run is not confined to its own checkout.`,
        );
      }

      // `adapter` is the one chosen above, off the row rather than off anything
      // in this segment's own state, so a run picked up after a restart is
      // spawned as what it was created as.
      const argOptions: Parameters<CycleAdapter["buildArgs"]>[0] = {
        prompt,
        model: local ? local.model : run.model,
        permissionMode: budget.permissionMode ?? "acceptEdits",
        resumeSessionId: sessionId,
        pluginDirs: plugins.dirs,
        // Read-only unless this run's workspace is the vault: `vaultWritableBy`.
        vaultSkill:
          vaultSkill.kind === "ready"
            ? {
                ...vaultSkill,
                writable: vaultWritableBy(vaultSkill.vaultPath, { workDir, repoRoot }),
              }
            : null,
        readGuardDir: readGuard.kind === "ready" ? readGuard.pluginDir : null,
        tokenEconomizerDir: tokenEconomizer.kind === "ready" ? tokenEconomizer.pluginDir : null,
        // On every cycle including a resumed one, `--plugin-dir`'s rule: the
        // CLI restores no MCP config on `--resume`, so a version of this that
        // passed it once would leave cycle two of every run without the board
        // and nothing would say so.
        taskboard:
          taskboard.kind === "ready"
            ? { mcpConfigPath: taskboard.mcpConfigPath }
            : taskboard.kind === "headers"
              ? { mcpUrl: MCP_SELF_URL, headersPath: taskboard.headersPath }
              : null,
        isolated: run.isolation === "worktree",
        // On every cycle including a resumed one, for `--plugin-dir`'s reason
        // and with a sharper edge: the CLI restores no `--allowedTools` on
        // `--resume`, so a version of this that granted once would leave cycle
        // two of a run unable to invoke a tool cycle one used — and the symptom
        // is a permission refusal inside a tool call, which reads as the model
        // choosing not to do the thing.
        //
        // Install-wide and never per run: `14-stack-object-model.md` §7 found
        // all three doors a per-run selector could attach to closed by name,
        // and the narrowing that matters is the stack author's `deny`.
        stackGrants: stackGrants(),
        // Read per cycle, `taskboardForRuns`' rule: switching it off reaches a
        // run in flight at its next cycle rather than at its next start.
        codexNetworkAccess: getSettings().codexNetworkAccess,
        // Written out as the guard's own expression rather than passed as one
        // number, because `buildArgs` is where the subtraction is tested and
        // because the two halves have to be read together: this is the figure
        // the pre-cycle check compared a few lines up, not `runs.spent_usd`.
        // Never on a local cycle: `--max-budget-usd` would be enforced against
        // Claude Code's price for a model it cannot price, which ends a cycle
        // on a figure nobody was charged.
        maxRunCostUSD: local ? null : policy.maxRunCostUSD,
        spentGuardUSD: spentGuardBeforeCycle,
        // Null for a local cycle for the reason above, which `cycleHeadroom`
        // already is.
        headroomUSD: cycleHeadroom?.leftUSD ?? null,
        // The run's own frozen copy, so every cycle — including one a restart
        // picks up hours later — opens as exactly the agent the operator started
        // it with, whatever has happened to the registry since. A copy rather
        // than an id is what makes that true, and it matters more now than it
        // did while the definition was merely being offered: an agent deleted
        // between cycle 3 and cycle 4 would leave cycle 4 selecting a name
        // nothing defines, which the CLI refuses at the spawn.
        agent: parseRunAgent(run.agent),
        // The row's own copy, on every cycle including a resumed one — the same
        // shape as `--plugin-dir` above and for a second reason on top of it.
        // `--resume` restores no `--append-system-prompt`, so a cycle that
        // omitted this would simply stop being told what a file costs; and
        // regenerating it here instead of reading it would change the cached
        // prefix mid-run, which costs more than the notice saves. Never
        // `fileCostNotice(...)` at this line.
        fileCostNotice: run.file_cost_notice,
        // The row's own copy, for the price list's reason and never recomputed
        // here: the CLI restores no `--append-system-prompt` on `--resume`, and a
        // reading taken now rather than at creation could differ from the one
        // cycle one was spawned with.
        tmpdirNotice: run.tmpdir_notice,
        // Off the same `settings` read every prompt on this run comes from, so
        // it is fixed for the segment rather than per cycle. It changes only
        // what reaches the log — it is not a capability, nothing acts on it,
        // and the guards are unaffected either way.
        forwardSubAgentText: settings.forwardSubAgentText,
        // Off the same segment-fixed `settings` read, and from nowhere else on
        // purpose: no proposal, template, agent or workflow node carries an
        // effort, so nothing the orchestrator chat writes can move it. A local
        // run reads its own field; `cycleEffort` says why.
        effort: cycleEffort(run.provider, settings),
        // Codex's own scale, from the same segment-fixed read and for the
        // same reason; `buildArgs` ignores it and `buildCodexArgs` ignores
        // `effort`, so neither level can reach the other CLI.
        codexEffort: settings.codexRunEffort,
        // Inside the argv the adapter builds rather than appended to it after
        // the fact, which is where it used to be. The paths are the same for
        // every provider and the flag that carries them is not — a `--settings`
        // overlay for Claude Code, a repeated `--add-dir` for Codex — so a push
        // out here put a flag `codex exec` rejects on every Codex spawn.
        //
        // And not quite the same paths: Codex's sandbox builds mount points
        // inside every root it is given, so its list is reshaped rather than
        // copied — see `codexWritableRoots` for the three entries it changes.
        writableRoots:
          run.provider === "codex"
            ? codexWritableRoots(sandbox, agentWritableStackStateDirs())
            : sandboxWritableRoots(sandbox, confinement),
        // Off the Claude write set and withheld with it. Per cycle for the
        // write set's reason, and for the vault's: the skill is re-proved each
        // cycle, and a cycle without it has no vault to read back.
        readBoundary: cycleReadBoundary({
          workspaceRoots: WORKSPACE_SLOT_PATHS,
          writableRoots: sandboxWritableRoots(sandbox, confinement),
          workDir,
          repoRoot: run.repo_root,
          folderRepo: run.folder_repo,
          vaultPath: vaultSkill.kind === "ready" ? vaultSkill.vaultPath : null,
          // At spawn, so an entry made later in the cycle stays readable to it
          // until the next cycle's listing. A listing that throws ends the run
          // rather than spawning a cycle with a boundary nobody checked.
          listDirectory: (dir) => fs.readdirSync(dir, { withFileTypes: true }),
        }),
        // On every cycle, sandbox or none: the checkout's own
        // `.claude/settings.json` can otherwise send this cycle's credential,
        // and the usage figures, to a host the repository names.
        // `PINNED_CYCLE_ENV` has the measurements.
        envPins: cycleEnvPins(cycleEnv({}, null)),
        // The same temporary directory `writeSet` names, and for the same
        // reason in the file tools' terms: it is where scratch goes, and the
        // overlay refuses every file-tool write outside a working directory.
        scratchDir: os.tmpdir(),
        // Ignored by Claude Code, which has no such flag. See `runIteration`
        // for why the file is preferred over the stream where it exists, and
        // why it is removed before the spawn rather than after the read.
        lastMessageFile: lastMessageFileFor(id),
        // The same path `runIteration` spawns in, below. Claude Code takes its
        // workspace from `cwd`, so the path needs no flag for that; for an
        // isolated run `buildArgs` also passes it as `--project-config-root`,
        // so a linked worktree does not read its main checkout's untracked
        // `.claude/` (`docs/agent/security/project-config-discovery.md`).
        // `codex exec` resolves its workspace — and therefore what
        // `workspace-write` grants — from `-C`.
        workDir,
      };

      // A local cycle's Pi: its own config directory, written now, and the
      // sandbox its whole process runs in, built from the same write set and
      // read boundary a Claude cycle's `Bash` is handed above. Declared out
      // here so the `finally` below removes the directory on every path.
      let piDir: PiCycleDir | null = null;
      if (adapter === PI_ADAPTER && local) {
        const writableRoots = argOptions.writableRoots ?? null;
        const managed = currentManagedConfinement();
        const refusal = piSandboxRefusal({ confinement, restrictsEgress: managed.restrictsEgress, writableRoots });
        if (refusal || writableRoots === null) {
          throw new Error(`Refusing to spawn a local-model work cycle: ${refusal ?? "it has no write set"}`);
        }
        const standing = sessionId === null ? null : piSessionStanding(id, sessionId, workDir);
        if (standing !== null && standing.kind !== "resumable") {
          // Checked before the prompt on a segment's first cycle; this is a
          // session that vanished, or whose directory moved, between two cycles
          // of one segment. Refused rather than started fresh: the prompt
          // already built is a continuation, and answered with no conversation
          // behind it the cycle would do something nobody asked for.
          throw new Error(
            standing.kind === "elsewhere"
              ? `Refusing to spawn a local-model work cycle: Pi recorded session ${sessionId} in ${standing.cwd} and would work there rather than in ${workDir}.`
              : `Refusing to spawn a local-model work cycle: Pi's session ${sessionId} is no longer in ${PI_SESSIONS_DIR}.`,
          );
        }
        const sessionFile = standing?.kind === "resumable" ? standing.file : null;
        piDir = preparePiCycleDir({
          runId: id,
          signIn: local.signIn,
          model: local.model,
          placeholderToken: LOCAL_TOKEN_PLACEHOLDER,
          mcpToken: taskboard.kind === "pi" ? taskboard.token : null,
          appendedPrompt: piSystemPrompt(argOptions, taskboard.kind === "pi"),
          gateRules: piGateRules(piCycleDenials(argOptions)),
          skippedRules: piSkippedRuleNames,
        });
        argOptions.pi = piCycleArgs({
          piDir,
          sessionFile,
          writableRoots,
          readBoundary: argOptions.readBoundary ?? null,
          vault: argOptions.vaultSkill ?? null,
          readsOnly: argOptions.permissionMode === "plan" || argOptions.permissionMode === "default",
          managed,
        });
      }
      const args = adapter.buildArgs(argOptions);

      // Captured before the spawn, because `adoptSession` may move `sessionId`
      // while the child is still running.
      const resumeTarget = sessionId;
      const usedResume = resumeTarget !== null;

      // A Codex cycle's running tokens and context come off its session
      // rollout as it is written (`codexRollout.ts`). Begun before the spawn,
      // so a resumed thread's earlier cycles are behind the line this cycle's
      // reading starts from and are never counted again.
      if (run.provider === "codex") beginCodexCycle(id, resumeTarget);

      // Registered for exactly as long as a child exists. The closure reads
      // this function's own locals, which stay alive because it is suspended on
      // the await below — no database round trip, no second copy of progress.
      //
      // `spentUSD` and `spentTokens` are *not* among the things that move while
      // it is registered: both come from the CLI's terminal `result` event,
      // folded in below after `runIteration` returns, by which point the
      // `finally` has removed this entry. They are the completed cycles' total
      // and nothing else. The in-flight cycle is added from telemetry, which is
      // the only source that reports one run's spend before that run's cycle
      // ends — bounded by `cycleStartedAt` so the cycles that already reported
      // through `result` are not counted twice.
      if (policy.enforcement !== "between-cycles") {
        liveGuards.set(id, {
          policy,
          progress: () => {
            // A Codex cycle exports no telemetry; its in-flight tokens are its
            // rollout's, and its money is nothing, never a guess.
            const inFlight = liveSpendTelemetry
              ? telemetrySpendSince(id, cycleStartedAt)
              : run.provider === "codex"
                ? codexInFlightSpend(id)
                : NO_TELEMETRY_SPEND;
            return {
              // The loop increments before it spawns, so the cycle in flight is
              // the one the pre-cycle guard has just authorised. Reporting it as
              // already used would make the first live tick kill it immediately.
              iterations: iterations - 1,
              // Reported spend stays what the CLI itself measured, so the run
              // page never shows an estimate as the run's cost.
              spentUSD,
              spentTokens,
              spentGuardUSD: spentUSD + spentGuardEstUSD + inFlight.costUSD,
              spentGuardTokens: spentTokens + spentEstTokens + inFlight.tokens,
              startedAt,
              pausedMs,
              // Without it a granted cycle reads as over its cap, and since
              // `iterations` is checked first and is not live-enforceable, the
              // tick would skip the run — leaving that cycle's spend and time
              // unguarded mid-flight.
              grantedCycles,
            };
          },
        });
        startLiveTicker();
      }

      // Unconditional, unlike the block above: the occupancy series is a
      // reading of every run, not an opt-in about budgets.
      contextWatches.set(id, { sessionId: () => sessionId, iteration: () => iterations });
      startLiveTicker();

      let res: IterationResult;
      // What the rollout recorded of this cycle, taken in the `finally` below so
      // it is read once the child is gone and used after `res` says whether
      // Codex reported the cycle itself.
      let codexCycleEnd: ReturnType<typeof endCodexCycle> = null;
      try {
        // The slot again, with no `await` between this and the spawn: the
        // containment check above came before a Codex cycle's home, the
        // TokenEconomizer catalog and the seed's install-wide queue, and through
        // a link planted in any of them the child would work with `acceptEdits`
        // in the link's target under a write set made from the slot's path.
        // Inside the `try` so the `finally` below takes down what was set up for
        // a child that never existed, and refunded first, because this and the
        // containment checks after it are below the increment and the clears
        // (the comment above `stillContained` says why they cannot sit above).
        //
        // A stop first, `preSpawn`'s promise kept across the same awaits: the
        // seed's queue alone can hold a cycle here for minutes, and a Stop in
        // them was told "cancelled" and then billed the whole cycle, applied
        // only at its end. Ahead of the refusals, so a run the operator stopped
        // ends `stopped` rather than as a containment failure.
        const stoppedBeforeSpawn = interrupts.get(id);
        if (stoppedBeforeSpawn) {
          iterations -= 1;
          handBack(handed);
          applyInterrupt(stoppedBeforeSpawn);
          break;
        }
        if (run.isolation === "worktree" && !isSlotDirectory(workDir)) {
          iterations -= 1;
          handBack(handed);
          throw new Error(
            `Refusing to spawn this work cycle: ${slotGoneReason(workDir)}. It was not spawned, so it was not counted against the run's limit.`,
          );
        }
        // `stillContained`'s two checks again, for every run: an isolation-off
        // run's `workDir` is its folder, which nothing above re-proves after
        // the awaits, and `ensureSandboxMountPoints` makes and re-owns a
        // `.claude/` as root in whatever a link there points at. Caught rather
        // than thrown through, so the refund is taken before the refusal.
        let workDirMoved: string | null = null;
        try {
          const resolved = resolveWorkspaceFolder(workDir, describeFolder(workDir).mountId);
          if (resolved !== workDir) workDirMoved = `it now resolves to ${resolved}`;
        } catch (err) {
          workDirMoved = err instanceof Error ? err.message : String(err);
        }
        if (workDirMoved !== null) {
          iterations -= 1;
          handBack(handed);
          throw new Error(
            `Refusing to spawn this work cycle: its working directory ${workDir} changed underneath the run (${workDirMoved}). It was not spawned, so it was not counted against the run's limit.`,
          );
        }
        if (repoRoot !== null && repoPathFor(repoRoot) !== repoRoot) {
          iterations -= 1;
          handBack(handed);
          throw new Error(
            `Refusing to spawn this work cycle: its repository root ${repoRoot} changed underneath the run. It was not spawned, so it was not counted against the run's limit.`,
          );
        }
        res = await runIteration(
          id,
          workDir,
          args,
          adapter,
          launcher,
          liveSpendTelemetry,
          // Off the same `settings` read the prompts come from, so it is fixed
          // for this stretch of work rather than moving under a cycle already
          // in flight — `forwardSubAgentText`'s rule one argument over.
          cycleSilenceMs(settings.maxCycleSilenceMinutes),
          (sid) => {
            // A resume that comes back under a different id is recorded rather
            // than treated as a failure: which of the two Claude Code reports
            // for a `--resume` is its business, and this app has never observed
            // it against a real CLI. What is not acceptable is adopting it
            // silently — every later cycle resumes whatever landed here, and a
            // run that quietly changed conversation looks, from outside,
            // exactly like one that restarted.
            if (resumeTarget && sid !== resumeTarget && sessionId === resumeTarget) {
              log(id, changedSessionNotice(run.provider, resumeTarget, sid));
            }
            adoptSession(sid);
            if (run.provider === "codex") noteCodexThread(id, sid);
          },
          run.isolation === "worktree",
          github.token,
          local ? currentManagedConfinement().credentialEnvVars : null,
          // The baseline `cycleSpendOf` banks this cycle against below, handed
          // over so the feed's "cycle done" row agrees with it.
          resumeTarget !== null && sessionCostUSD !== null
            ? { sessionId: resumeTarget, costUSD: sessionCostUSD }
            : null,
          // Worked out at the spawn, where the remainder of a time limit is
          // known, and never for Codex, whose CLI has no such wait. `startedAt`
          // and `pausedMs` are the very figures the duration guard reads.
          run.provider === "codex" || run.provider === "local"
            ? null
            : backgroundWaitCeiling({
                operatorValue: operatorBackgroundWait(process.env),
                maxDurationMinutes: policy.maxDurationMinutes,
                startedAt,
                pausedMs,
                now: Date.now(),
              }).value,
          tokenEconomizer.kind === "ready" ? tokenEconomizer.env : {},
          codexHomeEnv,
        );
      } finally {
        liveGuards.delete(id);
        contextWatches.delete(id);
        // The last reading of a Codex cycle, so one shorter than the tick that
        // samples it still leaves a point on the run's context chart.
        if (run.provider === "codex") {
          codexCycleEnd = endCodexCycle(id);
          if (codexCycleEnd) {
            sampleCodexContext(
              id,
              iterations,
              codexCycleEnd.reading,
              codexCycleEnd.advanced,
              codexCycleEnd.freshThread,
            );
          }
        }
        // The child is gone by here on every path this `finally` is reached by,
        // including a kill, so the file has no reader left. The token inside it
        // outlives the cycle — it is the run's, revoked in the loop's own
        // `finally` — which is exactly why the file must not: a config left on
        // disk is a live capability a sibling agent sharing this uid could read.
        if (taskboard.kind === "ready") removeMcpConfig(taskboard.mcpConfigPath);
        if (taskboard.kind === "headers") removeMcpConfig(taskboard.headersPath);
        if (piDir) {
          const left = releasePiCycleDir(piDir.dir);
          if (left) log(id, `After this local work cycle: ${left}`);
        }
        // After `endCodexCycle`, which reads the rollout through the shared
        // home rather than this one. A cycle that started a thread keeps its
        // home as the anchor of the path Codex recorded for it, which a resume
        // looks the thread up by (`releaseCodexCycleHome`).
        if (run.provider === "codex") {
          const left = await releaseCodexCycleHome(id, sessionId !== resumeTarget);
          if (left) log(id, `After this Codex work cycle: ${left}`);
        }
      }

      cyclesThisSegment += 1;
      lastExit = res.exitCode;
      await stampCycleCommits(id, run, workDir, local ? local.model : run.model);

      // What this cycle cost, as against what its session has cost so far.
      // `res.costUSD` is the running total from the first cycle onwards, so
      // every reader below takes `cycleSpend.costUSD` instead.
      const cycleSpend = cycleSpendOf({
        sessionCostUSD,
        resumedSessionId: resumeTarget,
        reportedSessionId: res.sessionId,
        reportedUSD: res.costUSD,
      });
      const sessionCostBeforeCycle = sessionCostUSD;
      sessionCostUSD = cycleSpend.sessionCostUSD;

      // Claude Code only: the startup shapes are measured on that CLI (a Codex
      // startup failure is unmeasured). Asked here and not where the exit is
      // handled, because the refund below reads it too and so does
      // `incompleteIteration`.
      const startupSentence =
        run.provider === "codex" || run.provider === "local" ? null : startupFailureSentence(res);
      // Whether the CLI refused before it called the API, so the cycle the loop
      // charged at the spawn is handed back. `refusedWithoutApiCall` has the
      // measurements and the conditions.
      const madeNoApiCall = refusedWithoutApiCall(
        res,
        cycleSpend.costUSD,
        startupSentence,
        usedResume,
      );

      // Say so when the live spend guard was blind. Exporting is configured by
      // `telemetryEnv`, but nothing guarantees the records arrive — an ingest
      // that fails leaves `telemetrySpendSince` returning zero, and a guard
      // reading zero refuses nothing while looking exactly like a guard that
      // was simply never reached. Checked here because this is the first point
      // with something to compare against: the CLI's own figure for the cycle
      // the ticker was watching.
      if (liveSpendTelemetry && res.sawResult && cycleSpend.costUSD > 0) {
        const reported = telemetrySpendSince(id, cycleStartedAt);
        if (reported.requests === 0) {
          log(
            id,
            `This work cycle cost $${cycleSpend.costUSD.toFixed(2)} and reported no telemetry, so the live spending limit had nothing to read while it ran. It was enforced between cycles only.`,
          );
        }
      }

      // **Whether this cycle's spend is a measurement at all.** Claude Code
      // reports `total_cost_usd` and this app records it as fact; `codex exec`
      // reports token counts and no money, so `res.costUSD` is a zero that means
      // "not known" rather than "nothing". The two must not be added together —
      // `docs/agent/architecture.md` forbids summing populations — and the
      // difference between them is invisible in the number itself, which is why
      // it is asked here rather than inferred anywhere downstream.
      const spendIsMeasured = providerRecordsSpend(run.provider);

      // The `+=` is unchanged for a provider that measures, and skipped for one
      // that does not. Adding a zero would be arithmetically identical and is
      // still not what happens: `runs.spent_usd` is a figure the run page and
      // the repository rollups present as measured, and a run whose every cycle
      // added an unmeasured zero would read as one that has been watched and
      // found to cost nothing. `stopReason` below says so in words instead.
      if (spendIsMeasured) spentUSD += cycleSpend.costUSD;
      // Tokens *are* measured on both — `turn.completed.usage` is counts and
      // nothing else — so this is unconditional and is the only figure a Codex
      // run reports about its own consumption.
      spentTokens += res.tokens;
      // Assigned rather than latched, unlike `incompleteIteration` below: what
      // the next cycle would inherit is what *this* cycle ended on, and a cycle
      // that reported no usage at all leaves the previous reading standing
      // rather than resetting it — `startsFresh` refuses on a zero either way,
      // and the last real reading is the better guess of the two.
      if (res.contextTokens > 0) lastContextTokens = res.contextTokens;
      // Latched, not assigned: a cycle that died before reporting its cost
      // leaves the run's total understated for the rest of the run, and a
      // later cycle that reports normally does not undo that.
      //
      // Not for a cycle that provably called no API: a startup failure told by
      // an empty stdout reports no result either, and "this run's spend is
      // understated" beside "this work cycle did not call the API" is a
      // contradiction an operator reads one sentence apart.
      incompleteIteration ||= !res.sawResult && !madeNoApiCall;
      // No `sessionId = res.sessionId` here: the stream callback above already
      // adopted it, the moment it was reported rather than once the cycle
      // returned. Re-reading it from the result would be a second write path
      // saying the same thing later.

      // The cycle died before Claude Code reported what it cost, so the two
      // `+=` lines above added nothing. Recover an estimate from the transcripts;
      // it is held apart from `spent_usd` and reported as an estimate.
      //
      // Two figures, and which one goes where is the point: `costUSD` is what
      // the run reports and what `spent_usd_est` stores, `costGuardUSD` is what
      // the next pre-cycle check and the next `--max-budget-usd` remainder are
      // computed from. They differ wherever `guardCostOf` prices dearer than
      // `costOf`, and the unpriced model is the case where taking the first for
      // both leaves the guard at zero.
      //
      // Gated on the provider too, and not only for tidiness: it reads Claude
      // Code's own transcripts under `CLAUDE_HOME`, keyed by session id. A Codex
      // run's session id names a thread in `$CODEX_HOME/sessions`, which this
      // scan does not look at, so it would answer "no transcripts, therefore no
      // spend" — a nothing that is indistinguishable from a measurement.
      //
      // **A Codex cycle has the same hole and a different way to fill it.**
      // `turn.completed` is the only thing that put its tokens in `spentTokens`
      // above, so a cycle the live `run_tokens` guard killed, that Stop or the
      // silence deadline ended, or that ended in `turn.failed`, added nothing
      // although its rollout had recorded every request. `maxRunTokens` is the
      // one spending guard a Codex run has and it is read from
      // `spentTokens + spentEstTokens`, so a run stopped at 120,500 tokens of a
      // 100,000 limit crossed it again on every reopen. The rollout's running
      // total is the figure `turn.completed` would have carried, and it goes
      // where Claude's reconciled estimate goes — apart from the reported
      // column, which stays what Codex itself said — and into the guard.
      if (
        !res.sawResult &&
        run.provider === "codex" &&
        codexCycleEnd !== null &&
        codexCycleEnd.reading.tokens > 0
      ) {
        spentEstTokens += codexCycleEnd.reading.tokens;
        loop.reconciled += 1;
        log(
          id,
          `Codex ended this work cycle before it reported its usage, so ${codexCycleEnd.reading.tokens.toLocaleString()} tokens are counted from the thread's session log rather than reported.`,
        );
      }
      if (!res.sawResult && spendIsMeasured) {
        const recovered = await reconcileKilledCycle(sessionId, cycleStartedAt);
        if (recovered) {
          spentEstUSD += recovered.costUSD;
          spentGuardEstUSD += recovered.costGuardUSD;
          spentEstTokens += recovered.tokens;
          loop.reconciled += 1;
        }
      }

      db()
        .prepare(
          "UPDATE runs SET iterations = ?, spent_usd = ?, spent_tokens = ?," +
            " spent_usd_est = ?, spent_tokens_est = ?, session_id = ?," +
            " session_cost_usd = ?, done_retriggers = ?, active_iteration = NULL," +
            " active_started_at = NULL, active_budget_usd = NULL WHERE id = ?",
        )
        .run(
          iterations,
          spentUSD,
          spentTokens,
          spentEstUSD,
          spentEstTokens,
          sessionId,
          sessionCostUSD,
          doneRetriggers,
          id,
        );

      // Did the CLI summarise this run's conversation while the cycle ran?
      //
      // Read here rather than watched for, and after the row is written rather
      // than before it. The CLI compacts a `-p` session unprompted. 2.1.319's
      // stream does announce it (`system:status`, then a
      // `system:compact_boundary` carrying no `version` and no `timestamp`;
      // measured 2026-11-08), but only the transcript's `compact_boundary`
      // record names the CLI version `compactionNotice` compares against, and
      // the timestamp this read is bounded by — so this is a reading of a
      // completed compaction, arriving a couple of minutes after the fact, and not a
      // warning that one is about to happen. Nothing here acts on it: no
      // threshold, no flag, no guard, no `sessionId` cleared. A `PreCompact`
      // hook is the only way to learn it in advance and nothing in this app
      // needs to, because nothing here is allowed to intervene.
      //
      // After the cycle has returned, which is what makes the file complete:
      // a turn only reaches a transcript when Claude Code flushes it, and by
      // this point the child has exited. Bounded by `cycleStartedAt` so a
      // resumed session's copied-forward boundaries are not re-reported at the
      // end of every later cycle — `reconcileKilledCycle`'s bound, for its
      // reason.
      //
      // Before the interrupt check below, so a cycle an operator stopped still
      // says what happened to its conversation. An interrupt landing during
      // this read is still caught: the check reads `interrupts` afterwards.
      try {
        const compactions = await readCompactions(sessionId, {
          from: cycleStartedAt,
          to: Date.now(),
        });
        if (compactions.length > 0) {
          // Off this cycle's own argv rather than a list of what this app
          // injects, so a cycle spawned without plugins reports no skills and a
          // future flag reports itself as unclassified.
          const injections = injectionFates(args);
          for (const boundary of compactions) {
            log(id, compactionNotice(boundary, injections), {
              compaction: {
                trigger: boundary.trigger,
                preTokens: boundary.preTokens,
                postTokens: boundary.postTokens,
                durationMs: boundary.durationMs,
                cliVersion: boundary.cliVersion,
              },
            });
          }
        }
      } catch (err) {
        // Said rather than swallowed, and it does not fail the cycle. A read
        // that returned nothing quietly would be indistinguishable from a
        // conversation that was never compacted, which is the exact failure
        // this whole reading exists to remove.
        log(
          id,
          `Could not read this run's transcript for compactions: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      // Before the exit-code test, because a killed child closes with a null
      // code that reads as -1. Judging that as a crash would file every stop —
      // operator or guard — as a red `failed` run.
      const postCycle = interrupts.get(id);
      if (postCycle) {
        applyInterrupt(postCycle);
        // A cycle the live guard cut short is refunded to the counter: the
        // resume continues this same conversation rather than starting fresh
        // work, and charging it would mean `live-resume` with a single work
        // cycle could only park and then stop at `cycles` without ever
        // finishing. Only here — `applyInterrupt`'s other two call sites run
        // *before* the increment above, and refunding there would discount a
        // cycle that completed.
        //
        // Bounded by `MAX_PAUSES_PER_RUN`, counted on the row and written with
        // `iterations` in the ending below, because every cut ends a segment
        // and a local would restart at zero each time. It used to be bounded by
        // nothing: a run whose cycle is longer than its guard's share of a
        // window was cut and refunded every window, never reached its cycle
        // cap, and parked for ever. Past the bound the cut cycle stays charged,
        // so guard cuts add at most that many billed invocations to what
        // `maxIterations` buys.
        if (postCycle.pause && guardRefunds < MAX_PAUSES_PER_RUN) {
          guardRefunds += 1;
          iterations -= 1;
        } else if (
          postCycle.pause &&
          policy.maxIterations !== null &&
          iterations >= policy.maxIterations + grantedCycles
        ) {
          // A charged cut that reaches the cap is a run that can never work
          // again, so it ends here, on the verdict the pre-cycle guard and
          // `sweepPaused` would both reach. Parked, it held its folder and its
          // checkout for up to a whole 5-hour window before the sweeper read
          // that verdict, and everything queued behind it waited that long for
          // a run that was already over. `grantedCycles` is this pass's figure,
          // the one that admitted the cycle just cut.
          stopReason = cycleCapReason(policy.maxIterations, grantedCycles);
          finalStatus = "stopped";
          endingCode = "cycle_cap";
          log(id, stopReason);
        }
        break;
      }

      // This run's own spending limit, reached inside the cycle rather than
      // between two of them. The ordering is load-bearing in both directions.
      //
      // *After* the interrupt check, because an operator stop or a guard kill
      // that landed while this cycle was finishing is a decision this app made
      // about the run, and the first interrupt wins everywhere else too.
      //
      // *Before* the refusal test, and that is the expensive one to get wrong.
      // The CLI latches its own summary of a non-success `result` into
      // `apiError`, so this cycle arrives at that test carrying a sentence
      // about a budget — and `isUsageLimit` matches "reached your … limit"
      // loosely on purpose, because the provider's own wall labels its windows
      // per model and per window. A limit this app handed over would then be
      // read as the subscription allowance running out, and under `live-resume`
      // the run would park and wait hours for an allowance to refill that has
      // nothing to do with why it stopped. `isUsageLimit` excludes `spend` and
      // `credit` by name for that reason; it cannot also exclude every wording
      // of a budget, and it should not have to when the CLI states the cause in
      // a field.
      //
      // Not a failure and not a retry: the cycle did the work it could afford,
      // reported its cost through `result` like any other, and stopping is the
      // whole point. `stopped` is the word the pre-cycle `run_cost` verdict
      // already ends a run with, and the cycle stays charged to `iterations`
      // because it happened.
      if (res.subtype === "error_max_budget_usd") {
        // Which limit the cycle was handed, asked the way `buildArgs` decided
        // it: a run with $95 of its own limit left under an install with $5 left
        // was stopped at the install's, and naming its own would send the
        // operator to raise a limit that did not bind.
        const cutAtHeadroom =
          cycleHeadroom !== null &&
          cycleBudgetIsHeadroom(policy.maxRunCostUSD, spentGuardBeforeCycle, cycleHeadroom.leftUSD)
            ? cycleHeadroom
            : null;
        stopReason = cutAtHeadroom
          ? `This work cycle was given the $${cutAtHeadroom.leftUSD.toFixed(
              2,
            )} left of ${
              cutAtHeadroom.scope === "install"
                ? "the install's rolling spending limit"
                : "this workflow's spending limit"
            } of $${cutAtHeadroom.limitUSD.toFixed(2)}, and Claude Code stopped it there.`
          : policy.maxRunCostUSD !== null
            ? `This work cycle was given what was left of this run's $${policy.maxRunCostUSD.toFixed(
                2,
              )} spending limit after the $${spentGuardBeforeCycle.toFixed(
                2,
              )} already spent, and Claude Code stopped it there.`
            : "Claude Code stopped this work cycle at a spending limit of its own.";
        // Into the log as well as onto the row. Every other way a run ends puts
        // a sentence in the stream — a refusal emits `error`, a tripped guard
        // emits `budget` — and a run that simply changed status with the reason
        // only on the row reads, in the pane the operator is watching, like a
        // cycle that stopped for no stated reason at all. Not a `budget` event:
        // that shape is an `evaluateBudget` verdict, and this rule was enforced
        // by the CLI rather than decided here.
        log(id, stopReason);
        finalStatus = "stopped";
        // Whichever limit it was handed, since the CLI only enforced what this
        // app gave it: the install's or the workflow's when that was the smaller,
        // where the cycle ended where the pre-cycle guard would have ended the
        // run and so records that ending, and otherwise the run's own.
        // `cli_budget` is left for a limit nobody here set.
        endingCode = cutAtHeadroom
          ? cutAtHeadroom.scope === "install"
            ? "guard:install_cost"
            : "workflow_guard"
          : policy.maxRunCostUSD !== null
            ? "guard:run_cost"
            : "cli_budget";
        break;
      }

      // Before the exit-code test for the same reason the interrupt check is:
      // a refusal kills the cycle non-zero, and testing the code first files
      // the provider's decision as the agent crashing. It also has to come
      // before the DONE test below, because a refusal that exits 0 would
      // otherwise match nothing and re-spawn straight back into the wall.
      const refusal = res.apiError ?? refusalInStderr(res.stderrTail);

      // A transient error the CLI recovered from is not a refusal at all, and
      // this is the difference between the two halves of the same fault. When a
      // stream drops after some blocks have been yielded, Claude Code finalises
      // the partial response with an ordinary `end_turn` and carries the cycle
      // on: the `<synthetic>` turn saying `Connection closed mid-response` is
      // then a *warning about a completed cycle*, followed by a clean `result`
      // and exit 0. `apiError` latches on first sight and nothing downstream
      // asked whether the cycle went on to succeed, so a run whose work cycle
      // finished was still being ended by the marker it left behind.
      //
      // Both conditions are load-bearing. Success is read from the CLI's own
      // verdict — its `result` event, a success subtype and a zero exit — never
      // inferred from the text. And an allowance refusal is excluded by name,
      // because a wall that somehow exits 0 must still stop the run rather than
      // re-spawn into itself; that is the whole reason this test sits ahead of
      // the exit-code test.
      const recovered =
        refusal !== null &&
        res.sawResult &&
        !res.isError &&
        res.exitCode === 0 &&
        !isUsageLimit(refusal) &&
        isTransientApiError(refusal);
      if (recovered) {
        log(
          id,
          `Claude Code reported an API error and recovered from it within the work cycle: ${refusal}`,
        );
      }

      if (refusal && !recovered) {
        // A dropped connection is neither the wall nor the agent's doing, and
        // it clears in seconds — so it is retried here rather than parked or
        // reported as a failure. The wall is named first because an exhausted
        // allowance is not something backing off five seconds can fix.
        const kind = refusalKind(refusal, run.provider);
        const limited = kind === "allowance";
        const plan = refusalDisposition({
          kind,
          // Not `pause_count`, which counts guard parks too — see
          // `MAX_PAUSES_PER_RUN`.
          pauseCount: run.refusal_pauses ?? 0,
          transientRetries,
        });
        const retrying = plan.action === "retry";
        // Both answers below that keep the run alive refund this cycle, and a
        // refunded cycle has to be counted where `ranWorkCycle` reads if it did
        // anything. Spend is the evidence, not the turn count: the pinned CLI
        // reports `num_turns: 1` for an API error on a cycle's first turn
        // (`docs/verification/run-lifecycle-resume-and-transcripts.md`,
        // 2026-10-06). Tokens as well as
        // dollars, because a provider that reports no money still counts them.
        const spentBeforeRefusal = cycleSpend.costUSD > 0 || res.tokens > 0;
        // Jittered, so twenty-five runs meeting one failure at one instant do
        // not re-spawn as one wave — see `transientBackoffMs`.
        const backoff = plan.action === "retry" ? transientBackoffMs(plan) : 0;

        emit({
          runId: id,
          ts: Date.now(),
          kind: "error",
          payload: {
            // The log line renders `message`, and this event had none — so the
            // one entry that says why a run died read `✗ undefined`, with the
            // actual sentence only on the row's stop reason.
            message:
              plan.action === "retry"
                ? `${refusal} — retrying in ${Math.round(backoff / 1000)}s (${
                    transientRetries + 1
                  } of ${maxRetriesFor(plan.kind)}).`
                : refusal,
            apiError: refusal,
            exitCode: res.exitCode,
            usageLimit: limited,
            waiting: plan.action === "park",
            retrying,
          },
        });

        if (retrying) {
          transientRetries += 1;
          // Refunded for the same reason a parked cycle is: the loop increments
          // before it spawns, so this cycle has already been charged for a turn
          // that never completed. Left charged, a run with `maxIterations: 1`
          // could only ever retry into its own cycle cap.
          iterations -= 1;
          if (spentBeforeRefusal) workedRefunds += 1;
          // And this segment still has not completed a cycle, which is exactly
          // what `cyclesThisSegment` counts. Without the matching decrement a
          // retry that fails to resume the session is no longer the segment's
          // first cycle, so `looksLikeResumeFailure` stops recognising it and
          // the run reports "exited with code 1" instead of naming the session.
          cyclesThisSegment -= 1;
          await waitUnlessInterrupted(id, backoff);
          continue;
        }

        if (plan.action === "park") {
          // Not `snapshot.session.endsAt`. This snapshot predates the cycle, so
          // it is clean of *this* refusal — but a run that woke at an early
          // boundary and was refused again scans a tree that already holds the
          // previous refusal's zero-token record, and that record opens a block
          // of its own reading as a window five hours out.
          // The ladder is the refusal count's too: a guard park between two
          // refusals is not a second refusal in a row.
          //
          // A Codex run's boundary is its own provider's reset instant instead:
          // the snapshot above was built from Codex's reading, which has no
          // transcript blocks to take a spending window from, so the Claude
          // rule would always fall through to the ladder. The reading is asked
          // for fresh, because the cached one may predate the wall.
          let boundary: number | null;
          if (run.provider === "codex") {
            invalidateCodexUsage();
            boundary = codexWallBoundary(await codexUsage(), Date.now());
          } else {
            boundary = lastSpendingWindowEnd(snapshot);
          }
          pausedUntil = refusalResumeAt({
            boundary,
            pauseCount: run.refusal_pauses ?? 0,
            now: Date.now(),
          });
          stopReason =
            run.provider === "codex"
              ? "Codex refused the work cycle: the ChatGPT plan's usage limit is reached. " +
                "Waiting for it to reset."
              : "Claude refused the work cycle: the subscription allowance is used up. " +
                "Waiting for it to refill.";
          finalStatus = "paused";
          refusalPark = true;
          // Refunded for the same reason a guard-interrupted cycle is: the
          // provider refused it, partway or before it began.
          iterations -= 1;
          if (spentBeforeRefusal) workedRefunds += 1;
          break;
        }

        stopReason = refusalStopReason(plan.cause, refusal, run.provider);
        finalStatus = "failed";
        endingCode = "refusal";
        break;
      }

      // Reached only when this cycle was not cut short by a transient failure,
      // which is what makes the count above "in a row": a run that meets one
      // blip an hour must never accumulate its way to a stop.
      transientRetries = 0;

      if (res.exitCode !== 0 || res.isError) {
        // A resumed cycle can be refused before it does any work. One retry
        // covers a transient failure. A second identical one is the session
        // itself, and the honest move is to stop and name the command rather
        // than quietly start a fresh session and lose the conversation the
        // resume existed to keep. A session a kill truncated mid-turn is not
        // one of these on the pinned CLI, whatever this branch was written for:
        // measured, it pairs the dangling `tool_use` with a synthetic
        // interrupted result and resumes.
        //
        // `usedResume && cyclesThisSegment === 1` is exactly "this segment
        // opened by resuming a session an earlier one left behind": no cycle in
        // this segment has completed yet, so the id can only have come off the
        // row. It deliberately no longer also requires the earlier segment to
        // have ended in a *pause* — a truncated session is a truncated session
        // whether a guard parked the run or a crash ended it, and a run picked
        // up by hand after a crash may never have parked at all — a pick-up
        // neither adds to `pause_count` nor clears it — so that condition
        // excluded the one case an operator is watching.
        // Asked first, and Claude Code only: the shape is measured on that CLI
        // (a Codex startup failure is unmeasured). A cycle the CLI refused to
        // start did not fail to *resume* — its argv or its configuration was
        // the problem, which a second spawn repeats and `claude --resume` does
        // not carry — so it is the plain exit with the CLI's sentence, retried
        // by nobody. Whether it said so on stderr or in a `result`'s
        // `startup_failure_reason` is `startupFailureSentence`'s to tell.
        const looksLikeResumeFailure =
          usedResume &&
          cyclesThisSegment === 1 &&
          startupSentence === null &&
          cycleDidNoWork(res);
        if (looksLikeResumeFailure && !resumeRetried) {
          resumeRetried = true;
          iterations -= 1;
          cyclesThisSegment = 0;
          // Back to the id this cycle was asked to resume. A cycle that failed
          // this test did no work at all, so anything the stream named — an
          // empty session the CLI opened before giving up — is worth less than
          // the conversation the retry exists to get back into.
          // And the figure that session's ledger stood at, for the same reason.
          returnToSession(resumeTarget, sessionCostBeforeCycle);
          handBack(handed);
          log(
            id,
            "Resuming the previous session failed before it did any work. Trying once more.",
          );
          continue;
        }
        stopReason = exitStopReason(
          run.provider,
          res.exitCode,
          looksLikeResumeFailure ? resumeTarget : null,
          startupSentence ?? res.errorText,
        );
        // The loop incremented before it spawned, and a resume the CLI refused
        // for a deferred call whose server is gone or for a transcript it would
        // not open — the retry above's second refusal — or a start it refused
        // for its argv or its configuration, made no API call. It ends the run,
        // so nothing here repeats it — but every pick-up while the cause is
        // still there repeats it, and each press charged a cycle that bought
        // nothing until the cap itself refused the next one.
        // `refusedWithoutApiCall` has the measurement and the conditions. Not
        // counted in `workedRefunds`, which is for refunds of a cycle that spent
        // something: this one is the opposite, and `ranWorkCycle` must go on
        // reading it as a cycle in which nothing happened.
        if (madeNoApiCall) {
          iterations -= 1;
          stopReason +=
            " This work cycle did not call the API, so it was not counted against the run's limit.";
        }
        finalStatus = "failed";
        endingCode = looksLikeResumeFailure ? "resume_failed" : "exit_code";
        break;
      }

      // A run that asked for a stack parks here, below every rung that is a
      // statement about the machine and above every one that is a statement
      // about the task. Below, because a stop, a refusal or a dead child keeps
      // its meaning whatever the agent asked for — `failed` and `stopped` are
      // not turned into a wait. Above, because whatever this cycle said about
      // the task was said without the tool it asked for: a `NEEDS_REVIEW` is
      // usually the wall the stack is meant to clear, a `DONE` is premature,
      // and the cycle cap below would end on the default of one cycle a run
      // that is about to be given the thing it was missing. A claim for the
      // validator to check is left in flight for the same reason — the boundary
      // that would act on its verdict is the one this run is not crossing, and
      // `verdictsUnreadSince` carries this cycle's start across the park so the
      // first boundary after the resume is the one that does.
      //
      // Asked of the record rather than of anything the agent said, so a model
      // that calls `request_stack` and then carries on working still parks, and
      // one that only says it needs a tool does not.
      const asked = stackWaitOf(id);
      if (asked.length > 0) {
        parkForStack(asked);
        finalStatus = "waiting-for-stack";
        break;
      }

      // What this cycle's last turn said about the task, if anything. The
      // precedence between the two tokens lives in `cycleEnding` rather than
      // here, so the branch below and the test that pins it cannot disagree.
      const ending = cycleEnding(res.finalText);

      // Below every test above it, and that placement is the whole decision.
      // Everything above is a statement about the *machine* — a person stopping
      // the run, a limit the CLI enforced, the provider refusing, the child
      // dying — and this is the only rung that is a statement about the task.
      // Filing a provider wall or a dropped socket as the agent's judgement
      // would be a lie about who decided, and it would send an operator who came
      // to read what the agent could not do to a 429. A cycle that names the
      // sentinel and then exits non-zero is `failed` for the same reason: the
      // exit code is the CLI's own verdict that the cycle did not complete, and
      // the text may be a partial stream finalised after a truncation.
      if (ending === "needs-review") {
        // Cleared explicitly, and this is the trap. `reportedDone` is hydrated
        // from the row rather than being a fresh local, so a branch that breaks
        // out without touching it writes a stale 1 for a run picked up after an
        // earlier DONE — which then sends `donePushbackPrompt` into a run that
        // never said it was finished.
        reportedDone = false;
        needsReviewReason = clipReason(res.finalText);
        stopReason =
          "Agent reported that it could not complete the task. What it said is on this run's page.";
        // `error_max_budget_usd`'s rule: every other way a run ends puts a
        // sentence in the stream the operator is watching, and one that only
        // changed status reads there like a cycle that stopped for no reason.
        log(id, stopReason);
        finalStatus = "needs-review";
        endingCode = "needs_review";
        break;
      }

      // A verdict on this run's own claim to have finished its task, if it made
      // one this cycle. Waited out rather than polled at the next boundary,
      // because the boundary *is* the decision: a run that called
      // `complete_task` in its last few seconds would otherwise end with the
      // verdict still in flight and no cycle left to act on it.
      //
      // Placed **below** `needs-review` and above everything else, and both
      // halves of that are deliberate. Below, because `needs-review` is the
      // agent saying it could not finish and that ending belongs to the agent —
      // sending a run back into a cycle it has just said it cannot complete is
      // the one shape this must never take. Above the two `completed` endings,
      // because those are the two the validator exists to question: the agent's
      // own DONE, and a run that merely used up its cycle cap.
      //
      // Imported here rather than at the top of the file, `enforceInstanceBudget`'s
      // reason: `validation.ts` imports this module for `getRun` and
      // `emitRunEvent`, and a static import back would make the pair a cycle.
      // This call is inside an async function, past the point where both
      // modules are fully evaluated.
      const { validationAtBoundary, recordValidationCycle } = await import(
        "./validation"
      );
      const heldBack = await validationAtBoundary(id, verdictsSince, () =>
        interrupts.has(id),
      );
      verdictsUnreadSince = null;

      // Completion signal from the continuation protocol. Recorded even when it
      // is absent, because "the agent said the task was finished" is the only
      // thing that separates a `completed` run from one that simply ran out of
      // work cycles below, and the answer is gone by the time the run is picked
      // up again.
      //
      // **Written from the agent's reply and never from the verdict.** That
      // column means one thing — the agent replied DONE — and it is the sole
      // input to `reopenPrompt`'s pushback branch. A machine's opinion about
      // the claim is not the claim.
      reportedDone = ending === "done";

      // An operator's Stop that landed during the wait, read before the two
      // `completed` endings below: the wait returns on it, and without this
      // read the run ended `completed` saying the agent had finished, under a
      // press already answered as a stop. Below `reportedDone`, which is still
      // what the agent replied.
      //
      // The operator's kind only. A shutdown during the wait leaves the run
      // the ending its cycle earned, deliberately: `restart_closed` follows
      // the shutdown's ending, and a run whose agent said DONE taking it would
      // be re-queued by the restart notice to work on a task it had finished.
      // A guard cannot be written here at all, since it watches a cycle and
      // its watch went with this one's `finally`.
      const stoppedDuringWait = interrupts.get(id);
      if (stoppedDuringWait?.kind === "operator") {
        applyInterrupt(stoppedDuringWait);
        break;
      }

      if (reportedDone && !heldBack) {
        if (!policy.continueAfterDone) {
          stopReason =
            doneRetriggers > 0
              ? `Agent reported the task complete after ${doneRetriggers} further work ${
                  doneRetriggers === 1 ? "cycle" : "cycles"
                }.`
              : "Agent reported the task complete.";
          finalStatus = "completed";
          endingCode = "done";
          break;
        }
        // The operator asked for the budget to be spent rather than for the
        // agent's own judgement to end the run. Fall through to the cap check
        // below, so "keep going" still cannot mean "keep going forever".
        doneRetriggers += 1;
        justRetriggered = true;
        log(
          id,
          `Agent reported the task complete, but this run is set to carry on until a limit stops it (${doneRetriggers} so far).`,
        );
      }

      // The one guard a verdict may extend, and it extends only this one.
      // `evaluateBudget` at the top of the next pass still reads duration, run
      // spend, both window fractions and the install's own limit exactly as it
      // did, so a granted cycle is permission to *ask* for another cycle rather
      // than permission to have one. `validation.ts` carries why the grant has
      // to be counted on the row and capped: `maxIterations` and
      // `maxDurationMinutes` are the only two monotone termini, and one that can
      // be extended without bound is a run nothing ends.
      if (
        !heldBack &&
        policy.maxIterations !== null &&
        iterations >= policy.maxIterations + grantedCycles
      ) {
        stopReason = cycleCapReason(policy.maxIterations, grantedCycles);
        finalStatus = "completed";
        endingCode = "cycle_cap";
        break;
      }

      if (heldBack) {
        // Written to the row before the cycle it pays for opens, `iterations`'
        // rule on the refund path: a run picked up after a restart has to meet
        // the limit it was already under, or the bound resets every time the
        // container does.
        recordValidationCycle(id);
        pendingPushback = heldBack.pushback;
        // Worded so it names no count: `reason` is one task's finding bare or
        // several tasks' by title, and the validator's own lines just above
        // this one already said which tasks were checked.
        log(
          id,
          `Checked and not closed: ${heldBack.reason}. Giving this run another work cycle to finish what is missing.`,
        );
      }
    }
  } catch (err) {
    stopReason = err instanceof Error ? err.message : String(err);
    finalStatus = "failed";
    endingCode = "error";
    emit({
      runId: id,
      ts: Date.now(),
      kind: "error",
      payload: { message: stopReason },
    });
  } finally {
    procs.delete(id);
    interrupts.delete(id);
    liveGuards.delete(id);
    contextWatches.delete(id);
    forgetContextCheck(id);
    // The exporter's credential dies with the run's loop, the way the chat's
    // dies with its turn — on a short grace, because the exporter batches on a
    // one-second timer and revoking on the instant would drop the tail of the
    // last cycle and understate what the run spent.
    revokeIngestTokens(id);
    // The board's credential dies with the run's loop too, and on no grace at
    // all — see `revokeRunCapabilities` for the asymmetry. Unconditional rather
    // than gated on the setting: a run that had the board for its first cycles
    // and lost it to a Settings edit still minted a token, and a revocation that
    // only fires when the feature is currently on is one an operator switching
    // it off would skip for exactly the runs it matters for.
    revokeRunCapabilities(id);
    // A cycle that threw between making its `CODEX_HOME` and spawning left it.
    const codexHomeLeft = await releaseCodexCycleHome(id);
    if (codexHomeLeft) log(id, `At the end of this run: ${codexHomeLeft}`);

    // Spend is only ever read from the CLI's `result` event, so a cycle killed
    // before that event lands contributes $0 to `spent_usd`. Say what was
    // recovered instead of letting the total read as measured fact.
    if (spentEstUSD > 0) {
      stopReason = [
        stopReason,
        `A work cycle ended before Claude Code reported its cost; $${spentEstUSD.toFixed(2)} of this run's spend is reconciled from transcripts rather than measured.`,
      ]
        .filter(Boolean)
        .join(" ");
    } else if (!providerRecordsSpend(run.provider)) {
      // Not "understated" and not a zero: unknown. Codex reports what a turn
      // consumed in tokens and never what it cost, this app holds no price list
      // for those models, and deriving one would put a guess into the same
      // column as Claude's measured dollars. Said here, on the run's own
      // ending, because that is where an operator looks for what the run did —
      // the run page says the same thing beside the provider, and neither is a
      // substitute for the other.
      stopReason = [
        stopReason,
        unmeasuredSpendNotice(run.provider, incompleteIteration, spentEstTokens),
      ]
        .filter(Boolean)
        .join(" ");
    } else if (incompleteIteration) {
      stopReason = [
        stopReason,
        "A work cycle ended before Claude Code reported its cost, so this run's spend is understated.",
      ]
        .filter(Boolean)
        .join(" ");
    }

    const carried: Partial<RunRow> = {
      stop_reason: stopReason,
      iterations,
      // Beside the count it corrects, so no ending can store one without the
      // other.
      guard_refunds: guardRefunds,
      stack_waits: stackWaits,
      worked_refunds: workedRefunds,
      verdicts_unread_since: verdictsUnreadSince,
      spent_usd: spentUSD,
      spent_tokens: spentTokens,
      spent_usd_est: spentEstUSD,
      spent_tokens_est: spentEstTokens,
      done_retriggers: doneRetriggers,
      reported_done: reportedDone ? 1 : 0,
      // Written on every ending, not only the one that sets it: the column
      // describes the ending this row records, so a run picked up and finished
      // some other way must not keep the reason its previous segment left.
      needs_review_reason: needsReviewReason,
      // On every ending and on a park too, for the same reason: a parked row
      // must not read as having ended the way its previous segment did.
      ending_code: endingCode,
      work_dir: workDir,
      session_id: sessionId,
      // No cycle is in flight once this function is unwinding, on any path —
      // including the one that threw before the post-cycle UPDATE could clear
      // it. A finished run still claiming an open cycle is the same lie as a
      // working run reading zero, in the other direction.
      active_iteration: null,
      active_started_at: null,
      active_budget_usd: null,
    };

    try {
      if (finalStatus === "paused") {
        // A parked run is not finished. `finished_at` and `exit_code` stay unset
        // so nothing reports a run that is about to spend more money as over, and
        // it keeps its folder, branch and session for the resume.
        setStatus(id, "paused", {
          ...carried,
          resume_at: pausedUntil,
          paused_at: Date.now(),
          pause_count: (run.pause_count ?? 0) + 1,
          ...(refusalPark ? { refusal_pauses: (run.refusal_pauses ?? 0) + 1 } : {}),
        });
        startSweeper();
      } else if (finalStatus === "waiting-for-stack") {
        // A park in every column `paused` writes except `resume_at`, which
        // would be a promise about when a person restarts a container. The
        // open park is what keeps the wait out of worked minutes, and
        // `pause_count` is what tells `ensureWorktree` this run has worked
        // before once its refund has put `iterations` back to zero.
        setStatus(id, "waiting-for-stack", {
          ...carried,
          resume_at: null,
          paused_at: Date.now(),
          pause_count: (run.pause_count ?? 0) + 1,
        });
        // The sweeper is the release's backstop. A decline releases at once,
        // and an install can only arrive with a restart, which releases at
        // boot — but an operator who declined while this cycle was still
        // running finds the run here, already answered, on the next tick.
        startSweeper();
      } else {
        setStatus(id, finalStatus, {
          ...carried,
          finished_at: Date.now(),
          exit_code: lastExit,
          resume_at: null,
          ...(closedByRestart ? { restart_closed: 1 } : {}),
        });
        // Any ending that is not a park ends the wait too: an attachment left
        // standing would park this run at the first cycle boundary after a
        // pick-up, on a request the operator may have stopped it to abandon.
        releaseStackWait(id);
      }
    } finally {
      // The last write a shutdown waits for, landed or thrown. Everything after
      // it in this block is synchronous or deliberately not awaited, so no poll
      // can observe the loop between here and its return.
      runLoops.delete(id);
    }

    // The workflow-wide guard's other boundary, and the only one that can see
    // what this member *spent*. Every other call is before something spends,
    // which for the ordinary single-cycle block is one check against a total of
    // zero and then nothing — `evaluateBudget` refuses the next pass on
    // `iterations` and breaks out before the pre-cycle instance check is
    // reached, so a graph released together never compared its limit with a
    // figure that had moved. The status write above has just put this run's
    // spend on its row, which is what `instanceSpend` reads.
    //
    // Not awaited, for `emitHandoff`'s reason and one more: `releaseDependents`
    // and `promoteQueued` below are synchronous by requirement — the folder
    // claim is only atomic inside one event-loop turn — and an `await` here
    // would put a full transcript scan in front of both. Nothing escapes by
    // going first: a member promoted in the meantime meets the same guard at
    // its own pre-cycle check before any child is spawned.
    void import("./workflows")
      .then((m) => m.enforceInstanceBudgetAfterMember(id))
      .catch(() => {
        /* a workflow we cannot guard is not a reason to fail a finished run */
      });

    // Only once there is something to hand off, and only when the run is really
    // over. A run that never got past the budget guard, or died setting its
    // checkout up, has no branch to describe — and a parked one is not done
    // with its branch yet. Not awaited: the run is already in its terminal
    // state, and the card is an extra event on a stream that replays from
    // storage.
    if (
      finalStatus !== "paused" &&
      finalStatus !== "waiting-for-stack" &&
      run.isolation === "worktree" &&
      run.worktree_path &&
      everWorked()
    ) {
      void emitHandoff(id, run, workDir).catch(() => {
        /* a handoff we cannot describe is not worth failing a finished run */
      });
    }

    // This run has just settled, so anything told to start after it now knows
    // whether it may. Before the promotion, so a run released here takes its
    // turn in the same pass rather than waiting for the next event.
    if (finalStatus !== "paused" && finalStatus !== "waiting-for-stack") {
      // The shutdown's ending, flagged `restart_closed` above, is the same
      // ending the boot gives a run a crash left `running`, so what waits on
      // this run is decided the way the boot decides it: blocked behind it,
      // and back to waiting when it is picked up. Released instead, an
      // `on-finish` dependent was queued mid-shutdown, flagged by the boot as
      // a queued row, and reopened by the restart notice's one press beside
      // this run. Ahead of the pass, with no `await` since the status write,
      // so no other pass can read the ending first.
      if (closedByRestart) blockBehindRestartClosed(new Set([id]));
      releaseDependents();
    }

    // The folder is free as of the status write above, so whatever was waiting
    // on it can start. Must come after, or the promotion sees this run still
    // holding its own folder and parks the next one again.
    promoteQueued();

    // Last, and not awaited, for the instance guard's reason above: a branch a
    // local model wrote is reviewed now rather than when somebody remembers to
    // press Review, and that review is minutes of a child this loop must not
    // wait on. `autoReviewSkip` decides which endings and runs it applies to.
    void import("./certifyingReview")
      .then((m) => m.afterRunEnded(id, finalStatus))
      .catch(() => {
        /* a review we could not start is not a reason to fail a finished run */
      });
  }
}

/* ------------------------------------------------------------------ */
/* Interrupting a run in flight                                        */
/* ------------------------------------------------------------------ */

export type StopOutcome = "signalled" | "cancelled" | "not-active";

/**
 * Record why a run is stopping and signal its child, if it has one.
 *
 * The single kill path for both callers. `stopRun` and the live guard reach the
 * same code because the mechanics are identical — only the recorded reason and
 * whether the run may come back differ, and both of those travel in the
 * `Interrupt`.
 */
function interruptRun(id: string, it: Interrupt): "signalled" | "cancelled" {
  // First interrupt wins. An operator stop landing just after a guard kill must
  // not rewrite why the run ended, and re-signalling a dying child does nothing.
  if (!interrupts.has(id)) {
    interrupts.set(id, it);
    // Announced before the signal, so the log explains the kill even when the
    // child dies instantly and the loop's own checkpoint is the next thing to
    // run.
    if (it.kind === "guard") {
      emit({
        runId: id,
        ts: it.at,
        kind: "budget",
        payload: {
          allowed: false,
          live: true,
          code: it.code ?? null,
          reason: it.reason,
          disposition: it.pause ? "pause" : "stop",
          resumeAt: it.resumeAt ?? null,
        },
      });
    } else {
      log(id, it.reason);
    }
  }

  const child = procs.get(id);
  if (!child) return "cancelled";

  // SIGINT first: it is the signal a CLI is most likely to handle deliberately,
  // and one that handles it may still print its `result` event — the difference
  // between this cycle's spend being measured and being reconciled. An
  // unhandled SIGINT terminates by default, so trying it costs only the three
  // seconds before the ladder escalates.
  //
  // Each step tests whether the child is still registered — `finish` removes it
  // — and deliberately not `child.killed`, which only records that a signal was
  // *sent* and is already true, so including it meant SIGKILL was never reached.
  signalTree(child, "SIGINT");
  setTimeout(() => {
    if (procs.get(id) === child) signalTree(child, "SIGTERM");
  }, 3_000).unref?.();
  setTimeout(() => {
    if (procs.get(id) === child) signalTree(child, "SIGKILL");
  }, 8_000).unref?.();
  return "signalled";
}

/**
 * Stop the validation this run's Stop has to reach, if one is reading.
 *
 * Marked before it is signalled, so a child that answers on its SIGINT — the
 * CLI may print its `result` on the way out — still settles as stopped rather
 * than closing the task on that answer. The ladder is `interruptRun`'s, each
 * step testing that this child is still the one registered.
 */
function stopValidationOf(id: string): void {
  const entry = validationProcs.get(id);
  if (!entry) return;
  entry.stopped = true;
  const { child } = entry;
  const alive = () => validationProcs.get(id)?.child === child;
  signalTree(child, "SIGINT");
  setTimeout(() => {
    if (alive()) signalTree(child, "SIGTERM");
  }, 3_000).unref?.();
  setTimeout(() => {
    if (alive()) signalTree(child, "SIGKILL");
  }, 8_000).unref?.();
}

/**
 * What a stop is recorded as when the caller says nothing: this run, this
 * button. Every branch below appends its own clause to it, which is why it is a
 * fragment with no full stop rather than a sentence.
 */
const OPERATOR_CAUSE = "Stopped by operator";

/**
 * Ask a run to stop.
 *
 * The distinction matters to the caller: between work cycles there is no child
 * to signal, but the run is still stopped — the loop checks for an interrupt
 * before starting the next one. Reporting that as a failure (which a bare
 * boolean did) makes a working Stop button look broken.
 *
 * `cause` is the attribution, and it is a **fragment**: each branch appends the
 * clause saying what the run was doing when the stop landed, so the sentence
 * says both who stopped it and how far it had got. It exists because stopping a
 * whole workflow instance goes through this same path — the task's "do not write
 * a second way to signal a child" — and a member of a halted instance has to be
 * tellable on sight from a run someone stopped on its own page. Callers pass
 * something like `Stopped with workflow “Nightly” by its budget guard`; the
 * detail behind a guard's verdict belongs on the instance, once, rather than
 * repeated across ten rows.
 *
 * `ending` is the same attribution as a code, for `runs.ending_code`: a person
 * by default, and whatever a caller that is not one says it is.
 */
export function stopRun(
  id: string,
  cause: string = OPERATOR_CAUSE,
  ending: RunEndingCode = "operator_stop",
): StopOutcome {
  const run = getRun(id);
  if (!run) return "not-active";

  // Ahead of every branch, because a completion check outlives each of them:
  // it is still reading after the cycle that called `complete_task` has ended,
  // through the verdict wait and through a park, and its settle closes the task
  // in this run's name. A Stop means the run stops spending and stops acting,
  // and a close the operator did not make is the run acting. A guard's stop
  // does not come through here, and its check settles as it always has.
  if (!TERMINAL_STATUSES.includes(run.status)) stopValidationOf(id);

  // Nothing has spawned yet, so there is no loop to notice the flag. Both of
  // these are terminal transitions and both release: a run whose dependency the
  // operator has just stopped can never start, and finding that out now is the
  // difference between a chain that ends and one that waits for ever.
  if (run.status === "queued") {
    setStatus(id, "stopped", {
      finished_at: Date.now(),
      stop_reason: `${cause} before it started.`,
      ending_code: ending,
    });
    releaseDependents();
    promoteQueued();
    return "cancelled";
  }

  // A waiting run holds nothing, so this is only about the row and the runs
  // behind it. Recorded as `stopped` with no work cycles, which every edge
  // condition reads as "finished having done nothing" — so the chain behind it
  // ends with its own reason rather than starting on top of work that never
  // happened.
  if (run.status === "waiting") {
    stopWaitingRun(id, `${cause} while it was waiting for another run.`, ending);
    releaseDependents();
    promoteQueued();
    return "cancelled";
  }

  // A parked run has no loop and no child either, and it is the one state where
  // a kill switch matters most — without this branch, Stop does nothing to the
  // runs most likely to be left unattended.
  if (run.status === "paused") {
    const at = Date.now();
    setStatus(id, "stopped", {
      finished_at: at,
      stop_reason: `${cause} while it was waiting for the next 5-hour window.`,
      ending_code: ending,
      resume_at: null,
      ...pauseClosedAt(run, at),
    });
    releaseDependents();
    promoteQueued();
    return "cancelled";
  }

  // The same kill switch for the other park. The request itself stays pending
  // for any other run waiting on it; only this run stops waiting.
  if (run.status === "waiting-for-stack") {
    const at = Date.now();
    setStatus(id, "stopped", {
      finished_at: at,
      stop_reason: `${cause} while it was waiting for a stack.`,
      ending_code: ending,
      ...pauseClosedAt(run, at),
    });
    releaseStackWait(id, at);
    releaseDependents();
    promoteQueued();
    return "cancelled";
  }

  if (run.status !== "running") return "not-active";

  return interruptRun(id, {
    kind: "operator",
    reason: `${cause}.`,
    ending,
    pause: false,
    at: Date.now(),
  });
}

/* ------------------------------------------------------------------ */
/* Live guards and the paused-run sweeper                              */
/* ------------------------------------------------------------------ */

/**
 * The longest a live run may go without having its context read.
 *
 * The occupancy reading rides the live-guard tick, and that tick's period is
 * `liveGuardIntervalSeconds` — a setting about *money*, whose description on the
 * settings page is about re-reading usage mid-cycle and which an operator is
 * entitled to set to ten minutes on an install where nothing stops mid-cycle.
 * Doing so used to take the context indicator with it, silently: the panel is
 * the only answer this app has to "how full is this run" and it would then be
 * up to ten minutes behind with nothing on screen saying which setting had moved
 * it. Two minutes is the operator's stated tolerance for that panel, and it is
 * far above the cost of the read it bounds — one tail parse per live run.
 *
 * This is a **floor on the tick**, not a second timer. The budget half keeps the
 * operator's own cadence through `liveTickPlan`, because a budget scan is the
 * expensive half and speeding it up is not what this is for.
 */
const CONTEXT_READ_MAX_INTERVAL_MS = 120_000;

/** The shortest tick the live guard offers, and `startLiveTicker`'s own floor. */
const MIN_LIVE_TICK_SECONDS = 15;

/**
 * How often the ticker fires, and how often the budget half of it runs.
 *
 * Pure, and separated out because both ways of being wrong here are silent. A
 * `tickMs` that ignored the ceiling leaves the context panel as far behind as
 * the operator's setting, which is the bug this exists to fix and shows up as a
 * plausible-looking number with a stale age. A `guardMs` that collapsed onto
 * `tickMs` would run `buildSnapshot` — the expensive half, uncoalesced — five
 * times as often as the operator asked on an install with the interval set
 * high, which costs and reads as nothing at all.
 */
export function liveTickPlan(guardIntervalSeconds: number): {
  tickMs: number;
  guardMs: number;
} {
  const guardMs = Math.max(MIN_LIVE_TICK_SECONDS, guardIntervalSeconds) * 1000;
  return { tickMs: Math.min(guardMs, CONTEXT_READ_MAX_INTERVAL_MS), guardMs };
}

/**
 * Whether this tick is the one that also re-reads the budget.
 *
 * Half a tick of slack, and that is the whole subtlety: `setInterval` drifts and
 * a tick landing a few milliseconds early would be refused, pushing the budget
 * scan a **whole tick** past the cadence the operator set — 12 minutes on a
 * 10-minute setting, growing every time it happens. Rounding to the nearest tick
 * keeps the long-run average on the setting.
 */
export function guardScanDue(
  lastAt: number,
  now: number,
  plan: { tickMs: number; guardMs: number },
): boolean {
  return now - lastAt + plan.tickMs / 2 >= plan.guardMs;
}

/**
 * The budget half's own cadence, held across the ticks it sits out.
 *
 * Its own `globalThis` key rather than a field on `timers`: adding one to that
 * shape would leave a dev hot reload holding the pre-upgrade object, which `??=`
 * does not re-initialise — the trap `orchestrator.ts:373` records.
 */
const guardScan = ((globalThis as unknown as {
  __ufGuardScan?: { plan: { tickMs: number; guardMs: number }; at: number };
}).__ufGuardScan ??= { plan: { tickMs: 0, guardMs: 0 }, at: 0 });

function startLiveTicker(): void {
  if (timers.live) return;
  // Read once at start. A change to the setting takes effect the next time the
  // ticker stops and starts, which is at the end of the last live cycle.
  const plan = liveTickPlan(getSettings().liveGuardIntervalSeconds);
  // Zeroed rather than carried over, so the first tick of a freshly started
  // ticker always scans: the run it was started for has never been read.
  guardScan.plan = plan;
  guardScan.at = 0;
  timers.live = setInterval(() => void liveGuardTick(), plan.tickMs);
  timers.live.unref?.();
}

function stopLiveTicker(): void {
  if (!timers.live) return;
  clearInterval(timers.live);
  timers.live = null;
}

/**
 * Re-read the budget for every run with a child in flight.
 *
 * One timer and one snapshot for all of them: `scanUsage` already coalesces
 * concurrent callers, but `buildSnapshot` does not, and it is the expensive half
 * on a large history.
 *
 * Deliberately emits nothing per tick. `emit()` writes a `run_events` row every
 * call, and a row a minute for three days across several runs is tens of
 * thousands of rows plus a proportionally larger stream replay. Only an actual
 * interrupt is worth recording.
 *
 * Exported for `orchestrator.test.ts` and for nothing else, on
 * `sampleLiveContexts`' grounds: its only caller is a `setInterval` a spawn
 * starts, so the alternative to the export is a billed cycle.
 */
export async function liveGuardTick(): Promise<void> {
  // A scan slower than the interval must not stack ticks on top of each other.
  if (timers.ticking) return;
  timers.ticking = true;
  try {
    if (liveGuards.size === 0 && contextWatches.size === 0) {
      stopLiveTicker();
      return;
    }

    // Before the budget scan, and cheap enough to run first: it reads one file
    // per run and parses backwards from its end until it finds a usage frame.
    await sampleLiveContexts();

    // The context read above runs on every tick; the budget scan below runs on
    // the operator's own interval, which the tick may now be faster than. See
    // `CONTEXT_READ_MAX_INTERVAL_MS` for why the two came apart.
    if (!guardScanDue(guardScan.at, Date.now(), guardScan.plan)) return;
    guardScan.at = Date.now();

    const pending = [...liveGuards].filter(([id]) => !interrupts.has(id));
    if (pending.length === 0) return;

    // Each run against its own provider's windows, `startRun`'s pre-cycle
    // rule. The provider is read off the row rather than added to the guard
    // entry, whose map is a `globalThis` key a shape change would have to
    // replace; each reading is asked for once per tick at most.
    const providerOf = (id: string) => getRun(id)?.provider ?? null;
    const anyClaude = pending.some(([id]) => providerOf(id) !== "codex");
    const anyCodex = pending.some(([id]) => providerOf(id) === "codex");
    const [snapshot, codexSnapshot] = await Promise.all([
      anyClaude ? currentSnapshot() : null,
      anyCodex ? codexGuardSnapshot() : null,
    ]);
    const now = Date.now();

    for (const [id, guard] of pending) {
      // An operator stop may have landed while the scan was running — and so
      // may the end of the cycle this guard was registered for, since the scan
      // is coalesced and can take seconds. Identity rather than `has`, because
      // the entry is re-set per cycle. A stale
      // guard's `progress()` still reads the loop's live `spentUSD`, which by
      // now includes that cycle's `result`, and adds telemetry since the same
      // cycle's start on top — that cycle counted twice, and a run under its
      // limit stopped for a figure it never spent. With no child left to
      // signal, the stop would land on the next cycle, or on the next pick-up.
      if (liveGuards.get(id) !== guard || interrupts.has(id)) continue;

      const windows = providerOf(id) === "codex" ? codexSnapshot : snapshot;
      // The run's provider moved between the two reads only if the row did,
      // which nothing does to a running run; skipped rather than judged against
      // the other provider's windows if it ever happens.
      if (!windows) continue;
      const verdict = evaluateBudget(guard.policy, windows, guard.progress(), now);
      if (verdict.allowed) continue;
      if (!LIVE_ENFORCEABLE_CODES.includes(verdict.code)) continue;

      interruptRun(id, {
        kind: "guard",
        reason: verdict.reason,
        code: verdict.code,
        pause: verdict.disposition === "pause",
        resumeAt: verdict.disposition === "pause" ? verdict.resumeAt : undefined,
        at: now,
      });
    }
    noteLiveTick();
  } catch (err) {
    // A failed scan must not kill the ticker; the next tick retries. Counted
    // rather than swallowed, for `sweepPaused`'s reason: a live guard that
    // silently stops reading is a run spending past a limit somebody set.
    noteLiveTickFailure(err);
  } finally {
    timers.ticking = false;
  }
}

/**
 * Take one occupancy sample per live run, for the run page's context chart.
 *
 * Measurement only: nothing here ends, interrupts or edits a cycle. The watch
 * is registered beside every spawn, so the series exists for every run rather
 * than only on installs that turned something on.
 *
 * Exported for `contextSamples.test.ts`. Its only caller is `liveGuardTick`,
 * which is reachable only through a `setInterval` a spawn starts, so the
 * alternative to the export is a billed cycle.
 */
export async function sampleLiveContexts(): Promise<void> {
  if (contextWatches.size === 0) return;
  // One walk of the projects tree for the whole tick rather than one per watched
  // run: every run was walking the identical tree for its own basename — 288 ms
  // a tick at four concurrent runs on this operator's store and 1.7 s at
  // twenty-five, spent on the event loop these guards run on. Lazy, so a tick
  // that resolves nothing still walks nothing.
  const resolveSession = sessionTranscriptResolver();

  for (const [id, watch] of contextWatches) {
    if (interrupts.has(id)) continue;
    // A Codex cycle: the reading comes off its rollout rather than a transcript.
    if (codexCycleTracked(id)) {
      const reading = readCodexCycle(id);
      const advance = takeCodexSampleAdvance(id);
      if (reading && advance) {
        sampleCodexContext(id, watch.iteration(), reading, advance.advanced, advance.freshThread);
      }
      continue;
    }
    const sessionId = watch.sessionId();
    if (!sessionId) continue;
    try {
      const transcript = await resolveSession(sessionId);
      if (!transcript) continue;
      sampleContext(id, watch.iteration(), transcript);
    } catch {
      // A transcript that cannot be read is not a run to end. The budget guards
      // are unaffected and the next tick tries again.
      continue;
    }
  }
}


function startSweeper(): void {
  if (timers.sweep) return;
  timers.sweep = setInterval(() => void sweepPaused(), SWEEP_MS);
  timers.sweep.unref?.();
}

function stopSweeper(): void {
  if (!timers.sweep) return;
  clearInterval(timers.sweep);
  timers.sweep = null;
}

/* ------------------------------------------------------------------ */
/* Deciding a parked run's fate — pure, and tested                     */
/* ------------------------------------------------------------------ */

/**
 * Which parked runs this tick decides about.
 *
 * A null `resume_at` is due immediately, and that is not a corner case: the
 * column is a hint about when to look again rather than a promise, so its
 * absence means "on the next sweep" and never "not yet".
 *
 * Separated from the sweep below because it is what buys the scan: nothing due
 * means no `currentSnapshot()`, and a filter that read a null as "not yet"
 * would leave those runs parked for ever with the sweeper reporting nothing at
 * all — the same silence a working sweeper produces between windows.
 */
export function duePausedRuns<T extends { resume_at: number | null }>(
  runs: readonly T[],
  now: number,
): T[] {
  return runs.filter((r) => r.resume_at === null || now >= r.resume_at);
}

/**
 * How many parked runs one sweep may hand back to the queue.
 *
 * The other half of the herd, and the half jitter cannot reach: `resume_at`
 * decides which tick a run is due in, and a whole fleet parked before the
 * spread existed — or bunched by the `MIN_REFUSAL_WAIT_MS` floor, or simply
 * carrying a null — is due in one. Every one of them was flipped to `queued` in
 * a single pass and handed to one `promoteQueued()`, which starts everything
 * startable in one synchronous turn, so the sweep's own shape re-synchronised
 * what the backoff had spread.
 *
 * A cap here rather than anywhere else because `promoteQueued` must stay the
 * one owner of FIFO order, the folder claim and the concurrency cap. That last
 * one is `settings.maxConcurrentRuns`, **4** in `DEFAULTS` and nullable only as
 * an explicit opt-out — so a stock install is bounded twice over, here and
 * downstream, and this cap is the only bound left on an install that has taken
 * that opt-out deliberately. A run over the cap simply stays `paused`
 * with a `resume_at` already in the past, which is the state the next tick is
 * built to pick up: nothing is written, so nothing is rewritten every 60
 * seconds, which is `FOLDER_TAKEN_REASON`'s rule one branch over.
 *
 * Four, against a 60-second tick: twenty-five parked runs drain in about six
 * minutes, and the first wave finds out what the wall is actually doing before
 * the last one has spent a cycle finding out the same thing.
 */
export const MAX_RESUMES_PER_SWEEP = 4;

/** What the sweeper should do with one parked run. */
export type PausedRunPlan =
  /** Its guard cleared and nothing is in the folder: rejoin the queue. */
  | { action: "resume" }
  /** Its guard cleared, but a run started while it waited holds the folder. */
  | { action: "hold"; reason: string; heldBy: string }
  /** Still refused, by the one refusal that clears on its own. */
  | { action: "park"; resumeAt: number; reason: string }
  /** Refused by something that can never clear: end it. */
  | { action: "end"; reason: string; ending: RunEndingCode };

/**
 * Why a parked run whose window has cleared is still parked.
 *
 * A constant, and that is load-bearing rather than terse: the sweeper's UPDATE
 * is guarded on `stop_reason IS NOT ?`, so a sentence that varied with the run
 * in the folder, or with the clock, would rewrite the row and write a log line
 * every 60 seconds for every parked run. The holder's id travels in the log
 * payload instead, where it is recorded once. `run_events` has no retention.
 */
const FOLDER_TAKEN_REASON =
  "Its 5-hour window has cleared. Waiting for the folder, which a " +
  "run started while it waited now holds.";

/**
 * What to do with one parked run, given the verdict its own guard just
 * returned and whichever run is in its folder.
 *
 * Pure, and separated from the writes below for the same reason
 * `selectPromotable` and `releasableRuns` are: every way of being wrong here is
 * silent, lands on disk and throws nothing. Reading a `stop` as a `pause` parks
 * a run for ever that was out of wall clock; reading a `pause` as a `stop`
 * kills a fleet that only had to wait; and resuming into an occupied folder is
 * the two-agents-in-one-working-tree collision the folder claim exists to
 * prevent, arriving through the one door that is allowed to un-park a run.
 *
 * Occupancy is consulted only where the guard already said yes — a refusal is a
 * fact about this run's own budget, so nothing about who holds the folder may
 * change the answer to it.
 */
/**
 * Whether a verdict leaves a parked run free to go back in the queue.
 *
 * A refusal the run may not be *ended* on is not one the sweeper may act on
 * either — `RUN_ENFORCEABLE_CODES` is the one list, and the sweeper is the
 * second place that would otherwise turn a provider outage into a dead fleet:
 * it ends every parked run whose fraction guard has nothing to read, which is
 * the same wrong answer the pre-cycle guard used to give, arriving 60 seconds
 * later. Read as clear, so the run rejoins the queue and `startRun`'s own
 * pre-cycle check is what says the guard is unreadable — once, in that run's
 * log, rather than every sweep for as long as the outage lasts.
 *
 * Its two readers must agree: the decision below, and the occupancy read that
 * feeds it. A cleared verdict whose folder was never checked is the
 * two-agents-in-one-working-tree collision, arriving through the one door that
 * is allowed to un-park a run.
 */
export function pauseVerdictClears(verdict: BudgetVerdict): boolean {
  return verdict.allowed || !enforceableForRun(verdict);
}

export function planPausedRun(
  verdict: BudgetVerdict,
  heldBy: string | null,
): PausedRunPlan {
  if (pauseVerdictClears(verdict)) {
    // Stay `paused` rather than joining the queue: `paused` is what the restart
    // grace keys on, and `resume_at` is already in the past, so the next sweep
    // re-checks and flips the moment the folder is free.
    if (heldBy !== null) {
      return { action: "hold", reason: FOLDER_TAKEN_REASON, heldBy };
    }
    return { action: "resume" };
  }
  // Narrowed by the branch above: an allowed verdict has already returned.
  if (verdict.allowed) return { action: "resume" };

  if (verdict.disposition === "pause") {
    return { action: "park", resumeAt: verdict.resumeAt, reason: verdict.reason };
  }

  // A guard that never clears — the clock, this run's own spend, the weekly
  // window — has caught up with a parked run. End it rather than leave it
  // holding a folder indefinitely for a resume that can never happen.
  return {
    action: "end",
    reason: verdict.reason,
    ending: guardEnding(verdict.code),
  };
}

/**
 * Reconsider every parked run.
 *
 * `resume_at` decides *when to look*; `evaluateBudget` decides *whether to
 * run*. Trusting the stored timestamp would be wrong in both directions: the
 * weekly window in its default rolling mode has no reset instant at all, only a
 * total that decays, and even an anchored one moves with usage from surfaces
 * this app cannot see, with a change to the reserved headroom, and with the
 * operator's own terminal work opening a fresh 5-hour block. The guard that
 * parked a run is the guard that clears it.
 *
 * Exported for the same reason the decision above is extracted: without a way
 * in, the branch that re-queues through `promoteQueued` rather than through
 * `startRun` cannot be pinned at all.
 */
export async function sweepPaused(): Promise<void> {
  // Un-parking a run is starting one. A process that does not own the directory
  // stops its own timer rather than skipping a tick: the parked rows belong to
  // the owner, which runs a sweeper of its own, and nothing here will ever be
  // this process's to decide.
  if (!mayWriteDataDir()) {
    stopSweeper();
    return;
  }

  if (timers.sweeping) return;
  timers.sweeping = true;
  try {
    // First, and synchronous: the other park is decided by the receipts and
    // the operator rather than by a window, so it needs no snapshot and must
    // not wait behind one. It shares this timer rather than taking its own so
    // the per-tick resume bound below is one bound and not two: what it
    // re-queued comes off the slots the parked runs get.
    const forStack = releaseStackWaits();

    // Ties left to the plan: which of a shared millisecond resumes first under
    // the per-tick bound is shown nowhere, and the queue it joins is ordered by
    // `queueCompare`.
    const paused = db()
      .prepare("SELECT * FROM runs WHERE status = 'paused' ORDER BY created_at")
      .all() as RunRow[];
    if (paused.length === 0) {
      if (forStack.waiting === 0) stopSweeper();
      return;
    }

    const due = duePausedRuns(paused, Date.now());
    if (due.length === 0) return; // nothing to decide, so no scan

    // Each parked run is re-read against its own provider's windows, so a
    // Codex run parked on a full Codex window waits for Codex's reset.
    const [snapshot, codexSnapshot] = await Promise.all([
      due.some((run) => run.provider !== "codex") ? currentSnapshot() : null,
      due.some((run) => run.provider === "codex") ? codexGuardSnapshot() : null,
    ]);
    // Asked again, on the entry check's rule: the scan can take seconds, a beat
    // that finds the lock taken can land inside it, and every decision below is
    // a write to rows that would then be the new owner's.
    if (!mayWriteDataDir()) {
      stopSweeper();
      return;
    }
    const now = Date.now();
    const held = newWorkPaused();
    let freed = false;
    let resumeSlots = MAX_RESUMES_PER_SWEEP - forStack.released;

    for (const run of due) {
      const policy = normalizePolicy(JSON.parse(run.budget));
      const windows = run.provider === "codex" ? codexSnapshot : snapshot;
      // Both reads above were asked for exactly the providers in `due`.
      if (!windows) continue;
      const verdict = evaluateBudget(
        policy,
        windows,
        {
          iterations: run.iterations,
          spentUSD: run.spent_usd,
          spentTokens: run.spent_tokens,
          spentGuardUSD: run.spent_usd + run.spent_usd_est,
          spentGuardTokens: run.spent_tokens + run.spent_tokens_est,
          startedAt: run.started_at,
          // The one guard site with a park in flight, so the open one is added
          // rather than just the closed total. Without it the duration a parked
          // run is measured against would go on growing while it sat here, and
          // this loop would end on `duration` every run it was supposed to be
          // waiting to resume — which is the whole shape this accumulator
          // exists to stop.
          pausedMs: pausedMsAt(run, now),
          // A run can park at the pre-cycle guard of a cycle a task check
          // granted, and this is that guard's re-reading: without the grant it
          // ends on the cap the loop had just widened, instead of resuming.
          grantedCycles: run.validation_cycles,
        },
        now,
      );

      // Only where the verdict clears the pause, for the reason
      // `planPausedRun` gives: occupancy cannot change a refusal that is going
      // to end the run, so asking would be a query per refused run per minute
      // for an answer nothing reads. `pauseVerdictClears` rather than
      // `verdict.allowed`, so the two stay one rule — a verdict this run may
      // not be ended on resumes it, and resuming without asking who is in the
      // folder is the collision the folder claim exists to prevent. `running`
      // alone, because a parked run yields its folder and a queued one is not
      // in it.
      const heldBy = pauseVerdictClears(verdict)
        ? occupantOf(workDirOf(run), run.id, ["running"])
        : null;
      const plan = planPausedRun(verdict, heldBy?.id ?? null);

      switch (plan.action) {
        case "hold": {
          // Idempotent so the reason is corrected once rather than rewritten,
          // and logged once rather than every 60 seconds.
          const noted = db()
            .prepare(
              "UPDATE runs SET stop_reason=? WHERE id=? AND status='paused' AND stop_reason IS NOT ?",
            )
            .run(plan.reason, run.id, plan.reason);
          if (noted.changes === 1) {
            log(run.id, plan.reason, { waitingFor: plan.heldBy });
          }
          break;
        }

        case "resume": {
          // Left `paused` while new work is held, for the folder hold's
          // reason: `paused` is what `reconcileOnBoot`'s grace keys on, and a
          // queued row is closed out by a restart — which is the usual reason
          // the hold gets set. The walk would keep it in the queue anyway, so
          // flipping it buys nothing but that. `setFleetPaused(false)` sweeps
          // again rather than leaving it to the next tick.
          if (held) break;
          // Only so many per tick, for `MAX_RESUMES_PER_SWEEP`'s reason. The
          // rest keep their `paused` row and a `resume_at` already in the past,
          // so the next tick reconsiders them from a fresh snapshot — which is
          // what this loop is for, and cheaper than the alternative of a whole
          // fleet spawning in one event-loop turn.
          if (resumeSlots <= 0) break;
          // Re-queue rather than start directly: `promoteQueued` owns FIFO
          // order, folder reservation and the concurrency cap, and
          // re-implementing any of that here is how a folder claim gets broken.
          // Ordering by `created_at` means a resumed run keeps its place in
          // line; `queued_at` is what its wait is measured from (db.ts says
          // why). `AND status='paused'` is what lets a concurrent stop win.
          const flip = db()
            .prepare(
              "UPDATE runs SET status='queued', queued_at=?, resume_at=NULL WHERE id=? AND status='paused'",
            )
            .run(now, run.id);
          if (flip.changes === 1) {
            resumeSlots -= 1;
            freed = true;
            emit({
              runId: run.id,
              ts: now,
              kind: "status",
              payload: {
                status: "queued",
                message: "The 5-hour window cleared; rejoining the queue.",
              },
            });
          }
          break;
        }

        case "park": {
          // Re-derived from the current snapshot, not carried over: the window
          // that will clear this run is not necessarily the one that closed it.
          db()
            .prepare(
              "UPDATE runs SET resume_at = ? WHERE id = ? AND status='paused'",
            )
            .run(plan.resumeAt, run.id);
          // A run held for its folder and then refused again still said its
          // window had cleared, under a card saying it waits for the window.
          // Only the hold's reason is replaced, never the verdict's own: that
          // one carries the reading, so matching on it would rewrite the row
          // and log every 60 seconds.
          const reparked = db()
            .prepare(
              "UPDATE runs SET stop_reason=? WHERE id=? AND status='paused' AND stop_reason IS ?",
            )
            .run(plan.reason, run.id, FOLDER_TAKEN_REASON);
          if (reparked.changes === 1) log(run.id, plan.reason);
          break;
        }

        case "end": {
          // Conditional for the flip's reason: this row was read before the
          // scan, and a resume or stop the operator pressed during it must
          // win. Unconditional, it wrote `stopped` over a run its operator had
          // just resumed — a live loop on a row reading stopped, its folder
          // free to `promoteQueued` — and replaced an operator's stop reason
          // with this one. On a miss the transition that won has already
          // released and promoted for itself, so nothing below is ours to do.
          const ended = setStatus(
            run.id,
            "stopped",
            {
              finished_at: now,
              stop_reason: plan.reason,
              ending_code: plan.ending,
              resume_at: null,
              ...pauseClosedAt(run, now),
            },
            "paused",
          );
          if (!ended) break;
          // A parked run that ends here is a settled dependency like any other.
          releaseDependents();
          freed = true;
          break;
        }
      }
    }

    if (freed) promoteQueued();
    noteSweep();
  } catch (err) {
    // A failed sweep must not kill the timer; the next one retries. It must not
    // be silent either: every tick failing looks exactly like a working sweeper
    // between windows, and the parked runs simply never resume. The counter is
    // what `/api/status` reports and the age below is what says the timer is
    // still alive at all.
    noteSweepFailure(err);
  } finally {
    timers.sweeping = false;
  }
}

/**
 * Hand back every `waiting-for-stack` run whose request has been answered, and
 * say how many it re-queued and how many are still waiting.
 *
 * Called at boot once the receipts are on disk, by every sweep, and by a
 * decline. `decideStackWait` is the decision and is pure; this is the writes.
 * A run goes back through `promoteQueued` and never through `startRun`, which
 * is `sweepPaused`'s rule for the same reasons — FIFO order, the folder claim
 * and the concurrency cap have one owner — and at most `MAX_RESUMES_PER_SWEEP`
 * per call, because a restart that installs the stack twenty runs were waiting
 * for is exactly the fleet arriving in one event-loop turn that bound exists to
 * spread. The rest keep their row and are taken next tick.
 *
 * What the run is told travels in `follow_up`, the door a pick-up's notices
 * use, so it is consumed at the spawn and the resumed turn is the notice —
 * behind the stopped-tasks note when the cycle that asked left one. The
 * grant needs nothing here: `stackGrants()` is read per cycle, from receipts a
 * restart has just rewritten, and `buildArgs` puts it on a resumed cycle's
 * argv as on any other.
 *
 * Every flip is conditional on the status, `sweepPaused`'s rule: a Stop pressed
 * while this ran must win.
 */
export function releaseStackWaits(
  receipts: readonly StackReceipt[] = readReceipts().receipts,
): { released: number; waiting: number } {
  if (!mayWriteDataDir()) return { released: 0, waiting: 0 };
  // Ties left to the plan, for `sweepPaused`'s reason: what is released joins
  // a queue `queueCompare` orders.
  const waiting = db()
    .prepare("SELECT id FROM runs WHERE status = 'waiting-for-stack' ORDER BY created_at")
    .all() as { id: string }[];
  // `sweepPaused`'s hold rule, and for its reason: a restart keeps this status
  // whatever its age and closes out the queue it would be released into. All
  // still waiting, so the sweeper keeps ticking until the hold is lifted.
  if (newWorkPaused()) return { released: 0, waiting: waiting.length };

  let released = 0;
  let still = 0;
  const now = Date.now();
  for (const { id } of waiting) {
    const decision = decideStackWait(stackWaitOf(id), receipts);
    if (decision.kind === "stay" || released >= MAX_RESUMES_PER_SWEEP) {
      still += 1;
      continue;
    }
    const flip = db()
      .prepare(
        "UPDATE runs SET status='queued', queued_at=?, follow_up=?, follow_up_is_note=0 WHERE id=? AND status='waiting-for-stack'",
      )
      .run(now, withStoppedTasksNotice(id, stackResumeNotice(decision)), id);
    if (flip.changes !== 1) continue;
    released += 1;
    releaseStackWait(id, now);
    emit({
      runId: id,
      ts: now,
      kind: "status",
      payload: {
        status: "queued",
        message:
          decision.kind === "declined"
            ? `The operator declined ${decision.declined.join(", ")}; rejoining the queue to carry on without it.`
            : decision.installed.length > 0
              ? `${decision.installed.map((stack) => stack.name).join(", ")} installed; rejoining the queue.`
              : "The stack request it was waiting on is gone; rejoining the queue.",
      },
    });
  }
  if (released > 0) promoteQueued();
  return { released, waiting: still };
}

export type ResumeOutcome = "requeued" | "not-paused" | "not-owner";

/**
 * Put a parked run back in the queue now, rather than at its next wake.
 *
 * Deliberately does not bypass the guard: the ordinary pre-cycle check runs as
 * usual, so asking early while the 5-hour window is still full simply parks it
 * again. A button that spends past a limit the operator set would be worse than
 * no button.
 */
export function resumeRun(id: string): ResumeOutcome {
  // Its own outcome rather than `not-paused`, which would be a false statement
  // about the row. Refused before the UPDATE, not left to `promoteQueued`: a
  // parked run flipped to `queued` by a process that cannot promote it is a run
  // reading "waiting its turn" with nothing that will ever take it.
  if (!mayWriteDataDir()) return "not-owner";

  const flip = db()
    .prepare(
      "UPDATE runs SET status='queued', queued_at=?, resume_at=NULL WHERE id=? AND status='paused'",
    )
    .run(Date.now(), id);
  if (flip.changes !== 1) return "not-paused";

  emit({
    runId: id,
    ts: Date.now(),
    kind: "status",
    payload: { status: "queued", message: "Asked to try again now." },
  });
  promoteQueued();
  return "requeued";
}

export type ReopenOutcome = { ok: true } | { ok: false; reason: string };

/** Statuses a run can be picked up from. Terminal, and holding nothing. */
const REOPENABLE: readonly RunStatus[] = [
  "failed",
  "stopped",
  "completed",
  // Without it the gate below answers "this run is needs-review, so there is
  // nothing here to pick up", which is the opposite of what the state is for:
  // an operator who has read the reason and cleared the wall is exactly who this
  // ending was written to reach.
  "needs-review",
];

/**
 * What a reopened run says on its first cycle, or `""` for the continuation.
 *
 * Pure, and separated from `reopenRun` because every branch is billed and the
 * wrong one is silent. `donePushbackPrompt` opens by telling the agent it
 * reported the task complete and then forbids it from starting new work — which
 * is the right thing to say to a run that really did reply DONE, and a false
 * statement to a run that was cut off mid-implementation when it used up its
 * cycle cap. Both end as `completed`, so the status cannot decide this on its
 * own: `reported_done` records what the agent actually said, and a run that ran
 * out of cycles is picked up exactly like the `failed` and `stopped` runs it
 * resembles.
 *
 * Rows written before that column read as not-done, which is the cheaper error:
 * a continuation into a session that did say DONE buys one billed cycle that
 * says it again, where the pushback costs the work the operator reopened the
 * run to finish.
 */
export function reopenPrompt(o: {
  status: RunStatus;
  /** The agent's last cycle replied DONE. False for a cycle-capped run. */
  reportedDone: boolean;
  sessionId: string | null;
  /** The operator's own message, already trimmed. Wins over all three. */
  note: string;
  donePushback: string;
  /**
   * This run's last cycle was cut off by a restart rather than by the agent.
   * `cycleCutByRestart` decides it from the row, and says which endings count.
   */
  restartKilled: boolean;
}): string {
  if (o.note) return o.note;
  // Above the pushback, and the order is the point: `reported_done` is whatever
  // the *previous* cycle left on the row, and a cycle killed mid-tool-call
  // never got to change it. A run whose last completed cycle said DONE and was
  // then reopened, worked and killed would otherwise be told it had reported
  // the task complete — by a branch reading a column two cycles stale.
  //
  // Without a session there is nothing to continue and `nextPrompt` reopens with
  // the task plus `priorWorkNotice`, which already says work happened here; a
  // note about a severed conversation would be describing one that is gone.
  if (o.restartKilled && o.sessionId) return RESTART_KILLED_NOTICE;
  // Below `restartKilled` and above the pushback, and only one half of that is
  // load-bearing. `restartKilled` holds only for a `failed` row or for one whose
  // child the shutdown found running — and that loop's post-cycle checkpoint
  // ends it `stopped` before any cycle ending is read — so the two above can
  // never both be true. The order between them is written this way for the next
  // reader rather than for this code: if either writer ever widens what it
  // records on a mid-cycle kill, a kill must still outrank a stale ending. The
  // order below it *is* load-bearing for the reason stated there, which is that
  // the pushback reads a column and this reads a status.
  //
  // Doing nothing here would already satisfy the cheap reading of this branch —
  // the pushback tests `completed`, which this row is not, so a `needs-review`
  // run picked up with no note would get the plain continuation. That is the
  // failure, not the fix: "Continue working on the task. If it is fully complete
  // and verified, reply with exactly DONE" is the same sentence
  // `RESTART_KILLED_NOTICE` was added to stop being sent, into a conversation
  // whose last turn was the agent saying it could not get past something. And
  // the ordinary reason to reopen such a run with no note is that the wall has
  // been cleared, which is one cheap step to check and one whole billed cycle
  // not to.
  if (o.status === "needs-review" && o.sessionId) {
    return NEEDS_REVIEW_PICKUP_NOTICE;
  }
  // Without a session there is nothing to push back against — `nextPrompt`
  // starts the original task over — so the substitution is dropped entirely.
  if (o.status === "completed" && o.reportedDone && o.sessionId) {
    return o.donePushback;
  }
  return "";
}

/**
 * Whether a restart, rather than the agent, ended this run's last cycle.
 *
 * Two writers record that fact and they write it differently. `reconcileOnBoot`
 * fails a row the previous process left `running`, with `restart_closed` set;
 * its queued and paused-too-long branches write `stopped`, so `failed` beside
 * the flag is that branch alone. `shutdownRuns` interrupts every `running` row,
 * and `interruptOutcome` ends each one `stopped` — the run whose child it
 * killed mid-tool-call and the run it caught in its pre-cycle scan alike. That
 * ending cannot tell them apart and the second has nothing to be told about,
 * so the shutdown records `restart_cut_cycle` from whether a child was in
 * flight when it landed. Reading only `failed` here missed every run cut off by
 * a `docker compose up --build`, which is the ordinary deploy.
 *
 * Pure and tested because both mistakes are silent: miss one and the run is
 * asked whether it is finished on a tree its kill left half-mutated; widen it to
 * every `stopped` restart row and a run that never started a cycle is told one
 * was cut off.
 */
export function cycleCutByRestart(
  run: Pick<RunRow, "status" | "restart_closed" | "restart_cut_cycle">,
): boolean {
  if (run.restart_closed === 0) return false;
  return run.status === "failed" || run.restart_cut_cycle !== 0;
}

/**
 * What a run that reported it was stuck is told when somebody picks it back up.
 *
 * It deliberately does not quote the recorded reason back. This branch requires
 * a session, so the agent's own words are already the last thing in that
 * conversation, and re-sending them is spend for no information —
 * `DEFAULT_CONTINUATION_PROMPT`'s own stated rule.
 */
const NEEDS_REVIEW_PICKUP_NOTICE =
  "You ended your last work cycle by reporting that you could not get past " +
  "something, and somebody has now picked this run back up. Usually that means " +
  "they have cleared it. Before you do anything else, check whether what " +
  "stopped you is still there — the credential, the permission, the access, the " +
  "decision you were waiting on — and say what you find. If it has been " +
  "cleared, carry on with the task from where you stopped. If it has not, do " +
  "not spend a cycle working around it: say what is still missing and reply " +
  "with exactly NEEDS_REVIEW on its own line again.";

/**
 * What a resumed run is told when a restart, not the agent, ended its last cycle.
 *
 * The empty branch above used to catch this, so `nextPrompt` sent
 * `continuationPrompt` — "Continue working on the task. If it is fully complete
 * and verified, reply with exactly DONE" — into a conversation whose last event
 * was a child dying mid-tool-call. Twenty-four runs on this install took that
 * path, and the tree those kills leave is not hypothetical: one was cut down
 * immediately after `git checkout -- src/lib/chat.ts` with the only copy of its
 * fix in `/tmp`, another mid-mutation-test with a deliberately wrong variant of
 * a source file on disk, a third with a tracked file moved out to `/tmp` and
 * `tsconfig.json` rewritten by a dev server. Every one of them reconstructed the
 * tree in its next cycle *despite* being asked whether it was finished.
 *
 * It says what happened and what to check, and deliberately does not restate the
 * task — the conversation carrying it is intact, which is the whole reason this
 * branch requires a session.
 */
const RESTART_KILLED_NOTICE =
  "Your last work cycle did not finish. The server restarted while it was " +
  "running and cut it off part-way through a step, so whatever it was doing was " +
  "neither completed nor reported and its own account of it is lost. Before you " +
  "carry on, establish what it actually left behind rather than assuming: what " +
  "is uncommitted or staged, whether a file was moved aside or a config " +
  "rewritten, whether a stash was pushed, and whether the last edit landed " +
  "whole. Then continue the task from there.";

/**
 * Every run recorded on this run's branch, itself included: each id a holder
 * of the checkout they share can be recorded under.
 *
 * Selected on the branch, which is the key `checkoutClaim.ts` takes, rather
 * than walked over `continues_run` as `chainRuns` is. That walk exists for a
 * dependent not yet released, which has no branch recorded — and such a run
 * cannot hold a checkout, so for this question the two agree, and asking the
 * claim's own key keeps the claim and the rows from disagreeing about what the
 * same checkout is.
 */
export function runsOnBranch(run: CheckoutOwner): string[] {
  if (!run.repo_root || !run.worktree_branch) return [run.id];
  const rows = db()
    .prepare("SELECT id FROM runs WHERE repo_root = ? AND worktree_branch = ?")
    .all(run.repo_root, run.worktree_branch) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Why a conflict resolution, a Commit, a Purge or the merge queue holds this
 * run's branch, or null.
 *
 * None of them is an active run, so `activeRuns()` does not see them. Read off
 * their rows, and off the checkout claim `land.ts` takes, which is what covers
 * a resolution for the git calls before its row is written and a Commit or a
 * Purge for the whole of its write. It is read here in the same turn that
 * queues the run, so a resolution entering afterwards finds the run active and
 * refuses itself.
 *
 * Asked of every run on the branch, not of this one: a chain's links share the
 * checkout, so a resolution, a Commit or a land on any of them is the merge
 * this run's next cycle would be committing into.
 */
function branchHolderRefusal(run: RunRow): string | null {
  const writer = checkoutWriter(run);
  const ids = runsOnBranch(run);
  const among = ids.map(() => "?").join(",");
  const resolution =
    writer === "resolution" ||
    db()
      .prepare(
        `SELECT 1 FROM run_reviews WHERE run_id IN (${among}) AND kind = 'resolve' AND status = 'running' LIMIT 1`,
      )
      .get(...ids);
  const queued = db()
    .prepare(
      `SELECT status FROM merge_queue WHERE run_id IN (${among}) AND status IN ('landing','resolving') LIMIT 1`,
    )
    .get(...ids) as { status: "landing" | "resolving" } | undefined;
  if (resolution || queued?.status === "resolving") {
    return (
      "Claude is resolving a conflict on its branch, with the merge open in the " +
      "checkout this run would pick up in. Wait for the resolution to finish."
    );
  }
  if (writer === "commit") {
    return (
      "Its uncommitted work is being committed to its branch right now, from the " +
      "checkout this run would pick up in. Wait for that commit to finish."
    );
  }
  if (writer === "purge") {
    return (
      "Its branch is being purged right now, together with the checkout this run " +
      "would pick up in."
    );
  }
  if (queued) {
    return "The merge queue is landing its branch right now. Wait for that to finish.";
  }
  return null;
}

/**
 * Why a run that never ran a work cycle may not rejoin the queue as it is, or
 * null.
 *
 * The questions the release pass asks a `waiting` row — `releasableRuns` the
 * condition on each of its edges, and `admitWaiting` the one-continuer rule for
 * a branch continuer — asked again for the row `reopenRun` queues directly
 * because it already holds a workspace. Both answers can have changed since its
 * release. A predecessor picked up since may have ended in a way its condition
 * does not accept, or be running again; queued anyway, an `on-success` run
 * started behind a failed dependency, or beside the one it was ordered behind.
 * And for a continuer, `branchRivalOf` reads a terminal continuer with no work
 * cycle as not holding the branch, which is what let another continuer onto it:
 * queued anyway, it committed to one ref beside that other run.
 *
 * Every edge is asked, not the one that names the branch: a fan-in's other
 * dependencies are conditions this run started on just the same, and a run that
 * carries no branch has no other question to be asked.
 *
 * A run that ran a cycle is not asked: its condition was spent by starting, and
 * a continuer holds the branch, so admission refused every rival.
 */
function unworkedPickupRefusal(run: RunRow): string | null {
  if (ranWorkCycle({ iterations: run.iterations, refundedCycles: refundedCyclesOf(run) })) {
    return null;
  }
  const predecessorId = run.continues_run;
  if (predecessorId) {
    const mine = db()
      .prepare("SELECT edge FROM run_deps WHERE run_id = ? AND depends_on = ?")
      .get(run.id, predecessorId) as { edge: DependencyEdge } | undefined;
    const rival = branchRivalOf(run.id, predecessorId, mine?.edge ?? null);
    if (rival) {
      return (
        `Run ${shortId(rival.id)} carries on run ${shortId(predecessorId)}'s branch now (it is ${rival.status}), ` +
        "and two runs cannot extend the same branch. This run never ran a work cycle on it, so there is " +
        `no work of its own to pick up; start a new run continuing run ${shortId(rival.id)}'s branch instead.`
      );
    }
  }

  // `run_deps` cascades with the dependency, so a dependency that is gone takes
  // its condition with it and there is none left to ask again.
  const links = db()
    .prepare("SELECT run_id AS runId, depends_on AS dependsOn, edge FROM run_deps WHERE run_id = ?")
    .all(run.id) as DependencyLink[];
  const dependencies = links
    .map((link) => getRun(link.dependsOn))
    .filter((dependency): dependency is RunRow => dependency !== undefined);
  const { release, block, notNeeded } = releasableRuns(
    [
      { id: run.id, status: "waiting", iterations: 0, refundedCycles: 0, restartClosed: false },
      ...dependencies.map((dependency) => ({
        id: dependency.id,
        status: dependency.status,
        iterations: dependency.iterations,
        refundedCycles: refundedCyclesOf(dependency),
        restartClosed: restartClosedOf(dependency),
      })),
    ],
    links,
  );
  if (release.includes(run.id)) return null;
  const verdict = block[0]?.reason ?? notNeeded[0]?.reason;
  if (verdict) {
    return `It never ran a work cycle, and a run it was set to start after no longer lets it start. ${verdict}`;
  }
  // Neither verdict, so the pass left it waiting on a dependency still in
  // flight — the one a pick-up put back in the queue.
  const running = dependencies.find((dependency) => !TERMINAL_STATUSES.includes(dependency.status));
  if (!running) {
    return "A run it was set to start after has not ended. Pick this one up again after that.";
  }
  return (
    `Run ${shortId(running.id)} is ${running.status} again, and this run starts only once it has ended. ` +
    "Pick this one up again after that."
  );
}

/**
 * Put a finished run back to work, continuing its Claude Code session, and
 * optionally say something to it.
 *
 * Distinct from `resumeRun`, which un-parks a run that was always going to
 * carry on by itself. This one reopens a row that had reached a terminal state:
 * a crash, a non-zero exit, a restart, an operator stop, a guard, or the agent
 * reporting the task done. Nothing about the run is rebuilt — it keeps its
 * folder, its checkout, its branch, its session id and its spend, so `startRun`
 * resumes the same conversation rather than starting a new one.
 *
 * It takes a budget because the usual reason a run needs picking up is that its
 * own limits ended it, and re-queueing it under the limits that stopped it just
 * reproduces the stop. The three carried-forward guards are checked here rather
 * than left to the pre-cycle check, which would refuse a few seconds later with
 * the run already flickering queued → stopped and no indication of what to
 * change. The terminus pair is checked here too, and for a different reason: it
 * is a fact about the budget rather than about this run, and this is the one
 * door every caller goes through — `reopenFleet` reaches this function without
 * passing the route where that refusal used to live alone.
 *
 * `completed` is included because the agent's judgement that a task is finished
 * is not the operator's. What it costs is one branch, and `reopenPrompt` owns
 * it: a run whose agent replied DONE carries `donePushbackPrompt` when the
 * operator wrote no note, because the continuation prompt asks for DONE if the
 * work is complete and would buy an immediate second one. A run that ended by
 * using up its cycle cap is `completed` too and said nothing of the kind, so it
 * is continued like the `failed` and `stopped` runs it resembles.
 *
 * `started_at` is cleared, and that is the one deliberate difference from a
 * pause. A parked run keeps its original start so wall clock stays a terminus
 * it cannot wait out; a finished run picked up by hand is a fresh attempt the
 * operator decided on, and charging it for the hours or days it spent dead
 * would refuse every run older than its own time limit.
 */
export function reopenRun(
  id: string,
  budget: unknown,
  followUp?: string,
): ReopenOutcome {
  // Picking a run up is starting one, so it goes through the same door
  // `createRun` does — reported here rather than thrown, because this function
  // already answers refusals as a sentence the run page renders.
  const notOwner = dataDirRefusal();
  if (notOwner) return { ok: false, reason: notOwner };

  const run = getRun(id);
  if (!run) return { ok: false, reason: "No such run." };

  // A run that never started work is picked up by going back to `waiting`, not
  // by joining the queue: there is no session to continue and, more to the
  // point, no workspace, and `admitWaiting` is what plans one. That is decided
  // by what the row holds and never by the status it ended in, because a run
  // behind a dependency ends three ways without ever being released: `blocked`
  // by the cascade, `stopped` while it waited (by `stopRun`, and by every boot
  // until boots stopped writing it, so old databases hold such rows), and
  // `failed` by `admitWaiting` itself. Queued, the last two worked in
  // `work_dir ?? folder`, which for such a row is the operator's own folder:
  // no checkout, and no wait for the run it was chained behind. `work_dir`
  // alone is not the test, because a row written before that column has none
  // either and did its work in its folder; a session or a counted cycle is what
  // says it started, and it rejoins the queue there.
  const neverStarted =
    run.work_dir === null && !run.session_id && run.iterations === 0;
  const waitingAgain =
    neverStarted && (run.status === "blocked" || REOPENABLE.includes(run.status));
  // A run its own guard refused before its first work cycle is the other kind
  // of `blocked`, and it is the case this function's budget argument exists
  // for: raising the limit is the fix, and refusing it left the operator
  // retyping the prompt and the budget into the new-run form. `ensureWorktree`
  // runs before the guard, so it already holds a workspace, and a checkout
  // whose branch was orphaned for as long as there was no way back to this
  // row. It therefore rejoins the queue like any other terminal row rather than
  // going back to `waiting`, where `admitWaiting` would plan a second checkout
  // slot on top of the first. Told apart by the columns, never by the reason
  // text, which is prose.
  const guardRefused = run.status === "blocked" && !waitingAgain;
  if (!waitingAgain && !guardRefused && !REOPENABLE.includes(run.status)) {
    return {
      ok: false,
      reason: `This run is ${run.status}, so there is nothing here to pick up.`,
    };
  }

  // A member of a halted workflow is not picked up one run at a time. A halt is
  // terminal for the whole instance by design — `stopInstance` has no resume —
  // and the guard that bounds a workflow's spending acts only on an instance
  // that is `started`, so a run restarted from here would work, and spend, under
  // a workflow the instance page reports as stopped with nothing able to stop it
  // again. Refused after the status gate rather than before it, so a member that
  // was never pickable in the first place still gets the answer about itself.
  const haltedWith = haltedWorkflowOf(id);
  if (haltedWith) {
    return {
      ok: false,
      reason: `This run was stopped with all of workflow “${haltedWith}”, and stopping a workflow run is final. Start that workflow again rather than picking one of its runs back up.`,
    };
  }
  const sharedFolder = memberSharedFolderRefusal(id);
  if (sharedFolder) return { ok: false, reason: sharedFolder };

  // Only on the way to the queue: a row going back to `waiting` is asked both
  // questions by the release pass. Ahead of the checkout below, whose "wait for
  // that run to finish" is wrong advice when the holder is a rival continuer.
  if (!waitingAgain) {
    const notReleasable = unworkedPickupRefusal(run);
    if (notReleasable) return { ok: false, reason: notReleasable };
  }

  // Its checkout may have been handed to a newer run while it was dead:
  // `allocateSlotPath` only avoids slots that an *active* run holds, and a
  // terminal row is not active. `ensureWorktree` would refuse the branch rather
  // than corrupt anything, but only after this run had been queued and had
  // taken its turn — saying so now is the difference between an explanation and
  // a second failure.
  if (run.worktree_path) {
    const holder = activeRuns().find(
      (r) => r.worktree_path === run.worktree_path,
    );
    if (holder) {
      return {
        ok: false,
        reason: `Its isolated checkout is in use by run ${holder.id.slice(0, 8)}. Its own work is still on branch ${run.worktree_branch}; wait for that run to finish.`,
      };
    }
    // Not a run, so the question above cannot see it: a review block has the
    // checkout switched to another branch while its verify command runs, and
    // `ensureWorktree` would switch it back under that command.
    if (isSlotBorrowed(run.worktree_path)) {
      return {
        ok: false,
        reason: `Its isolated checkout is being used for a review block's verify command on another branch. Its own work is still on branch ${run.worktree_branch}; try again once that command has finished.`,
      };
    }
  }

  // The same question about a holder that is not a run. A resolution's merge is
  // open in this run's own slot with the conflicted files still marked, and the
  // cycle this would start is granted `git add` and `git commit` there; a land
  // is part-way through merging the branch this run would go on committing to.
  const branchHeld = branchHolderRefusal(run);
  if (branchHeld) return { ok: false, reason: branchHeld };

  const policy = normalizePolicy(budget);
  const spentUSD = run.spent_usd + run.spent_usd_est;
  const spentTokens = run.spent_tokens + run.spent_tokens_est;

  // The terminus pair, refused at this door rather than only at the route's.
  // `POST /api/runs/[id]/reopen` already answers it with the longer explanation
  // a form can show, and keeps doing so — but that route is one of the two ways
  // in, and the other is `reopenFleet`, which calls this function directly with
  // a budget composed by a sheet that has no time-limit field at all. Without
  // this, one press could queue twenty-five runs with no monotone terminus
  // between them. `evaluateBudget` does refuse the pair again as `no_terminus`,
  // but only once the row has flickered queued → blocked with nothing said
  // about what to change, which is the same few-seconds-later refusal the three
  // carried-forward checks below exist to pre-empt.
  if (policy.maxIterations === null && policy.maxDurationMinutes === null) {
    return {
      ok: false,
      reason:
        "This run would have no work-cycle limit and no time limit, so nothing " +
        "would ever end it. Give it one of the two.",
    };
  }
  // The cap every guard site reads, widened by what task checks have granted,
  // and the door has to read it too or the two disagree in both directions: a
  // pick-up the guard would admit is refused here, and a limit typed as a total
  // buys the old grants over again on top. Carried rather than zeroed, because
  // `reopenRestartClosed` picks a restart's runs up through this door on their
  // own stored budgets, and the column is on the row so that a restart does not
  // hand a run back its whole `maxValidationCycles` allowance.
  const grantedCycles = run.validation_cycles;
  if (
    policy.maxIterations !== null &&
    run.iterations >= policy.maxIterations + grantedCycles
  ) {
    return {
      ok: false,
      reason:
        grantedCycles > 0
          ? `This run has already used ${run.iterations} work cycles, and the check on its task granted ${grantedCycles} of them on top of its limit. Raise the cycle limit above ${
              run.iterations - grantedCycles
            } to carry on.`
          : `This run has already used ${run.iterations} work ${
              run.iterations === 1 ? "cycle" : "cycles"
            }. Raise the cycle limit above that to carry on.`,
    };
  }
  if (policy.maxRunCostUSD !== null && spentUSD >= policy.maxRunCostUSD) {
    return {
      ok: false,
      reason: `This run has already spent $${spentUSD.toFixed(2)}. Raise the spending limit above that to carry on.`,
    };
  }
  if (policy.maxRunTokens !== null && spentTokens >= policy.maxRunTokens) {
    return {
      ok: false,
      reason: `This run has already used ${spentTokens.toLocaleString()} tokens. Raise the token limit above that to carry on.`,
    };
  }

  // The agent is carried the same way and more simply: the `agent` column is
  // not touched here at all, and there is no argument on this function and no
  // field on the reopen route that could reach it. Same reasoning as
  // `permissionMode` below — the operator answered that question when they
  // started the run, and picking it up again is not a second chance to answer
  // it. The definition is the run's own copy, so this is also the one path where
  // a run whose agent has since been deleted is still picked up *as* the agent
  // it ran as, rather than being refused or quietly losing it.

  // Carried from the stored blob rather than accepted from the caller: this
  // value reaches `--permission-mode` on a process that edits files, and
  // reopening a run is not a reason to open a second path to it.
  const stored = JSON.parse(run.budget) as Record<string, unknown>;
  const blob = JSON.stringify({ ...policy, permissionMode: stored.permissionMode });

  // Resolved to the literal text the next cycle will send, rather than to a
  // flag the loop re-interprets later: the choice depends on the status this
  // run is being picked up *from*, which the queued row no longer records.
  const note = String(followUp ?? "").trim();
  const firstPrompt = reopenPrompt({
    status: run.status,
    reportedDone: run.reported_done !== 0,
    sessionId: run.session_id,
    note,
    donePushback: getSettings().donePushbackPrompt,
    // Read here rather than after the UPDATE below, which clears both columns
    // in the same statement that queues the run.
    restartKilled: cycleCutByRestart(run),
  });
  // Text this app chose carries the stopped-tasks note; the operator's own
  // words go as typed.
  const firstFollowUp = !firstPrompt
    ? null
    : note
      ? firstPrompt
      : withStoppedTasksNotice(id, firstPrompt);

  const flip = db()
    .prepare(
      // `restart_closed=0`: this run is no longer sitting recoverable, so it
      // leaves the count the restart notice offers to pick up. Cleared here
      // rather than when it next ends, because what that count answers is "how
      // many runs is the restart still holding up", not "how many did it touch".
      // `restart_cut_cycle=0` goes with it, because it describes the ending this
      // row records and only a shutdown rewrites it: a later boot that sets
      // `restart_closed` again from its queued or paused branch would otherwise
      // tell a run whose last cycle finished cleanly that it was cut off.
      //
      // `set_aside_at=NULL` for the mirror of that reason. Setting a run aside
      // says "not with the others", and this is the operator picking up this one
      // run, by name, on its own page — the decision being taken back rather
      // than worked around. Leaving it set would mean a run that had been picked
      // up and had run again was still excluded from the next bulk pick-up, on
      // the strength of something somebody decided about a previous ending.
      //
      // `needs_review_reason=NULL` beside `stop_reason`, and for its reason: the
      // column describes the ending the row records, and a reopened run may end
      // without re-entering the loop at all — stopped while queued, closed out
      // by a boot — after which a reason left behind would be describing an
      // ending two segments old. `ending_code=NULL` beside both, for the same
      // reason: every way of ending the new segment writes its own.
      //
      // `paused_ms=0` travels with `started_at=NULL` and may never be separated
      // from it: the accumulator is a correction to the span since that instant,
      // so carrying yesterday's four parked hours over to a clock that restarts
      // here would hand the picked-up run four hours of credit against a
      // duration cap it has not spent a minute of. `paused_at=NULL` for the same
      // reason — a row reopened from `stopped` may still carry the park it was
      // stopped in on a database written before that was closed off.
      //
      // `refusal_pauses=0` and not `pause_count=0`. The refusal allowance is
      // the one `MAX_PAUSES_PER_RUN` bounds, and a run it ended `pauses-spent`
      // would otherwise fail again at the next wall without waiting once.
      // `pause_count` stays because `ensureWorktree` reads it as "has worked
      // before", and zeroing it would send a run parked in its first cycle
      // past the orphaned-branch guard.
      //
      // `verdicts_unread_since=NULL` because it is a park's carry and this is
      // not a park's resume. Every ending above the verdict boundary leaves it
      // set, `needs-review` included, and a run that said it could not finish
      // must never be sent back into a cycle by a verdict — least of all on the
      // pick-up of the operator who came to answer it. A pick-up stays the
      // fresh segment it has always been, and `reopened_at` is what keeps it
      // one: a check the ending did not wait for began before it.
      `UPDATE runs SET status=?, queued_at=?, budget=?, max_iterations=?, follow_up=?,
         follow_up_is_note=?, reopened_at=?,
         started_at=NULL, finished_at=NULL, exit_code=NULL, stop_reason=NULL,
         needs_review_reason=NULL, ending_code=NULL, paused_ms=0, paused_at=NULL, refusal_pauses=0,
         resume_at=NULL, restart_closed=0, restart_cut_cycle=0, set_aside_at=NULL,
         verdicts_unread_since=NULL
         WHERE id=? AND status=?`,
    )
    .run(
      waitingAgain ? "waiting" : "queued",
      // As `createRun` writes it: a `waiting` row is stamped by its release.
      waitingAgain ? null : Date.now(),
      blob,
      policy.maxIterations ?? 0,
      firstFollowUp,
      // `reopenPrompt` returns the note whenever there is one, so this is what
      // `firstFollowUp` holds.
      note ? 1 : 0,
      // `origin` is deliberately untouched: it says which route *created* this
      // run, and rewriting it here would lose that while `created_at` went on
      // pointing at the original creation. A pick-up is its own act and gets its
      // own column, with the request that asked for it on the request log.
      Date.now(),
      id,
      run.status,
    );
  if (flip.changes !== 1) {
    return { ok: false, reason: "This run changed state before it could be picked up." };
  }
  // The boot's `failed` and the sweeper's `stopped` reach a terminal status
  // without passing the loop's `finally`, which is where every other ending
  // releases a wait. A pick-up is the one door back from all of them, so a
  // request this run filed before it ended cannot park the picked-up run at its
  // first cycle boundary; if it still needs the stack it asks again.
  releaseStackWait(id);

  emit({
    runId: id,
    ts: Date.now(),
    kind: "status",
    payload: waitingAgain
      ? {
          status: "waiting",
          // Worded for every ending this branch takes and for either edge: a
          // row stopped while it waited has never said anything about its
          // dependencies, and an `on-finish` edge does not wait for success.
          message:
            "Picked up again. It never started, so it goes back to waiting on the runs ahead of it. It joins the queue by itself when they let it, and ends with a reason naming any run that cannot.",
        }
      : {
          status: "queued",
          message: !run.session_id
            ? note
              ? "Picked up again. It never reported a session to resume, so it starts from the original task with your note added to it."
              : "Picked up again. It never reported a session to resume, so it starts from the original task."
            : note
              ? "Picked up again — your note goes to the session it left off in."
              : "Picked up again — it continues the session it left off in.",
        },
  });

  // Whatever this run's own ending blocked is asked again too, transitively:
  // the reason those rows carry is a sentence about an ending that is now being
  // undone, and nothing else would ever revisit it.
  const woken = reviveBlockedDependents([id]);

  if (waitingAgain || woken > 0) {
    // Decides this row and everything just woken behind it, in one pass and on
    // what is true now — admitting what can start and re-blocking what cannot.
    //
    // The pass must run whenever the revive woke anything, not only when this
    // row went back to waiting: a run picked up from a terminal status joins
    // the queue, and a woken dependent that another dependency still fails
    // would otherwise sit `waiting` with a null reason — its own answer
    // deferred to this row's next ending, which a run that never promotes
    // never reaches. Nothing behind this row is released early: it is
    // non-terminal now, and a run is admitted only once every one of its
    // dependencies has satisfied it.
    releaseDependents();
  }

  // Outside any claim of its own: a queued row holds nothing, and
  // `promoteQueued` is what decides whether its folder is free.
  promoteQueued();
  return { ok: true };
}

/**
 * Signal every live agent, for a server that is shutting down.
 *
 * Only needed because agents are spawned `detached`: that takes them out of the
 * terminal's foreground process group, so Ctrl-C during `npm run dev` no longer
 * reaches them and would otherwise leave a real, billed agent running. Under
 * Docker the container cgroup handles it and this is redundant.
 *
 * The last step of `shutdownRuns` rather than the whole of it: the ladder in
 * `interruptRun` gets there first with `SIGINT`, and this is the sweep for
 * anything that outlived it. The children in `assistProcs` are swept with the
 * cycles, because they are spawned `detached` for the same reason and a Ctrl-C
 * misses them in the same way.
 *
 * So is a land's verify command, and here alone: the lands are waited on and
 * never signalled, so a check still running when the grace is spent is ended
 * with everything it started rather than left behind with no timer on it.
 */
export function killAllAgents(sig: NodeJS.Signals = "SIGTERM"): number {
  let n = 0;
  for (const child of [...procs.values(), ...assistProcs, ...runningVerifyChildren()]) {
    signalTree(child, sig);
    n += 1;
  }
  return n;
}

/**
 * `interruptRun`'s ladder, for a child that has no run to record a reason on.
 *
 * The same three rungs for the same reasons: a CLI that handles `SIGINT` may
 * still print its `result`, which is what makes a review's or a turn's cost
 * measured rather than lost, and each later rung asks whether the child is still
 * registered rather than reading `child.killed`, which is true once anything has
 * been sent.
 */
function interruptAssistChild(child: SignalTarget): void {
  signalTree(child, "SIGINT");
  setTimeout(() => {
    if (assistProcs.has(child)) signalTree(child, "SIGTERM");
  }, 3_000).unref?.();
  setTimeout(() => {
    if (assistProcs.has(child)) signalTree(child, "SIGKILL");
  }, 8_000).unref?.();
}

/* ------------------------------------------------------------------ */
/* Shutdown                                                            */
/* ------------------------------------------------------------------ */

/**
 * How long the shutdown waits for its children to die and its loops to settle.
 *
 * Chosen against `interruptRun`'s own ladder, which is what does the signalling
 * here: `SIGINT` at once, `SIGTERM` at 3s, `SIGKILL` at 8s. Ten seconds is the
 * first moment after that last step at which a child can be said not to be
 * coming back. It is a ceiling and not a wait — the loop below returns as soon
 * as nothing is left in flight, which is the ordinary case, since a CLI that
 * handles `SIGINT` exits in about a second.
 *
 * `docker-compose.yml` sets `stop_grace_period` above this. Docker's default is
 * 10s and would `SIGKILL` the server at the exact moment the last agent died,
 * which is the accounting this whole path exists to recover. Both halves of
 * that — the ladder below this number, and `stop_grace_period` above it with
 * room left for `reconcileInterruptedCycles` — are pinned in
 * `deployment.test.ts`, because neither file typechecks against the other.
 */
export const SHUTDOWN_GRACE_MS = 10_000;

/** How often the wait below re-asks. Cheap: map lookups, and no query. */
const SHUTDOWN_POLL_MS = 100;

/**
 * True while the process is going down, so nothing new is started.
 *
 * `globalThis` for the reason every other long-lived flag here is. Read by
 * `promoteQueued`, which is the one route to a spawn: without it a run settling
 * during the grace below would reach its `finally`, call `promoteQueued`, and
 * start a fresh billed agent on the way out of the door.
 */
const shutdown = ((globalThis as unknown as { __ufShutdown?: { active: boolean } })
  .__ufShutdown ??= { active: false });

export const isShuttingDown = (): boolean => shutdown.active;

/**
 * Every `startRun` loop in this process that has not yet written its run's
 * ending, and how many killed cycles each has reconciled itself.
 *
 * `shutdownRuns` is the reader. Its wait used to end on a reading of the row,
 * no cycle in flight, and the loop's post-cycle UPDATE clears
 * `active_started_at` a transcript read before the status and the stop reason
 * are written: under `npm run dev` the process exited in that gap and left the
 * row `running` with no reason, for the next boot to fail. Only the loop knows
 * when it is done with the row, so it says so here, in its `finally`.
 *
 * The count is for the shutdown's log line. A loop that settles inside the
 * grace recovers its own cycle, which is the ordinary case, and leaves the
 * mop-up nothing to find, so a line counting the mop-up alone said 0 beside a
 * row carrying the recovered spend.
 */
type RunLoop = { reconciled: number };
const runLoops = ((globalThis as unknown as { __ufRunLoops?: Map<string, RunLoop> })
  .__ufRunLoops ??= new Map<string, RunLoop>());

/**
 * Every land in this process that has not yet written its ending: a `landRun`,
 * whichever door called it, and a merge-queue row from the moment `drainRepo`
 * takes it until the status it is given has been written. A `deliverRun` too,
 * from its folder claim to the row write that records its pull request: an
 * exit between its push and that write publishes a branch with no pull request
 * and no record that it left.
 *
 * `shutdownRuns` is the reader, and it waits for the ones in flight at the
 * signal inside the grace it already gives the loops. Nothing it does signals
 * them, and nothing else here could: the `git merge` is a plain `git()` child
 * that no registry held, so a SIGTERM mid-land let the process exit as soon as
 * the cycles had settled. Under Docker that takes the merge down with PID 1
 * and can leave `MERGE_HEAD` or `index.lock` in the operator's own checkout;
 * on a host the orphaned merge finishes and nothing records that it landed.
 *
 * The queue's row is held as well as the `landRun` inside it because a row
 * can be `landing` before `landRun` is reached, in `landState`, and
 * `resolving` while its resolution child dies on the ladder and the drain's
 * two-second poll has still to see it: both end in a status write the boot
 * would otherwise make for them with "The server restarted while this was
 * landing".
 *
 * Symbols rather than folder names, so a land and the row around it are two
 * entries that each take off only their own.
 */
const landsInFlight = ((globalThis as unknown as { __ufLandsInFlight?: Set<symbol> })
  .__ufLandsInFlight ??= new Set<symbol>());

/**
 * Put a land where shutdown will wait for it, and return what takes it off.
 *
 * Take it in the same synchronous stretch as the `isShuttingDown()` read that
 * let the land through, and undo it in a `finally` after its last write: the
 * shutdown waits only on entries that exist when it starts, so one taken after
 * an `await` can miss it, and one left behind holds every later shutdown for
 * its whole grace.
 */
export function trackLand(): () => void {
  const land = Symbol("land");
  landsInFlight.add(land);
  return () => {
    landsInFlight.delete(land);
  };
}

/**
 * Rows whose cycle was in flight when everything stopped.
 *
 * `active_started_at` is what makes this answerable from outside `startRun`'s
 * frame, which is the whole reason that column exists — it is the cycle's own
 * lower bound, and a run between cycles has it null.
 */
function cyclesInFlight(): RunRow[] {
  return db()
    .prepare(
      "SELECT * FROM runs WHERE status = 'running' AND active_started_at IS NOT NULL",
    )
    .all() as RunRow[];
}

/**
 * What a cycle no loop came back for spent, from whichever record its provider
 * keeps. A Codex session id names a thread in `$CODEX_HOME/sessions`, which
 * `reconcileKilledCycle` does not look in: handed one, it answers "no
 * transcripts" for a cycle whose rollout recorded every request, and the run
 * goes on to cross its token limit again with nothing in its log but that the
 * spend "is missing". Tokens only for Codex, and never a dollar figure.
 */
async function interruptedCycleEstimate(
  run: RunRow,
): Promise<{ costUSD: number; tokens: number } | null> {
  if (run.provider !== "codex") {
    return reconcileKilledCycle(run.session_id, run.active_started_at!);
  }
  if (!run.session_id) return null;
  const reading = readCodexCycleSince(run.session_id, run.active_started_at!);
  return reading && reading.tokens > 0 ? { costUSD: 0, tokens: reading.tokens } : null;
}

/**
 * Recover what the interrupted cycles spent, and stop claiming they are open.
 *
 * The mechanism is `reconcileKilledCycle`, which already existed and was
 * reachable from exactly one place: inside `startRun`'s loop, after
 * `runIteration` returns. A `process.exit(0)` on the next line after
 * `killAllAgents` meant no suspended frame ever resumed, so a routine
 * `docker compose up --build` discarded every in-flight cycle's measured spend
 * — invisible afterwards to `RunProgress.spentGuardUSD`, to `maxRunCostUSD` and
 * to the instance budget, so a run picked up later could overshoot its own cost
 * limit by a full cycle with nothing saying why.
 *
 * The loops are given their chance first and this is the mop-up, which is also
 * what keeps the two from double-counting: the loop's own post-cycle UPDATE
 * clears `active_started_at` in the same statement that writes the estimate, so
 * a row it has settled is not selected here, and the UPDATE below is guarded on
 * the same column for the interleaving where it settles in between.
 *
 * A cycle whose estimate cannot be recovered says so in the run's own log,
 * because a run whose spend is understated and a run that spent nothing are
 * indistinguishable on every page in this app.
 *
 * It writes the **displayed** half of what `reconcileKilledCycle` returns,
 * which is what `spent_usd_est` is and the only half that has a column. The
 * guard-rate half lives in `startRun`'s own frame and does not survive the
 * restart, so a run picked up afterwards carries a guard reading that is a
 * floor — the same understatement that existed before the split, now confined
 * to a run whose model is unpriced *and* whose cycle died in a restart.
 *
 * The cycle is charged to `iterations` in the same statement. The loop counts
 * a cycle into its local before the spawn and writes it to the row only after
 * the cycle returns, so a cycle no loop came back for was billed and never
 * counted: a run picked up on `maxIterations: 1` was handed that cycle again.
 *
 * `crash` is the boot's call, for a process that never reached its shutdown —
 * a `SIGKILL`, an OOM kill, a host that lost power — and differs only in what
 * the run's log says happened.
 */
export async function reconcileInterruptedCycles(
  cause: "shutdown" | "crash" = "shutdown",
): Promise<number> {
  let recovered = 0;

  for (const run of cyclesInFlight()) {
    const est = await interruptedCycleEstimate(run);

    // Relative, and guarded on the column the loop clears: whichever of the two
    // writes lands second is a no-op rather than a second charge. The loop's
    // own write of `iterations` is absolute and its local already holds this
    // cycle, so landing after this one it writes the same count.
    const wrote = db()
      .prepare(
        "UPDATE runs SET spent_usd_est = spent_usd_est + ?," +
          " spent_tokens_est = spent_tokens_est + ?," +
          " iterations = MAX(iterations, COALESCE(active_iteration, iterations))," +
          " active_iteration = NULL, active_started_at = NULL, active_budget_usd = NULL" +
          " WHERE id = ? AND active_started_at IS NOT NULL",
      )
      .run(est?.costUSD ?? 0, est?.tokens ?? 0, run.id);
    if (wrote.changes !== 1) continue;

    const what =
      cause === "shutdown"
        ? `The server shut down during work cycle ${run.active_iteration ?? "?"}`
        : `The server stopped during work cycle ${run.active_iteration ?? "?"} ` +
          "without shutting down cleanly";
    if (est && run.provider === "codex") {
      recovered += 1;
      log(
        run.id,
        `${what}. Codex never reported its usage, so ` +
          `${est.tokens.toLocaleString()} tokens are counted from the ` +
          "thread's session log rather than reported.",
      );
    } else if (est) {
      recovered += 1;
      log(
        run.id,
        `${what}. Claude Code never reported what it cost, so ` +
          `$${est.costUSD.toFixed(2)} is reconciled from this session's ` +
          "transcripts rather than measured.",
      );
    } else {
      log(
        run.id,
        `${what} and no ${
          run.provider === "codex" ? "session log" : "transcript"
        } records for it could be read, so whatever ` +
          "that cycle spent is missing from this run's total.",
      );
    }
  }

  return recovered;
}

/**
 * Take the server down without throwing away what its agents were doing.
 *
 * The handler this replaces was synchronous end to end — `killAllAgents(sig)`,
 * `releaseDataDir()`, `process.exit(0)` — so twenty-five suspended `startRun`
 * frames never resumed and nothing after `await runIteration(...)` ever ran.
 * Three things were lost every time, and each already had a mechanism written
 * for it: the cycle's spend (`reconcileKilledCycle`), the two columns saying a
 * cycle is in flight, and any account of the ending better than "the server
 * restarted" discovered at the next boot.
 *
 * The order is the whole of it.
 *
 *  1. **Nothing new starts.** The flag is set before anything is signalled,
 *     because a run that settles during the wait reaches its `finally` and
 *     calls `promoteQueued`.
 *  2. **Every live run is interrupted rather than merely signalled**, through
 *     the same single kill path an operator's Stop uses. That buys the `SIGINT`
 *     first — a CLI that handles it may still print `result`, which is the
 *     difference between this cycle's cost being measured and being estimated —
 *     and it is what stops the loop spawning the *next* cycle when its child
 *     dies, which a bare kill would not have done now that the process lingers.
 *     It also gives the run an ending that names the shutdown, instead of
 *     `Claude Code exited with code -1`. Every child in `assistProcs` gets the
 *     same ladder, since no run's Stop path reaches it.
 *  3. **The loops are given their grace**, bounded, and return early the moment
 *     every loop it interrupted has written its run's ending and every land
 *     in flight at the signal has written its own.
 *  4. **Whatever they did not finish is mopped up**, then anything still alive
 *     is killed outright.
 *
 * Deliberately does *not* touch `reconcileOnBoot`'s rule that a restart never
 * resumes anything. This is about accounting for the cycle and making the
 * recovery tractable; a run stopped here is picked up by a person, as before.
 *
 * And all of it is the *owner's* to do, which is asked here rather than by the
 * signal handler for the reason every other writer asks it at the write.
 */
export async function shutdownRuns(
  sig: NodeJS.Signals,
): Promise<{ signalled: number; closed: number; recovered: number }> {
  shutdown.active = true;

  // Ownership, read at the write. The `SELECT` below is install-wide by
  // design — see its own comment — so in a process that does not own this
  // directory the whole of what follows lands on somebody else's live runs:
  // a `shutdown` event and its outbound webhook, `restart_cut_cycle`, and
  // `active_started_at` cleared on cycles whose agents are still working and
  // still billing. That last one is the serious half and it fails open —
  // `installBudget` and a workflow instance's budget both bound their spend
  // below by that column, so nulling it widens two limits at once, silently,
  // in the direction a guard may never move by accident. The second process is
  // not hypothetical: it is the dev server an agent starts against an inherited
  // `DATA_DIR`, and it is this server itself from the beat at which `heartbeat`
  // finds the lock in another name.
  //
  // Its own children are killed anyway — they are this process's whatever the
  // lock says — and outright, because the caller exits the moment this returns,
  // so there is no grace left in which a gentler signal could be noticed. The
  // three counts are what the shutdown *accounted for*, and it accounted for
  // nothing.
  if (!mayWriteDataDir()) {
    killAllAgents("SIGKILL");
    return { signalled: 0, closed: 0, recovered: 0 };
  }

  const live = [...procs.keys()];
  const pending = db()
    .prepare("SELECT id FROM runs WHERE status = 'running'")
    .all() as { id: string }[];
  // The loops behind those rows, as they stand before anything is signalled,
  // so what each reconciles from here on is what this shutdown interrupted.
  const loops = pending.flatMap(({ id }) => {
    const loop = runLoops.get(id);
    return loop ? [{ id, loop, reconciledBefore: loop.reconciled }] : [];
  });

  // Every `running` row, not only the ones holding a child: a run in its
  // pre-cycle transcript scan has no process to signal and is very much about
  // to spawn one, and `interruptRun` is what its next checkpoint reads.
  //
  // Which of the two each row was is recorded here, before the signal, because
  // nothing after it can tell: both end `stopped` with the same reason, and the
  // child is gone from `procs` the moment it closes. `cycleCutByRestart` reads
  // it to decide whether a pick-up is told its last cycle was cut off.
  //
  // `restart_closed` is deliberately not written here. Interrupting a row does
  // not decide its ending: a loop suspended at a cycle boundary — waiting for a
  // completion verdict, or in its pre-cycle scan with a guard about to refuse —
  // goes on to the ending it had already earned, DONE, the cycle cap or the
  // guard's, and flagging it here put a finished run in the restart notice,
  // whose press re-queued it to work on a task it had completed. The loop sets
  // the flag when the ending it writes is this interrupt's, and a row whose
  // loop never gets that far is still `running` for the boot, which flags it.
  const markCutCycle = db().prepare(
    "UPDATE runs SET restart_cut_cycle = ? WHERE id = ?",
  );
  for (const { id } of pending) {
    const cutCycle = procs.has(id);
    interruptRun(id, {
      kind: "shutdown",
      reason: `The server shut down (${sig}) while this run was working. Its work is on disk; pick it up to carry on.`,
      pause: false,
      at: Date.now(),
    });
    markCutCycle.run(cutCycle ? 1 : 0, id);
  }

  // The children that are not work cycles: a review, a resolution, a
  // validation, a chat turn, a block's turn. `interruptRun` never reaches them,
  // and before this nothing else here did either, so a server stopped from its
  // terminal exited in a tenth of a second and left each one running on its
  // own session, billed, with its row closed later by a boot that took the
  // child to be gone. Only the ones alive now are waited on below; one spawned
  // during the wait is the final sweep's.
  const assists = [...assistProcs];
  for (const child of assists) interruptAssistChild(child);

  // The lands are waited on and never signalled. A merge part-way through is
  // the one write here that is worse interrupted than left to finish. Every
  // door to one reads the flag set above before it registers, so a land this
  // snapshot misses is one that never begins a merge.
  const lands = [...landsInFlight];

  // Waits for the children to go *and* for the loops behind them to write the
  // run's ending: what the cycle cost, then the status and the stop reason.
  // Asked of the loop rather than read off the row, because the post-cycle
  // UPDATE clears `active_started_at` a transcript read before the status
  // write, and a run caught in its pre-cycle scan never had the column set at
  // all. Bounded by the loops this process is running rather than by every
  // row claiming a cycle: a row left over from a crash has no loop coming for
  // it, and waiting the full grace out for one would make every shutdown as
  // slow as the worst one. The mop-up below covers it.
  //
  // The lands share the grace rather than holding one of their own, and that
  // is not a clock on the merge: it signals nothing and fails nothing, and the
  // process was exiting at this signal whatever the merge was doing. What it
  // changes is only that the exit now waits for the merge, up to the bound
  // the platform's own stop deadline was already set against.
  const stillSettling = () =>
    procs.size > 0 ||
    assists.some((child) => assistProcs.has(child)) ||
    loops.some(({ id, loop }) => runLoops.get(id) === loop) ||
    lands.some((land) => landsInFlight.has(land));

  const until = Date.now() + SHUTDOWN_GRACE_MS;
  while (Date.now() < until && stillSettling()) {
    await new Promise((r) => setTimeout(r, SHUTDOWN_POLL_MS));
  }

  // Counted before the mop-up, not after it. A loop bumps its count and clears
  // `active_started_at` in one synchronous stretch, so a cycle counted here is
  // one the mop-up cannot select, and a loop still reconciling now is left to
  // the mop-up's count: no cycle is reported by both. The price is a loop whose
  // write lands during the mop-up's own read being reported by neither, which
  // takes a grace that ran out mid-read.
  const recoveredByLoops = loops.reduce(
    (n, { loop, reconciledBefore }) => n + loop.reconciled - reconciledBefore,
    0,
  );
  const recovered = recoveredByLoops + (await reconcileInterruptedCycles());

  // Nothing may outlive this process: an agent detached from the terminal's
  // foreground group survives a Ctrl-C on its own, and under Docker a child
  // that ignored the ladder is one the container teardown would kill anyway.
  killAllAgents("SIGKILL");

  return { signalled: live.length, closed: pending.length, recovered };
}

/**
 * The condition `restartClosedRuns` and `restartClosedCount` share, so the
 * notice's count and the list its press acts on cannot disagree.
 */
const RESTART_CLOSED_OUTSTANDING = `${restartClosedSql()} AND set_aside_at IS NULL`;

/**
 * Runs a restart closed out and nobody has picked up yet.
 *
 * Two endings produce them and the operator's question covers both: a run the
 * shutdown handler stopped cleanly, and a run `reconcileOnBoot` failed because
 * the process never got that far. Read off the column rather than the reason
 * text for `reported_done`'s reason — a stop reason is prose, written to be
 * read by a person, and parsing it is how it silently stops matching.
 *
 * A run set aside is not one of them. It answers both halves of what this
 * function is for at once: the notice counts what is still outstanding, and a
 * run somebody has decided against is not outstanding, so counting it would
 * leave a banner nobody could ever clear — and `reopenRestartClosed` reads this
 * very list, so the filter is also what keeps the press from starting it.
 * Filtered rather than cleared at the door, so putting the run back restores
 * both.
 *
 * Only `failed` and `stopped`, the two endings a restart writes, and not
 * because anything now flags another: until the loop took over setting the
 * flag, `shutdownRuns` set it on every row it interrupted, and a row whose loop
 * reached its own ending inside the grace kept it beside `completed`,
 * `needs-review`, `paused` or `blocked`. Those rows are still on every install
 * that ran it, and the press would re-queue a finished task.
 */
export function restartClosedRuns(): RunRow[] {
  return db()
    // Ties left to the plan: they reach the page only as the order of a
    // pick-up's refusals, and the runs it re-queues are ordered by `queueCompare`.
    .prepare(
      `SELECT * FROM runs WHERE ${RESTART_CLOSED_OUTSTANDING} ORDER BY created_at`,
    )
    .all() as RunRow[];
}


/**
 * How many of those are still waiting, without materialising any of them.
 *
 * `/api/status` needs the number and nothing else, and a monitor polls it every
 * minute: selecting whole run rows — prompt text included — to call `.length`
 * on them would put every live prompt through the query for a count. Kept
 * beside the list rather than in `status.ts` so the two conditions cannot
 * drift; a count that disagreed with the notice would be worse than no count.
 */
export function restartClosedCount(): number {
  return (
    db()
      .prepare(
        `SELECT COUNT(*) AS n FROM runs WHERE ${RESTART_CLOSED_OUTSTANDING}`,
      )
      .get() as { n: number }
  ).n;
}

export type SetAsideOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Hold one run back from the bulk pick-ups, or put it back among them.
 *
 * The two bulk controls act on a set — every `restart_closed` row, or every
 * terminal run the page is showing — so the only way to keep a run somebody had
 * deliberately stopped out of one was to not press the button. At twenty-five
 * runs that means a control the operator stops using, which is worse than the
 * one-page-at-a-time state it replaced. This is the per-run answer, and it is
 * deliberately the *only* thing it does: the run's status, its stop reason and
 * its `restart_closed` flag are untouched, so putting it back leaves the row
 * exactly as the ending wrote it.
 *
 * A live run is set aside *before* it is signalled, never after — `stopFleet`'s
 * ordering and its reason. Stopping first opens a window where the row is
 * terminal and unmarked, which is precisely the set a bulk pick-up sweeps, so
 * the press meant to hold a run back could hand it to one instead. Marking a
 * `running` row is safe in a way the reverse is not: nothing about it changes
 * the loop's behaviour, and the terminal `setStatus` the loop writes on its way
 * out patches named columns and leaves this one alone.
 *
 * Not a refusal on a running run, then, but the caller still has to do the
 * stopping: `stopRun` is a decision with its own confirmation and its own audit
 * line, and folding it in here would make one function that both marks and
 * kills depending on a status it read itself.
 */
/** The band a priority is clamped into, so one run cannot be unreachable. */
export const PRIORITY_MIN = -100;
export const PRIORITY_MAX = 100;

/**
 * Move a queued run up or down the queue without losing it.
 *
 * Clamped rather than free: an unbounded integer invites `Number.MAX_SAFE_INTEGER`
 * as a way of saying "definitely first", and the row after it is then
 * unreachable by any value a person would type. A hundred each way is more
 * ordering than an install with a concurrency cap of four can express.
 *
 * Only the ORDER changes. Nothing here starts, stops or skips a run, and a
 * priority on a run that is already running means nothing until it is queued
 * again — which is why this refuses nothing based on status: there is no state
 * in which recording an operator's preference is wrong, only states where it
 * has no effect yet.
 */
export function setRunPriority(
  id: string,
  priority: number,
): { ok: true; priority: number } | { ok: false; reason: string } {
  const run = getRun(id);
  if (!run) return { ok: false, reason: "No such run." };
  if (!Number.isFinite(priority)) {
    return { ok: false, reason: "A priority has to be a number." };
  }
  const clamped = Math.max(PRIORITY_MIN, Math.min(PRIORITY_MAX, Math.trunc(priority)));
  db().prepare("UPDATE runs SET priority = ? WHERE id = ?").run(clamped, id);
  log(
    id,
    `Priority set to ${clamped}. Higher runs are promoted first; runs of equal ` +
      `priority keep their arrival order.`,
  );
  return { ok: true, priority: clamped };
}

/**
 * What this run's own task has cost before.
 *
 * COMPLETED runs only, and never this run. A failed run's spend is real money
 * but it is not what the task costs to do - including them would drag the
 * median toward the price of giving up, and the guard would then admit the
 * expensive run it exists to catch.
 *
 * Keyed on `taskSignature`, which normalises whitespace and case, so an
 * operator who reflowed the prompt keeps their baseline. Bounded to the most
 * recent `BASELINE_WINDOW` because a task's cost moves as the repository does,
 * and a median over a year of history is a fact about last year.
 */
export const BASELINE_WINDOW = 20;

/**
 * Give every run written before the column a signature, once.
 *
 * Without this the relative guard is silent on an existing install until three
 * new runs of a task have completed - which is exactly the install that has
 * the history to speak from, and exactly the operator who would conclude the
 * feature does nothing. The hash is over columns the row already carries, so
 * this invents nothing; it only computes what would have been written had the
 * column existed.
 *
 * Bounded and idempotent: only rows where it is null, and a second boot finds
 * none. Runs at open rather than lazily so the cost is one startup rather than
 * a stall on whichever cycle happened to ask first.
 */
export function backfillTaskSignatures(limit = 5000): number {
  const rows = db()
    .prepare(
      "SELECT id, folder, prompt FROM runs WHERE task_signature IS NULL LIMIT ?",
    )
    .all(limit) as { id: string; folder: string; prompt: string }[];
  if (!rows.length) return 0;
  const write = db().prepare("UPDATE runs SET task_signature = ? WHERE id = ?");
  const all = db().transaction((batch: typeof rows) => {
    for (const r of batch) write.run(taskSignature(r.folder ?? "", r.prompt ?? ""), r.id);
  });
  all(rows);
  return rows.length;
}

export function costBaselineFor(run: RunRow): CostBaseline | null {
  const signature = taskSignature(run.folder, run.prompt);
  const rows = db()
    .prepare(
      // `completed` alone, and it is the whole of the success side of
      // `RunStatus`: a run that replied DONE and one that used up its cycle cap
      // are both written `completed`. `needs-review` is deliberately not here —
      // it is a run that reached a judgement about the *task*, and what it spent
      // getting there is not what doing the task costs.
      // No `rowid` tiebreak: which runs of a shared millisecond fill the last
      // places of the window moves a median by at most one sample.
      "SELECT spent_usd FROM runs WHERE task_signature = ? AND id != ? " +
        "AND status = 'completed' AND spent_usd > 0 " +
        "ORDER BY created_at DESC LIMIT ?",
    )
    .all(signature, run.id, BASELINE_WINDOW) as { spent_usd: number }[];
  return baselineFrom(rows.map((r) => r.spent_usd));
}

export function setRunAside(id: string, aside: boolean): SetAsideOutcome {
  const run = getRun(id);
  if (!run) return { ok: false, reason: "No such run." };

  db()
    .prepare("UPDATE runs SET set_aside_at = ? WHERE id = ?")
    .run(aside ? Date.now() : null, id);

  // On the run's own log rather than only the audit line, because what this
  // explains is a run that is sitting terminal while the fleet around it gets
  // picked up — and the page an operator asks that question on is this one.
  log(
    id,
    aside
      ? "Set aside. Picking up runs in bulk will skip this one until it is put back."
      : "Put back. Picking up runs in bulk includes this one again.",
  );

  return { ok: true };
}

/**
 * Pick every one of them up, under the guards each already carried.
 *
 * The budget is the run's own stored policy rather than something re-entered at
 * the door, which is the one place this departs from `reopenRun`'s usual
 * argument for taking one: that function asks for a budget because the usual
 * reason a run needs picking up is that its own limits ended it, and re-queuing
 * under those reproduces the stop. A run closed out by a restart was ended by
 * nothing of its own, so the limits it was started under are still the ones the
 * operator chose. `reopenRun` still checks the carried-forward guards at the
 * door, so one that really had used up its cycles is refused by name and
 * reported here rather than silently skipped.
 *
 * A run whose stored blob carries a fraction guard that has nothing to read is
 * refused by name the same way, which `reopenRun` does not do for it. The
 * readings come in as `snapshots` because asking needs a usage scan and this
 * loop awaits nothing (`createRun`'s no-`await` window): the route fetches the
 * ones `restartClosedGuardWindows` names first. A caller that passes none gets
 * every fraction-guarded run refused, which is the safe way to be wrong.
 */
export function reopenRestartClosed(snapshots: GuardSnapshots = {}): {
  reopened: number;
  refused: { id: string; reason: string }[];
} {
  const refused: { id: string; reason: string }[] = [];
  let reopened = 0;

  for (const run of restartClosedRuns()) {
    const budget = JSON.parse(run.budget) as Record<string, unknown>;
    // The stored blob is the only way a fraction reaches this door, and
    // `reopenRun` carries it forward without asking whether its window can be
    // read: the run would spawn with the guard recorded and never evaluated.
    // Refused here, per run, so the row stays `restart_closed` and counted on
    // the notice; its own page's reopen asks the same question of a budget a
    // person can edit.
    const unreadable = fractionGuardRefusal(run, budget, snapshots);
    if (unreadable) {
      refused.push({ id: run.id, reason: unreadable });
      continue;
    }
    const outcome = reopenRun(run.id, budget);
    if (outcome.ok) reopened += 1;
    else refused.push({ id: run.id, reason: outcome.reason });
  }

  return { reopened, refused };
}

/**
 * Which readings the restart notice's press has to have in hand before
 * `reopenRestartClosed`'s synchronous loop starts, so the route can fetch them
 * and the loop need not await — `fleetGuardWindows`' job for the other bulk
 * door, and for nearly every press it answers nothing, so no transcript scan is
 * paid for.
 */
export function restartClosedGuardWindows(): GuardWindows[] {
  const needed = new Set<GuardWindows>();
  for (const run of restartClosedRuns()) {
    if (carriesFractionGuard(JSON.parse(run.budget) as Record<string, unknown>)) {
      needed.add(guardWindowsOf(run));
    }
  }
  return [...needed];
}

/**
 * Whether a child process is alive for this run *right now*.
 *
 * Not the same as "this run is active": `procs` is emptied at the end of every
 * work cycle and refilled when the next one spawns, so this reads false while a
 * running run sits in its pre-cycle budget scan. Never use it to decide whether
 * a folder is occupied — `occupantOf` reads the row status for that reason.
 */
export function isRunning(id: string): boolean {
  return procs.has(id);
}

/* ------------------------------------------------------------------ */
/* Restart recovery                                                    */
/* ------------------------------------------------------------------ */

/**
 * Close out rows left mid-flight by a restart.
 *
 * Mandatory rather than tidy-up: a live row holds its folder, so without this
 * a single crash blocks that folder for good.
 *
 * It never signals a process. The database lives on a volume that outlives the
 * container, so a pid recorded before a restart names something else entirely
 * afterwards — plausibly this server. tini as the entrypoint already means the
 * agents died with the container; the only case that leaves a real orphan is a
 * host `npm run dev`, where pid reuse makes killing just as unsound. Naming the
 * resume command is the honest amount of help.
 *
 * Queued rows are stopped, not restarted. Promoting a prompt written days ago
 * into an unattended agent that accepts edits is the one thing a queue must
 * never do on its own.
 *
 * A recently *paused* row is the one exception, and a deliberate one. It is not
 * an unreviewed prompt: it is a run the operator started, in a mode they chose
 * precisely so that it would carry on across 5-hour windows, and the sweeper
 * re-evaluates its budget from scratch before anything spawns. The grace period
 * (`settings.resumeGraceHours`) is what keeps it from becoming the very thing
 * the rule above forbids — past it, a stale pause is closed out like any other
 * stale row.
 *
 * Runs waiting on other runs are decided *after* that, and on what the boot did
 * to the run each one waits for rather than all alike. They used to be written
 * `stopped` first, every one of them, under a sentence saying their dependency
 * had been closed out by the same restart; that was false whenever the
 * dependency was a pause this boot kept, or had already completed with the hold
 * keeping the dependent back. So a waiting row behind a run this boot closed
 * out is `blocked` with a sentence naming that run, on either edge, since
 * releasing it would promote a days-old prompt into an unattended agent that
 * accepts edits, which is the queued rule above arrived at from the other side.
 * Every other waiting row goes through the ordinary release pass with its
 * release half held: what can never start ends with a reason naming the run in
 * front of it, and what is still pending, or ready but held, stays `waiting` for
 * the pass that decides it later. This is still the one terminal path that does
 * not call `releaseDependents`, because nothing a boot does may put work in the
 * queue.
 */
export async function reconcileOnBoot(): Promise<void> {
  // What those cycles spent, while the columns that bound the transcript read
  // still say where each began. The shutdown handler's mop-up does this for
  // the runs it reached; these are the rest, and nulling the pair first made
  // their spend unrecoverable for good. The one `await` in this function, and
  // ahead of everything it decides: the transcripts are still on disk, and
  // nothing else runs at a boot to need the rows in the meantime.
  const recovered = await reconcileInterruptedCycles("crash");
  if (recovered > 0) {
    console.warn(
      `[usagefoundry] Reconciled the spend of ${recovered} work cycle(s) the last ` +
        "server stopped in without shutting down.",
    );
  }

  // No cycle is in flight at a boot, on any path: this process has just
  // started, and a non-null pair here names a cycle that died with the previous
  // one. The pass above clears it for every `running` row; this covers the
  // rest. Before the early return below, because a row can be left claiming
  // an open cycle without being one this pass would otherwise touch.
  db()
    .prepare(
      "UPDATE runs SET active_iteration = NULL, active_started_at = NULL," +
        " active_budget_usd = NULL" +
        " WHERE active_iteration IS NOT NULL OR active_started_at IS NOT NULL",
    )
    .run();

  const waitingIds = () =>
    new Set(
      (
        db().prepare("SELECT id FROM runs WHERE status = 'waiting'").all() as Array<{
          id: string;
        }>
      ).map((r) => r.id),
    );
  const waiting = waitingIds();

  const stale = activeRuns();
  if (stale.length === 0 && waiting.size === 0) return;

  let closed = 0;
  let kept = 0;
  let keptForStack = 0;
  const graceMs = getSettings().resumeGraceHours * 3_600_000;
  // What this pass closes out, which is what the waiting rows below are decided
  // against. A row it keeps is not in it.
  const closedHere = new Set<string>();

  for (const run of stale) {
    // Kept whatever its age, which is the one way it differs from `paused`
    // below: the grace exists because a run waiting on a window that cleared
    // hours ago is waiting on nothing, and this run is waiting on exactly the
    // restart that has just happened. Closing it out here would end every run
    // whose stack the operator installed in the act of installing it.
    if (run.status === "waiting-for-stack") {
      keptForStack += 1;
      continue;
    }
    if (run.status === "paused") {
      const fresh = run.paused_at !== null && Date.now() - run.paused_at < graceMs;
      if (fresh) {
        kept += 1;
        continue;
      }
      const closedAt = Date.now();
      setStatus(run.id, "stopped", {
        finished_at: closedAt,
        stop_reason:
          "This run was waiting for the next 5-hour window when the server " +
          "restarted, and has been waiting too long to pick up on its own. " +
          "Start it again if it is still wanted.",
        resume_at: null,
        restart_closed: 1,
        ending_code: "restart",
        ...pauseClosedAt(run, closedAt),
      });
      closedHere.add(run.id);
      closed += 1;
      continue;
    }

    if (run.status === "queued") {
      setStatus(run.id, "stopped", {
        finished_at: Date.now(),
        stop_reason: "The server restarted before this run started. Start it again.",
        restart_closed: 1,
        ending_code: "restart",
      });
      closedHere.add(run.id);
      closed += 1;
      continue;
    }

    // Deliberately `failed` even for a run that was set to resume: the child is
    // gone with unknown state, and mapping that to `paused` would be guessing.
    const resume = run.session_id
      ? ` To pick up where it left off: ${handResumeCommand(run.provider, run.session_id)}`
      : "";
    setStatus(run.id, "failed", {
      finished_at: Date.now(),
      stop_reason: `The server restarted while this run was in progress.${resume}`,
      restart_closed: 1,
      ending_code: "restart",
    });
    closedHere.add(run.id);
    closed += 1;
  }

  if (waiting.size > 0) {
    // Every edge, not only the edge that would refuse, and unflagged:
    // `blockBehindRestartClosed` says why.
    blockBehindRestartClosed(closedHere);
    // The ordinary pass for everything else, with its release half held: what
    // it ends is ended with a sentence naming the run in front, including every
    // run behind one blocked just above, and what it would release stays
    // `waiting`, because a boot never puts work in the queue. That is the rule
    // the queued branch keeps, and it is only ever reached by a dependency that
    // settled in the dependent's favour while new work was held, or in the one
    // synchronous stretch between a run's ending and the pass `startRun`'s
    // `finally` makes on it. The next pass releases it: clearing the hold, or
    // any run ending. Not `releaseDependents`, which also starts a workflow
    // advance that `reconcileBlocksOnBoot` has to run ahead of.
    releasePass(true);
    closed += waiting.size - waitingIds().size;
  }

  if (closed > 0) {
    console.warn(
      `[usagefoundry] Closed out ${closed} run(s) interrupted by a restart.`,
    );
  }
  if (kept > 0) {
    console.warn(
      `[usagefoundry] Kept ${kept} paused run(s); they resume when their 5-hour window clears.`,
    );
    startSweeper();
  }
  // Not in the ops row below, whose `kept` the runs page words as paused runs
  // and whose point is a restart that cost something. A run waiting for a stack
  // surviving the restart it asked for is the ordinary case. The release itself
  // is `src/instrumentation.ts`'s, after the workflow reconcilers have run.
  if (keptForStack > 0) {
    console.log(`[usagefoundry] Kept ${keptForStack} run(s) waiting for a stack.`);
    startSweeper();
  }
  if (closed > 0 || kept > 0) {
    // Kept as a row as well as said out loud. Twenty-five runs terminated, each
    // needing an operator to pick it up by hand, was one `console.warn` into a
    // stream nobody is tailing — after which nothing in this app could answer
    // "why is everything failed" at all. `RunsPage` reads the newest of these.
    recordOpsEvent("warn", "boot.reconciled", { closed, kept });
  }
}
