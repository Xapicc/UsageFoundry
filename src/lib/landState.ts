/**
 * The state of a branch's landing, read for every exit that asks about it.
 *
 * Split from `land.ts` on 2026-11-29. This is the half every other half of that
 * file shares: `landState` and what it reads — the checkout and the slot, the
 * preview, the seeded file, the chain and its squashes, the verify gate — plus
 * the refusals and the moved-checks the exits share with one another.
 * `land.ts` re-exports this whole surface, and `landResolve.ts`,
 * `landDelivery.ts` and `landBranches.ts` import this rather than `land.ts`,
 * which they would cycle with: a half of the file must not import the file it
 * was cut out of.
 */

import fs from "node:fs";
import { verifyCommandFor } from "./landGate";
import path from "node:path";
import { BLANKED_MERGE_DRIVER_NOTE, git, headBranchOf, isSlotDirectory } from "./git";
import { checkoutWriter } from "./checkoutClaim";
import { db } from "./db";
import { passMemberOf, passNumberOf } from "./passIds";
import { WORKSPACE_MOUNTS } from "./config";
import { getSettings } from "./settings";
import {
  certificationRefusal,
  NOT_REQUIRED,
  type CertificationState,
  type CertifyingReview,
} from "./localCertification";
import { localRunsOnBranch } from "./localProvider";
import { OPERATION_ENDED_BY } from "./landView";
import { assistRunning, latestAssist, type ReviewRow } from "./review";
import { parseUnreadPaths } from "./reviewCoverage";
import { TERMINAL_STATUSES, copyGlobsFor, describeFolder, getRun, isSlotBorrowed, matchesCopyGlobs, ranWorkCycle, refundedCyclesOf, refundedCyclesSql, resolveWorkspaceFolder, runsOnBranch, slotHolder, type RunRow } from "./orchestrator";

/**
 * Every git call on the landing path runs with no clock on it.
 *
 * There is no length of time after which merging somebody's work becomes the
 * wrong thing to do, so nothing here is allowed to give up on one. A timeout in
 * `git()` is a `SIGKILL`, and a killed git is `ok: false` — which this file
 * cannot tell apart from git having refused, so a merge that was simply large
 * came back as "git refused the merge and it was rolled back", and a `status`
 * or a `merge-tree` that ran long came back as a checkout that could not be
 * read or a conflict state that could not be determined, both of which refuse
 * the land outright. Every one of those is a clock deciding what a repository
 * should have decided.
 *
 * It is spelled at each call rather than changed in `git()` because the default
 * is right everywhere else: a 20-second bound on the *page* reads that annotate
 * a folder list is what keeps a request answering. This is the path where the
 * answer is worth waiting for however long it takes.
 */
export const NO_CLOCK = { timeoutMs: 0 } as const;

/** One `<<<<<<< … >>>>>>>` block, exactly as the merge would leave it. */
export interface ConflictRegion {
  /** The block, markers included. */
  text: string;
  /** True when the block was cut for length, or its closing marker is missing. */
  truncated: boolean;
}

/**
 * A path git could not merge, with git's own account of why.
 *
 * The list of paths comes from `merge-tree`'s stage records, which is the
 * authoritative statement of what conflicts. `type` and `message` come from its
 * informational section and are decoration: a record naming a path the stage
 * records did not is ignored rather than added, so what counts as conflicting
 * never depends on parsing prose.
 */
export interface ConflictFile {
  path: string;
  /** git's own name for the conflict — `content`, `modify/delete`, … */
  type: string | null;
  /** git's one-line explanation. The whole story for a conflict with no markers. */
  message: string | null;
  regions: ConflictRegion[];
  /** Regions this file has beyond the ones in `regions`. */
  regionsOmitted: number;
  /**
   * False when the merged content was never read, so an empty `regions` says
   * nothing about this file. A modify/delete leaves no markers at all and a
   * content conflict always leaves some, and the two must not read alike.
   */
  regionsRead: boolean;
}

export type MergePreview =
  | { outcome: "already-merged" }
  | { outcome: "fast-forward" }
  | { outcome: "clean" }
  | { outcome: "conflict"; files: ConflictFile[] }
  /** Could not be determined — git too old, or the command failed. */
  | { outcome: "unknown"; reason: string };

export interface CheckoutState {
  path: string;
  /** Branch the operator has checked out, or null when detached/unreadable. */
  headBranch: string | null;
  dirty: boolean;
  /** False when `git status` itself failed — which counts as dirty. */
  readable: boolean;
  /**
   * A merge is open in it. Not implied by `dirty`: `status --porcelain` lists
   * nothing for a MERGE_HEAD over a tree that matches HEAD, which is what a
   * land git refused at the index lock leaves when its abort meets the same
   * lock. The next land in the queue then met git's "You have not concluded
   * your merge", and its own abort took the leftover back out under a card
   * saying the checkout was as it was.
   */
  merging: boolean;
}

/** One path in a checkout that is changed and no commit holds. */
export interface PendingChange {
  /** The path as it stands now. */
  path: string;
  /** Where a rename or copy came from, else null. */
  origPath: string | null;
  /** git's two status letters — `??` untracked, `" M"` edited, `"A "` staged. */
  code: string;
}

/**
 * Work sitting in a run's own checkout that no commit holds.
 *
 * Never the operator's tree: this is read from the run's worktree slot, and
 * only while that slot still has the run's own branch checked out.
 */
export interface PendingWork {
  path: string;
  /** Every changed path, including the ones `files` leaves out. */
  count: number;
  files: PendingChange[];
  /** False when `git status` failed, so `files` says nothing about this checkout. */
  readable: boolean;
  /**
   * The checkout is in the middle of a merge (`MERGE_HEAD`, or a path git left
   * unmerged), so what is listed is a conflict resolution's half-done work,
   * markers and all, and `commitRefusal` will not commit it.
   */
  merging: boolean;
  /**
   * The checkout is part-way through a rebase or bisect of the run's branch.
   * Either detaches HEAD, so this is what keeps the card from drawing nothing
   * for a slot that is still the run's own; `commitRefusal` refuses it, so the
   * card offers no Commit. Set even with nothing uncommitted, and never with
   * `merging` — the unmerged paths of a stopped rebase are the rebase's.
   */
  operation: BranchInOperation["operation"] | null;
  /** The run's task as a commit subject, offered as the default. */
  suggestedMessage: string;
}

/**
 * One run that holds, or is declared to hold, a branch several runs share.
 *
 * `iterations` and `refundedCycles` are here for the reason `edgeSatisfied`
 * reads them: a run that finished without a work cycle put nothing on the
 * branch and never will, so it is not a link in the chain however it is
 * recorded. Without that, one blocked dependent would make its predecessor's
 * branch unlandable for ever.
 */
export interface ChainMember {
  runId: string;
  status: RunRow["status"];
  iterations: number;
  /**
   * `refundedCyclesOf` the row. Required for `DependencyState.refundedCycles`'
   * reason: a member built without it reads a link that committed and had its
   * cycle refunded as empty, and hands the branch to the link before it.
   */
  refundedCycles: number;
}

export interface LandState {
  runId: string;
  runStatus: RunRow["status"];
  branch: string;
  /**
   * Every run on this branch, oldest first — one entry for the ordinary run
   * whose branch is its own, several when runs continue one another's work.
   */
  chain: ChainMember[];
  /** Branch this work lands into. */
  target: string | null;
  /**
   * True when the target was not recorded at creation and has been worked out
   * from the base commit instead. Surfaced, never hidden: it is a deduction.
   */
  targetInferred: boolean;
  branchExists: boolean;
  /**
   * Commits on the branch that are not in the target — or, with no target to
   * count against, not in the commit the run started from. Null when git could
   * not count them, which is never the same as none: Purge reads this out as
   * what it is about to destroy.
   */
  ahead: number | null;
  behind: number;
  merged: boolean;
  /**
   * Landed by this tool, and unchanged since. The only way to know a squash
   * landed: git sees no ancestry, so without this the branch reads as unmerged
   * for ever and would be offered for landing a second time.
   */
  landedUnchanged: boolean;
  preview: MergePreview;
  checkout: CheckoutState | null;
  /**
   * Uncommitted work in the run's own checkout, or null when there is none to
   * see — no slot, a slot another run has taken over, or a clean one.
   */
  pending: PendingWork | null;
  /** Why landing is refused right now, or null when it is offered. */
  blocked: string | null;
  /**
   * The checkout a later run reused, which Land's and Deliver's verify command
   * will switch to this branch and back (`verifyOnSwitchedSlot`) — set only
   * when nothing else refuses the land and the switch is possible now. Advice
   * for the card and nothing a door reads: the press asks again.
   */
  verifySwitch: VerifySwitch | null;
  /**
   * Whether a frontier model has to approve this branch before it leaves, and
   * how far it has got. Read by Deliver as well as Land, and set on every state
   * past the branch-exists check — Deliver does not read `blocked`.
   */
  certification: CertificationState;
  /**
   * Files seeding copied in from the operator's checkout that the branch's
   * history carries (`seededOnBranch`), measured for the Land exit. Null where
   * no target was found to measure from, which both exits refuse for that
   * already. Deliver measures from elsewhere and asks its own
   * (`seededForDeliver`).
   */
  seeded: SeededRead | null;
  /**
   * Why a resolution of this branch's conflict is refused before it is bought,
   * or null. Set only beside a conflict, so `blocked` is that conflict or a
   * refusal ahead of it: a branch carrying a seeded file, which `landRun`
   * refuses whatever a resolution does. `startResolution` refuses on it and the
   * card withholds Resolve on it, so the two give one sentence.
   */
  resolveBlocked: string | null;
  /**
   * The verify gate's refusal that needs no command run, beside a conflict —
   * `blocked` is the conflict and cannot also carry it — or null. Apart from
   * `resolveBlocked` because a person may still resolve such a branch and then
   * commit what the gate names, while a merge-queue batch's authorisation to
   * spend does not cover buying a resolution of a land that is refused whatever
   * it does. `planItem` and `startResolution` (for a batch) refuse on it; the
   * card does not, so it is not on `LandStateDTO` — and it is read only for an
   * asker that is a batch, so the card's poll never pays for it.
   */
  resolveGateRefusal: string | null;
  landedAt: number | null;
  landedInto: string | null;
  landedStrategy: string | null;
}

/* ------------------------------------------------------------------ */
/* Reading the state                                                   */
/* ------------------------------------------------------------------ */

/** Re-prove a stored path inside its mount, exactly as the run loop does. */
export function repoPathFor(dir: string): string | null {
  try {
    const resolved = resolveWorkspaceFolder(dir, describeFolder(dir).mountId);
    return resolved === dir ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Why Land or Deliver may not write in the operator's checkout `landState`
 * proved, asked again where nothing awaits before the write, or null when it
 * may.
 *
 * `landState` proves `run.folder` once, and the operator's verify command and a
 * run of git reads come after it. Whatever can write the mount root — a run on
 * it with isolation off, a chat turn — can put a link at the folder in that
 * time, and `landRecheck` reads through one: a clone with the target out and a
 * clean tree passed it, and the merge, its commit and the push with the GitHub
 * credential went to the clone. Synchronous, so it shares a turn with the spawn.
 *
 * `merged` is the ask before a write that follows the merge — its commit or its
 * undo — whose refusal leaves whatever the merge made where it made it, since
 * `reset --merge` and `merge --abort` through a link discard the target's own
 * staged or merged state.
 */
export function checkoutMovedRefusal(
  run: RunRow,
  folder: string,
  exit: "land" | "merged" | "deliver",
): string | null {
  return checkoutMoved(run, folder) ? checkoutMovedSentence(folder, exit) : null;
}

/** The question `checkoutMovedRefusal` asks, for a write that answers with something else. */
export function checkoutMoved(run: RunRow, folder: string): boolean {
  return repoPathFor(run.folder) !== folder;
}

/**
 * A synchronous ask as `git()`'s `stands`, remembering the sentence it last
 * refused with.
 *
 * For a caller that reads a failed result and has to tell a call the ask
 * refused, which ran nothing, from one git ran and failed: both are `ok:
 * false`, and an ask made afterwards answers the same for either, though what
 * the first leaves behind is not what the second does.
 */
export function askingBeforeEachChild(ask: () => string | null): {
  stands: () => boolean;
  /** What the ask refused with, or null when it never did, which is when the call ran. */
  refusal: () => string | null;
} {
  let refusal: string | null = null;
  return {
    stands: () => {
      refusal = ask();
      return refusal === null;
    },
    refusal: () => refusal,
  };
}

export function checkoutMovedSentence(folder: string, exit: "land" | "merged" | "deliver"): string {
  const outcome =
    exit === "land"
      ? "nothing was merged."
      : exit === "deliver"
        ? "nothing was pushed and no pull request was opened."
        : "the merge was neither committed nor rolled back, and no git was run through it. " +
          `${folder} may hold the half-made merge: look at git status there before anything else.`;
  return (
    `Your checkout at ${folder} is no longer the folder this run recorded inside its ` +
    `workspace mount — something moved or replaced it while the ${exit === "deliver" ? "delivery" : "land"} ` +
    `was under way — so ${outcome}`
  );
}

/** Conflicted files whose merged content is read. Each costs a `git show`. */
const MAX_CONTENT_FILES = 10;
/** Regions rendered per file. */
const MAX_REGIONS_PER_FILE = 5;
/** Lines kept per region. */
const MAX_REGION_LINES = 80;
/** Hard stop on how much of one conflicted file is read. */
const MAX_CONTENT_BYTES = 1_000_000;

/**
 * The line of a failed merge's stderr saying this app blanked a merge driver
 * (`explainBlankedMergeDrivers` in `git.ts`), or null. Every reader of a failed
 * merge asks this before it reads the exit status or the files git left
 * unmerged, which on git 2.54 and later include the file the blank failed.
 */
export function blankedDriverLine(stderr: string): string | null {
  return stderr.split("\n").find((line) => line.includes(BLANKED_MERGE_DRIVER_NOTE))?.trim() ?? null;
}

/**
 * Parse `git merge-tree --write-tree -z`.
 *
 * Exit 0 is a clean merge, exit 1 means conflicts, anything else is an error —
 * including "unknown option" from a git older than 2.38, which is a real
 * possibility on a host-mounted toolchain and must not read as "no conflicts".
 * The exception is a `stderr` carrying `git()`'s note that it blanked a merge
 * driver: that is unknown whatever the status says.
 *
 * `-z` is what makes the conflict *types* readable. The plain output states them
 * only in prose — "CONFLICT (content): Merge conflict in f.txt" — and finding
 * the path in that sentence means parsing a filename out of a human message,
 * which is the mistake `splitPatches` exists to avoid. With `-z` the record is
 * `<path-count> NUL <path>… NUL <type> NUL <message> NUL`, so the paths arrive
 * as fields.
 *
 * The whole output is one NUL-separated stream: the merged tree's oid, then one
 * `<mode> <oid> <stage>\t<path>` record per conflicted path per stage, then an
 * empty record, then the informational records. The same path appears once per
 * stage, so the list is de-duplicated.
 *
 * Everything after the stage records is parsed defensively and contributes
 * nothing but annotation: a git whose informational format differs loses the
 * type and the message, and still reports exactly which files conflict.
 */
export function parseMergeTree(
  stdout: string,
  stderr: string,
  code: number | null,
): MergePreview {
  if (code === 0) return { outcome: "clean" };
  // Before the exit status is read: a driver this app blanked fails the merge
  // with exit 128 on git 2.39.5 and with exit 1 and a conflict listing for the
  // file on 2.56.0, so on the newer git the status alone reads this app's own
  // refusal as a conflict the operator could resolve.
  const blanked = blankedDriverLine(stderr);
  if (blanked) return { outcome: "unknown", reason: `git could not preview the merge: ${blanked}` };
  if (code !== 1) {
    const detail = stderr.split("\n")[0] ?? "";
    return {
      outcome: "unknown",
      reason: /unknown option|usage: git merge-tree/i.test(stderr)
        ? "This git is too old to preview a merge — 2.38 or newer is needed."
        : `git could not preview the merge${detail ? `: ${detail}` : "."}`,
    };
  }

  const fields = stdout.split("\0");
  const byPath = new Map<string, ConflictFile>();

  let i = 1; // field 0 is the merged tree's oid
  for (; i < fields.length && fields[i] !== ""; i++) {
    const tab = fields[i].indexOf("\t");
    if (tab === -1) continue;
    const path = fields[i].slice(tab + 1);
    if (!byPath.has(path)) {
      byPath.set(path, {
        path,
        type: null,
        message: null,
        regions: [],
        regionsOmitted: 0,
        regionsRead: false,
      });
    }
  }

  // Informational records. `Auto-merging f.txt` is one of these too and is not
  // a conflict, so only `CONFLICT (…)` records annotate anything.
  for (i += 1; i < fields.length; ) {
    const count = Number(fields[i]);
    if (!Number.isInteger(count) || count < 1 || i + count + 2 >= fields.length) break;
    const paths = fields.slice(i + 1, i + 1 + count);
    const type = fields[i + count + 1];
    const message = fields[i + count + 2];
    i += count + 3;

    const kind = /^CONFLICT \((.+)\)$/.exec(type)?.[1];
    if (!kind) continue;
    for (const p of paths) {
      const file = byPath.get(p);
      if (file) {
        file.type = kind;
        file.message = explanation(message, p);
      }
    }
  }

  return { outcome: "conflict", files: [...byPath.values()] };
}

/**
 * What git's sentence says that the type and the path do not.
 *
 * Its messages open by restating the type — "CONFLICT (modify/delete): d.txt
 * deleted in …" — and for the ordinary case the whole sentence is "Merge
 * conflict in f.txt", which is the file's own name under its own heading. Both
 * are dropped: what survives is the part that carries something, like which
 * version git kept, or which paths a rename collided with.
 */
function explanation(message: string, path: string): string | null {
  const rest = message.trim().replace(/^CONFLICT \([^)]*\):\s*/, "");
  return rest === "" || rest === `Merge conflict in ${path}` ? null : rest;
}

/**
 * The `<<<<<<<`/`>>>>>>>` blocks in a file the merge could not reconcile.
 *
 * Anchored on the two labelled markers only, for the reason
 * `hasConflictMarkers` documents: a bare `=======` is a markdown heading
 * underline, and a region parser that started on one would render half a
 * document as a conflict. A block with no closing marker — a file cut by the
 * read budget — is kept and flagged rather than dropped.
 */
export function conflictRegions(
  text: string,
  limits = { maxRegions: MAX_REGIONS_PER_FILE, maxLines: MAX_REGION_LINES },
): { regions: ConflictRegion[]; omitted: number } {
  const lines = text.split("\n");
  const regions: ConflictRegion[] = [];
  let found = 0;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<<<<<<< ")) continue;
    found++;

    let end = i;
    while (end < lines.length && !lines[end].startsWith(">>>>>>> ")) end++;
    const closed = end < lines.length;
    const block = lines.slice(i, closed ? end + 1 : lines.length);
    i = closed ? end : lines.length;

    if (regions.length >= limits.maxRegions) continue;
    const cut = block.length > limits.maxLines;
    regions.push({
      text: (cut ? block.slice(0, limits.maxLines) : block).join("\n"),
      truncated: cut || !closed,
    });
  }

  return { regions, omitted: found - regions.length };
}

/**
 * Which branch this run's work belongs to.
 *
 * `worktree_base_branch` is recorded at creation and is the answer whenever it
 * is there. Rows written before that column existed have only a commit, so the
 * branch currently checked out is offered instead — but only after proving the
 * run's base commit is an ancestor of it, which is what makes it a deduction
 * rather than an assumption. A run that branched from somewhere else entirely
 * gets no target and cannot be landed by this tool at all.
 */
async function targetOf(
  run: RunRow,
  repoRoot: string,
  checkout: CheckoutState | null,
): Promise<{ branch: string; inferred: boolean } | null> {
  if (run.worktree_base_branch) {
    return { branch: run.worktree_base_branch, inferred: false };
  }
  const head = checkout?.headBranch;
  if (!head || !run.worktree_base) return null;

  const descends = await git(
    repoRoot,
    ["merge-base", "--is-ancestor", run.worktree_base, head],
    NO_CLOCK,
  );
  return descends.ok ? { branch: head, inferred: true } : null;
}

/**
 * The range a branch's own commits are counted over, or null when there is
 * nothing to count them against.
 *
 * The target when there is one, because that is what "ahead" means everywhere
 * a branch is offered for landing. Without one, the commit the run started
 * from: `worktree_base` is recorded for every isolated run, so a run isolated
 * from a detached HEAD — which records no target by design — still has a count,
 * where it used to get a placeholder 0 that the Purge confirmation then read
 * out as "nothing to lose".
 */
export function aheadRangeFor(s: {
  target: string | null;
  base: string | null;
  branch: string;
}): string | null {
  const from = s.target ?? s.base;
  return from ? `${from}..${s.branch}` : null;
}

/**
 * One number out of `rev-list --count`, or null when git did not give one.
 *
 * The old reading was `Number(stdout) || 0`, and a call git refused has an
 * empty stdout — so a range naming a target that had since been renamed away
 * read as a branch with no commits on it.
 */
export function parseCount(text: string | null): number | null {
  if (text === null) return null;
  const trimmed = text.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

export async function countAhead(
  repoRoot: string,
  range: string | null,
  opts: { timeoutMs?: number } = {},
): Promise<number | null> {
  if (!range) return null;
  const res = await git(repoRoot, ["rev-list", "--count", range], opts);
  return parseCount(res.ok ? res.stdout : null);
}

export async function checkoutStateOf(folder: string): Promise<CheckoutState> {
  const head = await git(folder, ["rev-parse", "--abbrev-ref", "HEAD"], NO_CLOCK);
  const status = await git(folder, ["status", "--porcelain"], NO_CLOCK);
  const merge = await git(folder, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], NO_CLOCK);
  return {
    path: folder,
    headBranch: head.ok && head.stdout !== "HEAD" ? head.stdout : null,
    // Unreadable counts as dirty. A status that failed on a stray index.lock
    // returns an empty stdout, which would otherwise read as "clean" and permit
    // a merge at exactly the moment it is least safe.
    dirty: !status.ok || status.stdout !== "",
    readable: status.ok,
    // Anything but git's "no such ref" counts as a merge in progress, for the
    // reason an unreadable status counts as dirty.
    merging: merge.code !== 1,
  };
}

/**
 * Everything the run page and the branches page need to decide about a branch.
 *
 * Returns null when the run never had a branch — a non-isolated run, or one
 * that died before its checkout existed. That is an empty state, not an error.
 */
export async function landState(
  runId: string,
  /**
   * Who is asking. See `LandAsker` — it changes exactly one answer, whether a
   * live pass's hold on this branch applies to the caller, and the default is
   * the strict one.
   */
  asker: LandAsker | null = null,
): Promise<LandState | null> {
  const run = getRun(runId);
  if (!run || run.isolation !== "worktree" || !run.worktree_branch || !run.repo_root) {
    return null;
  }

  const branch = run.worktree_branch;
  const repoRoot = repoPathFor(run.repo_root);
  const links = chainRuns(run);
  const chain = links.map(chainMember);
  const base: LandState = {
    runId,
    runStatus: run.status,
    branch,
    chain,
    target: null,
    targetInferred: false,
    branchExists: false,
    ahead: null,
    behind: 0,
    merged: false,
    landedUnchanged: false,
    preview: { outcome: "unknown", reason: "Not checked." },
    checkout: null,
    pending: null,
    blocked: null,
    verifySwitch: null,
    certification: NOT_REQUIRED,
    seeded: null,
    resolveBlocked: null,
    resolveGateRefusal: null,
    landedAt: run.landed_at,
    landedInto: run.landed_into,
    landedStrategy: run.landed_strategy,
  };

  if (!repoRoot) {
    return {
      ...base,
      blocked: "This run's repository is no longer inside a workspace mount.",
    };
  }

  const exists = await git(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${branch}`],
    NO_CLOCK,
  );
  if (!exists.ok) {
    return { ...base, blocked: `Branch ${branch} no longer exists.` };
  }

  const tip = (await git(repoRoot, ["rev-parse", branch], NO_CLOCK)).stdout;
  // On `base` so every return below carries it, because the refusals below
  // are Land's and Deliver asks this regardless of them.
  base.certification = certificationOf(run, tip);

  const folder = repoPathFor(run.folder);
  const checkout = folder ? await checkoutStateOf(folder) : null;
  // Read alongside the checkout rather than behind a landable branch: a run
  // that could not commit has *nothing* on its branch, which is exactly the
  // state this answers, and the card has to be able to say so.
  const slot = await slotState(run);
  const pending = pendingWork(run, slot);
  const target = await targetOf(run, repoRoot, checkout);
  // Both refusals below still leave the branch purgeable, and the Purge sheet
  // states this figure as what goes — so it is counted from where the run
  // started rather than left at the placeholder.
  const aheadOfBase = () =>
    countAhead(
      repoRoot,
      aheadRangeFor({ target: null, base: run.worktree_base, branch }),
      NO_CLOCK,
    );

  if (!target) {
    return {
      ...base,
      branchExists: true,
      ahead: await aheadOfBase(),
      checkout,
      pending,
      blocked:
        "This run predates target-branch recording and its base commit is not " +
        `on the branch you have checked out, so there is no way to tell where ${branch} belongs. ` +
        "Merge it by hand.",
    };
  }

  const targetExists = await git(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${target.branch}`],
    NO_CLOCK,
  );
  if (!targetExists.ok) {
    return {
      ...base,
      branchExists: true,
      ahead: await aheadOfBase(),
      checkout,
      pending,
      target: target.branch,
      targetInferred: target.inferred,
      blocked: `The branch this run started from (${target.branch}) no longer exists.`,
    };
  }

  // The one proof above, asked again by the seeded-file read and the preview:
  // everything from here awaits the git before it, and the poll runs without
  // anybody pressing anything.
  const rootStands = () => repoPathFor(repoRoot) === repoRoot;
  const seeded = await seededOnBranch(
    repoRoot,
    tip || `refs/heads/${branch}`,
    target.branch,
    run.worktree_base,
    seedGlobsOf(run),
    "land",
    rootStands,
  );

  const counts = await git(
    repoRoot,
    ["rev-list", "--left-right", "--count", `${target.branch}...${branch}`],
    NO_CLOCK,
  );
  const [behind = "0", ahead = null] = counts.ok ? counts.stdout.split(/\s+/) : [];

  const merged = (
    await git(repoRoot, ["merge-base", "--is-ancestor", branch, target.branch], NO_CLOCK)
  ).ok;

  const landedUnchanged = await isLandedTip(repoRoot, target.branch, links, tip);
  const squashedAt = await squashBase(repoRoot, target.branch, links, tip);

  // Not previewed while the run can still commit: the answer would be stale
  // before it rendered, and `merge-tree` writes objects to work it out.
  // `landRefusal` tests the run's status ahead of the preview, so this never
  // becomes the reason shown.
  const active = ["running", "queued", "paused", "waiting-for-stack"].includes(run.status);

  // A squash still in the target with nothing after it has nothing left to
  // merge, which is the answer: a three-way merge from the chain's base would
  // report the target's later edits to the squashed lines as conflicts, and
  // the card offered a billed resolution of a branch that had nothing to land.
  const preview = merged || landedUnchanged
    ? ({ outcome: "already-merged" } as const)
    : active
      ? ({ outcome: "unknown", reason: "This run can still commit to it." } as const)
      : (
            await git(
              repoRoot,
              ["merge-base", "--is-ancestor", target.branch, branch],
              NO_CLOCK,
            )
          ).ok
        ? ({ outcome: "fast-forward" } as const)
        : squashedAt
          ? await previewPastSquash(repoRoot, squashedAt, target.branch, branch, rootStands)
          : await previewMerge(repoRoot, target.branch, branch, rootStands);

  const state: LandState = {
    ...base,
    branchExists: true,
    target: target.branch,
    targetInferred: target.inferred,
    ahead: squashedAt
      ? await countPastSquash(repoRoot, squashedAt, target.branch, branch)
      : parseCount(ahead),
    behind: Number(behind) || 0,
    merged,
    landedUnchanged,
    preview,
    checkout,
    pending,
    seeded,
    // The merge queue's `planItem` makes the same decision for a queued row.
    // Taking the file out rewrites the history a resolution is bought against,
    // and its commits change nothing about the file.
    resolveBlocked:
      preview.outcome === "conflict"
        ? seededRefusal(seeded, { branch, target: target.branch, exit: "land" })
        : null,
  };
  // Last, so a branch that conflicts or a checkout that is dirty says so
  // first: those change the tip or come before the merge, and a review taken
  // ahead of them would have to be taken again.
  const earlier =
    landRefusal({
      ...state,
      pendingCount: pending?.count ?? 0,
      loopBlock: loopStillRepeating(state.chain, asker),
    }) ??
    // Ahead of the review, because taking the file out rewrites the tip
    // that review would approve.
    seededRefusal(seeded, {
      branch,
      target: target.branch,
      exit: "land",
    });
  // The gate's refusals that need no command run, which a press met only
  // after the card had drawn Land. Ahead of the review, because finishing a
  // rebase or committing what is there moves the tip. Asked once nothing above
  // refuses, and beside a conflict for a batch, whose resolution the merge
  // queue buys only for a land the gate would not refuse anyway
  // (`resolveGateRefusal`). A branch that is merged, or refused for any other
  // reason, costs the poll no read of a slot a later run holds, and neither
  // does a conflicting one for a person, whose card never reads that field. For
  // a batch it is one read per row's turn, and only with a verify command set:
  // `verifyGateOf` answers from the slot read above unless that slot stands on
  // another branch, where it adds `switchRefusal`'s git reads (measured
  // 2026-10-20: 13 git children for a conflicting branch in such a slot
  // without a command, 19 with, and 16 either way in a slot holding its own).
  const conflicts = preview.outcome === "conflict" && asker !== null;
  const gate =
    earlier === null || conflicts ? await verifyGateOf(run, slot) : NO_GATE_REFUSAL;
  return {
    ...state,
    // Advice for a land that nothing else refuses, so a conflict's read is not it.
    verifySwitch: earlier === null ? gate.switches : null,
    resolveGateRefusal: conflicts ? gate.refusal : null,
    blocked: earlier ?? gate.refusal ?? certificationRefusal(state.certification, "land"),
  };
}

/**
 * What `certificationRefusal` is asked about this run's branch.
 *
 * The review read is this run's own latest, which is the right one because
 * only the run that owns the branch may land it (`unsettledBranchRefusal`), and
 * its diff runs from the chain's base — so its review covers every link.
 */
export function certificationOf(run: RunRow, tip: string): CertificationState {
  const localRuns =
    run.repo_root && run.worktree_branch
      ? localRunsOnBranch(run.repo_root, run.worktree_branch)
      : [];
  if (localRuns.length === 0) return NOT_REQUIRED;
  const review = latestAssist(run.id, "review");
  return {
    required: true,
    localRuns,
    tip: tip || null,
    review: review && certifyingReviewOf(review),
  };
}

/** The columns of a review row the certification decision reads. */
export type CertifyingReviewRow = Pick<
  ReviewRow,
  "id" | "status" | "verdict" | "head_sha" | "model" | "checked_by" | "truncated" | "unread_paths"
>;

/**
 * A review row as the decision reads it. The gate and the runs list both come
 * through here, so a column one of them read differently cannot make the list
 * name a verdict the gate does not act on.
 */
export function certifyingReviewOf(review: CertifyingReviewRow): CertifyingReview {
  return {
    id: review.id,
    status: review.status,
    verdict: review.verdict,
    headSha: review.head_sha,
    model: review.model,
    checkedBy: review.checked_by === "command" ? "command" : "model",
    truncated: review.truncated === 1,
    unread: parseUnreadPaths(review.unread_paths),
  };
}

/**
 * The paths `seededOnBranch` found, or the git failure that stopped it looking.
 */
export type SeededRead = { ok: true; paths: string[] } | { ok: false; error: string };

/** The patterns `seedWorktree` copies into this run's checkouts, as Settings names them now. */
export function seedGlobsOf(run: RunRow): string[] {
  const settings = getSettings();
  return copyGlobsFor(
    run.repo_root ?? run.folder,
    settings.isolationCopyGlobs,
    settings.isolationCopyGlobsByRepo,
    WORKSPACE_MOUNTS,
  ).globs;
}

/**
 * The check Land and Deliver put in front of this run's branch: its repository's
 * own entry in `landVerifyCommandByRepo`, else `landVerifyCommand`.
 *
 * Keyed on `repo_root ?? folder` as `seedGlobsOf` and the GitHub credential
 * are, so one folder is one repository to all three. Read at each of the three
 * places that gate on it, from the settings as they are then, never cached on
 * the run: the operator's edit applies to the next press, as the install-wide
 * command's always did.
 */
export function verifyCommandOf(run: RunRow): string {
  const settings = getSettings();
  return verifyCommandFor(
    run.repo_root ?? run.folder,
    settings.landVerifyCommand,
    settings.landVerifyCommandByRepo,
    WORKSPACE_MOUNTS,
  ).command;
}

/**
 * Which files seeding copies into a checkout some commit between the target and
 * `tip` writes, leaving out any the target or the chain's base already tracks.
 *
 * `seedWorktree` puts the operator's own gitignored configuration — an `.env`,
 * usually holding real credentials — into the run's checkout, and nothing there
 * stops it being committed: `git add -f` is git's own hint when `add` meets an
 * ignored path, and `add -A`, the agent's or `commitPending`'s, stages one the
 * repository does not ignore. On the branch, Deliver published it and a land
 * after moving the operator's copy aside put it into the target's history,
 * because neither exit looked at what the branch carried. Both ask this.
 *
 * **What counts as already out depends on the exit.** Land measures from the
 * local target, because that is where the merge puts the branch's commits. Deliver
 * measures from the remote's copy of it (`refs/remotes/origin/<target>`, as last
 * fetched) and never from the local one: a push publishes the branch's commits
 * that the remote lacks, and a local target that merged the branch by hand and
 * then untracked the file holds the commit that adds it without having published
 * anything, so measured from there a branch that adds the key read as carrying
 * nothing. A remote-tracking ref that was never fetched is skipped like a base
 * that no longer exists, which excludes less and so refuses more.
 *
 * Every commit rather than the tip's tree, because what leaves is history: a
 * later commit that deletes the file still pushes the one that added it. A
 * merge is read against its first parent, which lists anything it brought in
 * from the target — the subtraction takes those back out — and anything it
 * wrote itself, while what it brought in from elsewhere is a commit in the
 * range already. A path the target or the base tracks is the repository's own
 * file: seeding copies only what a checkout lacks, so an edit to a tracked
 * `.env.development` is ordinary work. Read off Settings as they are now, the
 * operator's current word on what is private, because what was copied at the
 * time is recorded only in a log line the event sweep deletes.
 *
 * `--name-only` opens no blob, `conflictedFiles`' exemption in `diffs.md`, and
 * the driver flags are passed regardless. `-z` because the paths go out again
 * as pathspecs and into a sentence. The merge, rename and relative-path modes
 * are spelled out because each has a config key the repository sets. A base
 * commit that no longer exists is skipped rather than refused, and a tree that
 * cannot be listed subtracts nothing: either can only make this refuse more,
 * where failing would leave a run whose base was collected unable to leave at
 * all.
 *
 * `stands` is the caller's proof of `repo`, asked again before each child:
 * every caller proved it once and then awaited, and each read here is a child
 * of its own, so a link planted at the repository after the `log` had the
 * `ls-tree`s list another repository's files, and a seeded file that one
 * tracks dropped out of `paths`. Required, so that no caller can leave it out.
 *
 * Exported for `emitHandoff`, the third door, which reaches it by a dynamic
 * import.
 */
export async function seededOnBranch(
  repo: string,
  tip: string,
  target: string,
  base: string | null,
  globs: string[],
  exit: "land" | "deliver",
  stands: () => boolean,
): Promise<SeededRead> {
  if (globs.length === 0) return { ok: true, paths: [] };
  const known = [
    exit === "deliver" ? `refs/remotes/${DELIVER_REMOTE}/${target}` : `refs/heads/${target}`,
    ...(base ? [base] : []),
  ];
  const moved: SeededRead = {
    ok: false,
    error:
      `${repo} is no longer the folder this run recorded inside its workspace mount — something ` +
      `moved or replaced it — so no git was run through it`,
  };
  // Not redundant with the callers' own proofs: `landState`, `landRun`,
  // `seededForDeliver` and `pushAndOpen` have each awaited git since theirs, and
  // a link planted in that stretch had the `log` run through it with this ask
  // removed (`landDeliverLinkRechecks.test.ts`). Only `handoffSeededRefusal` asks
  // its own right before calling, with nothing awaited between, so for that
  // caller this one repeats it and the `ls-tree` asks below are what its
  // argument is held to.
  if (!stands()) return moved;
  const log = await git(
    repo,
    [
      "log", "-z", "--format=", "--name-only", "--no-renames", "--no-relative",
      "--diff-merges=first-parent", "--no-color", "--no-ext-diff", "--no-textconv",
      "--no-show-signature", "--ignore-missing", tip, "--not", ...known, "--",
    ],
    { ...NO_CLOCK, trim: false },
  );
  if (!log.ok) return { ok: false, error: gitFailureLine(log.stderr) || "git log failed" };
  const named = [...new Set(log.stdout.split("\0"))].filter(
    (p) => p !== "" && matchesCopyGlobs(p, globs),
  );
  if (named.length === 0) return { ok: true, paths: [] };

  const tracked = new Set<string>();
  for (const ref of known) {
    if (!stands()) return moved;
    const listed = await git(
      repo,
      ["ls-tree", "-r", "-z", "--full-tree", "--name-only", ref, "--", ...named.map((p) => `:(top,literal)${p}`)],
      { ...NO_CLOCK, trim: false },
    );
    if (!listed.ok) continue;
    for (const p of listed.stdout.split("\0")) if (p !== "") tracked.add(p);
  }
  return { ok: true, paths: named.filter((p) => !tracked.has(p)).sort() };
}

/**
 * Why a branch carrying seeded files may not leave by `exit`, or null when it
 * carries none. Null `read` is a state with no target to measure from, which
 * both exits already refuse for that.
 *
 * Unreadable refuses, `checkoutStateOf`'s rule and the stronger here for what
 * the door does: a push cannot be taken back. Worded so it reads the same on
 * the card before a press as in answer to one, the card and the press giving
 * one sentence. The way out is spelled as history rather than a deletion, and
 * the other way out is the setting, because a repository can mean to track a
 * file the list names.
 */
export function seededRefusal(
  read: SeededRead | null,
  s: { branch: string; target: string; exit: "land" | "deliver" },
): string | null {
  if (!read) return null;
  if (!read.ok) {
    return (
      `Could not read which files ${s.branch} carries, so whether it holds one copied in from ` +
      `your checkout is unknown, and ${s.exit === "deliver" ? "delivering" : "landing"} it ` +
      `waits until that can be read: ${read.error}`
    );
  }
  if (read.paths.length === 0) return null;
  const one = read.paths.length === 1;
  const it = one ? "it" : "them";
  const rest = read.paths.length - DIRT_NAMED;
  const named = `${read.paths.slice(0, DIRT_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
  const consequence =
    s.exit === "deliver"
      ? `Delivering would publish ${it} to GitHub, and a push cannot be taken back.`
      : `Landing would put ${it} into ${s.target}'s history, from where any push publishes ${it}.`;
  return (
    `${s.branch} carries ${named}, which this app copies into every checkout from yours: your own ` +
    `configuration, and often credentials. ${consequence} Take ${it} out of every commit on the ` +
    `branch, not only the last, since a commit deleting a file still carries the one that added it — ` +
    `in the run's checkout, \`git rebase -i $(git merge-base ${s.target} HEAD)\` and ` +
    `\`git rm --cached\` in each commit that adds ${it}. If the repository is meant to track ` +
    `${one ? "this file" : "these files"}, take ${it} out of Settings' files copied into a new checkout instead.`
  );
}

/** Every run on this run's branch, oldest first. See `chainRuns`. */
export function branchChain(run: RunRow): ChainMember[] {
  return chainRuns(run).map(chainMember);
}

function chainMember(run: RunRow): ChainMember {
  return {
    runId: run.id,
    status: run.status,
    iterations: run.iterations,
    refundedCycles: refundedCyclesOf(run),
  };
}

/**
 * Whether `tip` is the tip some run on this branch squashed into `target`, and
 * the commit that squash made is still in `target`.
 *
 * Asked of the whole chain because `landRun` writes `landed_tip` on the run
 * that landed, which is only ever the chain's owner at the time. Read for one
 * run, every other link saw a squashed branch as never landed: a link queued
 * after its owner had landed was failed by the queue with the owner refusal,
 * and a later link that added nothing offered the same squash for landing
 * again.
 *
 * Asked of the target as well as the branch, because the recorded tip says
 * which commits were taken and nothing about whether the target still has
 * them. An operator who undoes a land with `reset --hard ORIG_HEAD` leaves the
 * tip exactly where it was, and trusting it alone called that branch landed:
 * Land refused it as already squashed, and Delete — the door that is supposed
 * to be unable to lose work — removed the only ref its commits were in. Only a
 * squash is read at all, because a merge needs no stand-in: its commit makes
 * the tip an ancestor of the target, so ancestry is the whole answer and it
 * goes false by itself when the merge is reset away.
 */
export async function isLandedTip(
  repoRoot: string,
  target: string | null,
  chain: readonly RunRow[],
  tip: string | undefined,
  /** `NO_CLOCK` where this decides a land or a delete; the page reads keep git's default. */
  clock: GitClock = NO_CLOCK,
  /**
   * Asked synchronously before each git child, for a caller that proved
   * `repoRoot` before awaiting: false answers "not landed" without running it,
   * which is the reading that keeps the branch (`branchIsSettled` in `retention.ts`).
   */
  rootStands: () => boolean = () => true,
): Promise<boolean> {
  if (!target || !tip) return false;
  for (const squash of squashesOnChain(chain)) {
    if (squash.tip !== tip) continue;
    if (!rootStands()) return false;
    if (await isAncestor(repoRoot, squash.commit, `refs/heads/${target}`, clock)) return true;
  }
  return false;
}

interface Squash {
  tip: string;
  commit: string;
  landedAt: number;
}

/**
 * Every squash recorded on this chain that says which commit it made, newest
 * first. A squash landed before `landed_commit` was recorded is left out, and
 * so reads as not landed: nothing can prove the target still has it, and the
 * cost of that reading is a branch kept rather than one deleted.
 *
 * Every squash, not each run's newest. A reopened run can squash-land again,
 * and its row then names only the second: once that one was reset away,
 * `squashBase` found nothing the target still had and measured from the
 * chain's base, putting back a change the operator had reverted after the
 * first. The rows are read as well as `run_squashes` because a squash landed
 * before that table existed is on the row alone.
 */
function squashesOnChain(chain: readonly RunRow[]): Squash[] {
  if (chain.length === 0) return [];
  const recorded = db()
    .prepare(
      `SELECT landed_tip AS tip, landed_commit AS "commit", landed_at AS landedAt
         FROM run_squashes WHERE run_id IN (${chain.map(() => "?").join(",")})
        ORDER BY landed_at DESC, rowid DESC`,
    )
    .all(...chain.map((r) => r.id)) as Squash[];
  const seen = new Set(recorded.map((s) => s.commit));
  const onRows = chain.flatMap((r) =>
    r.landed_strategy === "squash" && r.landed_tip && r.landed_commit && !seen.has(r.landed_commit)
      ? [{ tip: r.landed_tip, commit: r.landed_commit, landedAt: r.landed_at ?? 0 }]
      : [],
  );
  return [...recorded, ...onRows].sort((a, b) => b.landedAt - a.landedAt);
}

/** A `git()` timeout: `NO_CLOCK` on the landing path, the default on a page read. */
type GitClock = { timeoutMs?: number };

/**
 * Whether `commit` is `ref` or one of its ancestors. Any failure — including a
 * commit gc took after the land was undone, or a page read's clock running
 * out — reads as no, which every caller takes as "not landed", the reading
 * that keeps the branch.
 */
export async function isAncestor(
  repoRoot: string,
  commit: string,
  ref: string,
  clock: GitClock,
): Promise<boolean> {
  return (await git(repoRoot, ["merge-base", "--is-ancestor", commit, ref], clock)).ok;
}

/**
 * The tip the newest squash on this chain that the target still has landed,
 * when that is where the next land of `tip` has to be measured from; null when
 * git's own merge-base is.
 *
 * A squash leaves no ancestry, so git's merge-base between the target and a
 * squash-landed branch stays where the chain started, and everything measured
 * from it takes the squashed work a second time. Landing the next link that way
 * put back a change the operator had reverted on the target since, with a
 * clean preview and a success message; it refused the link for a conflict in a
 * file only the squashed link touched, once the target had edited those lines;
 * and it counted the squashed commits as unlanded. The chain-base rule
 * (`resolveIsolation`) is about what a link's review and diff show, and holds
 * only for links that have not landed.
 *
 * Three conditions, each a reason the recorded tip stops being the right base.
 * The squash's commit must still be in the target, for `isLandedTip`'s reason —
 * an undone squash is work that has to land again, so the walk goes on to the
 * squash before it, which is why every squash is kept. The tip must still be
 * in the branch, which a rewritten branch need not be. And the tip must not be
 * in the target, because then a later merge carried it there and git's own
 * merge-base is already past it.
 */
export async function squashBase(
  repoRoot: string,
  target: string | null,
  chain: readonly RunRow[],
  tip: string | undefined,
  /** See `isLandedTip`. */
  clock: GitClock = NO_CLOCK,
): Promise<string | null> {
  if (!target || !tip) return null;
  const ref = `refs/heads/${target}`;
  for (const squash of squashesOnChain(chain)) {
    if (!(await isAncestor(repoRoot, squash.commit, ref, clock))) continue;
    if (!(await isAncestor(repoRoot, squash.tip, tip, clock))) continue;
    return (await isAncestor(repoRoot, squash.tip, ref, clock)) ? null : squash.tip;
  }
  return null;
}

/**
 * Commits on `branch` that neither the squash at `squashedAt` took nor the
 * target already has — the second exclusion for a branch that merged the
 * target in since, whose merged-in commits are not its own.
 */
export async function countPastSquash(
  repoRoot: string,
  squashedAt: string,
  target: string,
  branch: string,
  clock: GitClock = NO_CLOCK,
): Promise<number | null> {
  const res = await git(
    repoRoot,
    ["rev-list", "--count", branch, `^${squashedAt}`, `^refs/heads/${target}`],
    clock,
  );
  return parseCount(res.ok ? res.stdout : null);
}

/**
 * Every run on this run's branch, oldest first, as the rows themselves.
 *
 * Walked over `continues_run` rather than selected on `worktree_branch`,
 * because a dependent that has not been released yet has no branch recorded —
 * its whole isolation plan is deferred until it stops waiting. Selecting on the
 * branch would therefore report a chain of one right up until the next link
 * starts, which is exactly the window in which the first link looks landable
 * and is not.
 *
 * Bounded by construction: `continues_run` is a single id per run and admission
 * refuses a second run continuing the same one, so the walk is a path. The
 * `seen` set is there for the row a hand-edited database could still produce.
 *
 * The one place admission does allow a second is a link that came to nothing —
 * a dependent blocked because its own dependency failed, which is recorded here
 * and never committed. So the step down prefers a successor that can still hold
 * the branch, and only falls back to an empty one to keep the walk total. Both
 * readings agree about what matters: `branchOwner` skips an empty terminal run
 * and `chainBlocker` cannot match one, so which of two is followed decides
 * nothing.
 */
export function chainRuns(run: RunRow): RunRow[] {
  const byId = db().prepare("SELECT * FROM runs WHERE id = ?");
  // The settled list is built from `TERMINAL_STATUSES` rather than spelled out,
  // for `admitDependencies`' reason: a second copy is a second thing to forget.
  // Nothing here breaks when it is wrong — this is an ordering rather than a
  // filter, and the docblock above argues that which of two successors is
  // followed decides nothing — but a stale copy quietly stops meaning what it
  // says, and the next member added will not be so lucky. "Worked" is
  // `ranWorkCycle`'s, refunded cycles counted, for `branchOwner`'s reason.
  const next = db().prepare(
    `SELECT * FROM runs WHERE continues_run = ?
      ORDER BY CASE WHEN iterations > 0 OR ${refundedCyclesSql()} > 0
                      OR status NOT IN (${TERMINAL_STATUSES.map(() => "?").join(",")})
                    THEN 0 ELSE 1 END,
               created_at
      LIMIT 1`,
  );
  const seen = new Set<string>([run.id]);

  const head: RunRow[] = [];
  for (let up = run; up.continues_run; ) {
    const prev = byId.get(up.continues_run) as RunRow | undefined;
    if (!prev || seen.has(prev.id)) break;
    seen.add(prev.id);
    head.unshift(prev);
    up = prev;
  }

  const tail: RunRow[] = [];
  for (let down = run; ; ) {
    const after = next.get(down.id, ...TERMINAL_STATUSES) as RunRow | undefined;
    if (!after || seen.has(after.id)) break;
    seen.add(after.id);
    tail.push(after);
    down = after;
  }

  return [...head, run, ...tail];
}

/**
 * A three-way merge in memory: no checkout, no index, nothing written to any
 * working tree. It does add loose objects to the repository's object store,
 * which gc collects — that is the whole cost of finding out honestly.
 *
 * Those objects are the reason the conflicting *content* can be shown before
 * anyone commits to anything: the tree merge-tree writes holds each conflicted
 * file exactly as a real merge would leave it, markers and all, so the operator
 * sees what they would be reconciling without a merge having happened.
 *
 * `stands` is the caller's proof of `repoRoot`, which `writeMergeTree` asks:
 * the Land card's poll proves the root once and then awaits a dozen reads
 * before it gets here.
 */
async function previewMerge(
  repoRoot: string,
  target: string,
  branch: string,
  stands: () => boolean,
): Promise<MergePreview> {
  const written = await writeMergeTree(repoRoot, target, branch, stands);
  if (written === "moved") return previewRootMoved(repoRoot);
  const { preview, tree } = written;
  if (preview.outcome !== "conflict") return preview;
  return { outcome: "conflict", files: await withRegions(repoRoot, tree, preview.files) };
}

/**
 * `merge-tree --write-tree` of two commits: the verdict, the tree it wrote, and
 * the `-z` output itself, whose stage records a resolution writes into its index.
 *
 * `stands` is the caller's proof of `repoRoot`, asked with nothing awaited
 * between it and the `merge-tree`, and `"moved"` the answer when it fails. Every
 * caller proved the root, or the checkout it writes in, before awaited reads,
 * and a link planted there meanwhile had this write its objects, as root, into
 * the store of the repository the link points at: from the Land card's poll,
 * from Land past a squash and from a resolution past one. Required, so that no
 * caller can leave it out; each answers a refusal with its own sentence.
 */
export async function writeMergeTree(
  repoRoot: string,
  ours: string,
  theirs: string,
  stands: () => boolean,
): Promise<{ preview: MergePreview; tree: string; output: string } | "moved"> {
  if (!stands()) return "moved";
  // No `--name-only`: it lands the conflict list in a simpler shape but arrived
  // two releases after `--write-tree` itself, and this has to work on whatever
  // git the host mounted.
  const res = await git(repoRoot, ["merge-tree", "--write-tree", "-z", ours, theirs], NO_CLOCK);
  return {
    preview: parseMergeTree(res.stdout, res.stderr, res.code),
    // Field 0 of that same output, per the format `parseMergeTree` documents.
    tree: res.stdout.split("\0", 1)[0] ?? "",
    output: res.stdout,
  };
}

/** The preview of a repository root its `stands` no longer proves. */
function previewRootMoved(repoRoot: string): MergePreview {
  return {
    outcome: "unknown",
    reason:
      `This run's repository at ${repoRoot} is no longer the folder it recorded inside its ` +
      "workspace mount — something moved or replaced it — so no merge was worked out in it.",
  };
}

/**
 * What `branch` would merge into `target` as, measured from `squashedAt`
 * rather than from git's merge-base. See `squashBase` for why.
 *
 * `stands` is `previewMerge`'s, which `overBase` asks before its first commit
 * and `writeMergeTree` before the merge.
 */
async function previewPastSquash(
  repoRoot: string,
  squashedAt: string,
  target: string,
  branch: string,
  stands: () => boolean,
): Promise<MergePreview> {
  const pair = await overBase(repoRoot, squashedAt, `refs/heads/${target}`, branch, stands);
  if (pair === "moved") return previewRootMoved(repoRoot);
  if (!pair) {
    return {
      outcome: "unknown",
      reason: `git could not set up a merge from where ${branch} was last squashed into ${target}.`,
    };
  }
  return previewMerge(repoRoot, pair.ours, pair.theirs, stands);
}

/**
 * Two commits holding `ours`'s and `theirs`'s trees over one parentless commit
 * holding `base`'s, so that the merge-base `merge-tree` finds between them is
 * `base`'s content.
 *
 * `merge-tree --merge-base` says that directly, but it arrived in git 2.40 and
 * the image ships Debian bookworm's 2.39, where `--write-tree` alone exists.
 * The commits are written to the object store and named by no ref, as the
 * trees `merge-tree` writes already are, so gc takes them. The identity is
 * named on the command line because one the repository may not configure must
 * not be what fails a preview, and signing is off because a configured
 * `commit.gpgSign` would otherwise ask a key for commits nobody sees.
 *
 * `stands` is the caller's proof of `repoRoot`, as `writeMergeTree` takes it,
 * asked with nothing awaited before the first `commit-tree`, and `"moved"` the
 * answer when it fails. Not between the children: each after the first names a commit the one before wrote in the
 * proved repository, and git 2.39's `commit-tree` refuses a parent the store
 * does not hold without writing anything.
 */
export async function overBase(
  repoRoot: string,
  base: string,
  ours: string,
  theirs: string,
  stands: () => boolean,
): Promise<{ ours: string; theirs: string } | null | "moved"> {
  if (!stands()) return "moved";
  const commit = (tree: string, parent: string | null) =>
    git(
      repoRoot,
      [
        "-c",
        "user.name=UsageFoundry",
        "-c",
        "user.email=usagefoundry@localhost",
        "commit-tree",
        "--no-gpg-sign",
        `${tree}^{tree}`,
        ...(parent ? ["-p", parent] : []),
        "-m",
        "UsageFoundry merge preview",
      ],
      NO_CLOCK,
    );
  const root = await commit(base, null);
  if (!root.ok) return null;
  const [o, t] = await Promise.all([commit(ours, root.stdout), commit(theirs, root.stdout)]);
  return o.ok && t.ok ? { ours: o.stdout, theirs: t.stdout } : null;
}

/**
 * Fill in each conflicted file's markers from the merged tree.
 *
 * Capped at `MAX_CONTENT_FILES`, because this runs on every load of the land
 * card and each file is another git process. Files past the cap keep
 * `regionsRead: false` rather than an empty region list — "we did not look" and
 * "there is nothing to see" are different sentences.
 */
async function withRegions(
  repoRoot: string,
  tree: string,
  files: ConflictFile[],
): Promise<ConflictFile[]> {
  if (!tree) return files;

  const out: ConflictFile[] = [];
  for (const file of files) {
    if (out.length >= MAX_CONTENT_FILES) {
      out.push(file);
      continue;
    }
    // Not every conflict leaves markers: a modify/delete keeps one version
    // whole, and a path that is not in the merged tree, or a file too large to
    // read, returns nothing at all. All three mean "no regions", which the
    // file's own message already explains.
    const blob = await git(repoRoot, ["show", `${tree}:${file.path}`], {
      maxBytes: MAX_CONTENT_BYTES,
    });
    if (!blob.ok) {
      out.push(file);
      continue;
    }
    const { regions, omitted } = conflictRegions(blob.stdout);
    out.push({ ...file, regions, regionsOmitted: omitted, regionsRead: true });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Deciding                                                            */
/* ------------------------------------------------------------------ */

/** Ids are UUIDs; the whole app names a run by its first eight characters. */
export const short = (id: string) => id.slice(0, 8);

/** Statuses a run leaves on its own, and so may still commit from. */
const UNSETTLED: readonly RunRow["status"][] = [
  "waiting",
  "queued",
  "running",
  "paused",
  "waiting-for-stack",
];

/**
 * The run in a chain that owns the branch: the last one with work on it.
 *
 * Ordered by creation, which is dependency order — a run can only be told to
 * continue a branch that already exists, so it is always the younger. Members
 * that ended without a work cycle are skipped rather than counted: a dependent
 * that was blocked because its dependency failed is recorded on this branch and
 * put nothing on it, and letting it own the branch would make the run that
 * *did* the work unlandable for ever. "Without a work cycle" is `ranWorkCycle`'s
 * reading and not `iterations === 0`: the cycle refunds put the counter back
 * to zero on a link that committed and was then parked or cut, and reading that
 * as empty named the link before it as the owner.
 *
 * Falls back to the first link when every member is empty. The branch then has
 * no commits at all, which `ahead === 0` refuses two checks later — but naming
 * the run that created it is a truer sentence than naming the last one to fail.
 */
export function branchOwner(chain: readonly ChainMember[]): string | null {
  const worked = chain.filter(
    (m) => UNSETTLED.includes(m.status) || ranWorkCycle(m),
  );
  return worked.at(-1)?.runId ?? chain[0]?.runId ?? null;
}

/**
 * Another run on this branch that can still add to it, if there is one.
 *
 * Read by every door that would destroy or hand over the branch —
 * `landRefusal`, `purgeRefusal`, `deleteBranch` — because a chain turns each of
 * them from "this run's branch" into "a ref several runs are still writing to",
 * and all three were written when those were the same sentence.
 */
export function chainBlocker(
  runId: string,
  chain: readonly ChainMember[],
): ChainMember | null {
  return (
    chain.find((m) => m.runId !== runId && UNSETTLED.includes(m.status)) ?? null
  );
}

/**
 * Who is asking a door about a branch, when the asker is not a person.
 *
 * A merge-queue batch and nothing else, because the batch is the only thing
 * about the asker that is **recorded**: `workflow_instance_blocks.merge_batch_id`
 * names the block that queued it, and a pass's merge block is a row whose
 * `node_id` carries the loop and the pass it belongs to. Everything else — that
 * a land arrived while a pass happened to be running, that no other explanation
 * fits — would be inferred, and this is not a decision inference may make: it is
 * the difference between landing a live pass's branch and refusing it.
 *
 * Absent means a person, which is the strict reading. Every door that is only
 * ever reachable from a button passes `null` in as many words rather than
 * defaulting, so "who is asking" is answered at each of them rather than
 * assumed.
 */
export interface LandAsker {
  /** The `merge_queue.batch_id` whose row is being drained. */
  batchId: string;
}

/** Which pass of which loop queued this batch, if a pass's merge block did. */
function batchOwner(
  asker: LandAsker | null,
): { instanceId: string; loopNodeId: string; pass: number } | null {
  if (!asker) return null;
  const row = db()
    .prepare(
      "SELECT instance_id AS instanceId, node_id AS nodeId" +
        " FROM workflow_instance_blocks WHERE merge_batch_id = ?",
    )
    .get(asker.batchId) as { instanceId: string; nodeId: string } | undefined;
  if (!row) return null;
  // Null for a merge block of the graph itself rather than of a pass — an
  // ordinary merge, which owns nothing and is exempt from nothing.
  const member = passMemberOf(row.nodeId);
  if (!member) return null;
  return {
    instanceId: row.instanceId,
    loopNodeId: member.loopNodeId,
    pass: member.pass,
  };
}

/**
 * A live pass of a workflow loop that owns this chain's branch and is not the
 * caller, by name.
 *
 * A pass of a loop lands its own work: the section it repeats ends in a merge
 * block, and that block is what puts the pass's branches onto their target. So
 * the ground this refusal used to stand on is gone — it is no longer that the
 * run which will commit next has not been created — and what replaces it is
 * simpler and stricter. While a pass is live, its branches belong to that pass:
 * landing one by hand takes the work out from under the merge block that was
 * going to land it, deleting or purging one destroys work the pass is not
 * finished with, and either way the loop's own reading of whether the pass
 * landed everything is decided by something the operator did behind it.
 *
 * **And the pass's own merge block comes through here too**, which is what the
 * `asker` is for. That block only ever runs while its loop is `looping` — the
 * loop is not settled until the pass is — so a refusal that could not see who
 * was asking fired against the one mechanism it exists to protect: every branch
 * of the pass was refused, the pass landed nothing, and the loop stopped on the
 * rule that a pass which did not land everything stops the loop. The operator
 * was told to stop the workflow so that the branch could be landed by the merge
 * block of the workflow they had just been told to stop.
 *
 * The exemption is the **owning pass alone**: same instance, same loop, same
 * pass number. A different loop's merge block, and a later pass of the same
 * loop, are as much strangers to this branch as a person is, and are refused
 * with the sentence a person gets. One function rather than an exemption at
 * each door, because four call sites agreeing about a question none of them
 * could ask completely is how this got in.
 *
 * Matched on the member id rather than on `emitted_by`, because the runs a
 * pass's *orchestrator* member decided on are named under that member rather
 * than under the loop — one prefix covers both, which is what `passMemberId`
 * exists to make true. A loop that has settled, or an instance that was halted,
 * leaves no `looping` row, so this is silent for every branch that is not a live
 * loop's — which is all of them on most installs.
 *
 * Read straight off the tables rather than through `workflows.ts`, which imports
 * `mergeQueue.ts`, which imports this file. `passIds.ts` is the one thing shared
 * with it, and it imports nothing at all.
 */
export function loopStillRepeating(
  chain: readonly ChainMember[],
  /** See `LandAsker`. `null` is a person, and a person is never exempt. */
  asker: LandAsker | null,
): { blockName: string; pass: number | null } | null {
  if (chain.length === 0) return null;
  const owner = batchOwner(asker);
  // Every match rather than the first, and the asker's own pass dropped from
  // them rather than compared against one of them: a section may itself hold a
  // loop, so a member of an inner pass sits under two `looping` rows at once
  // and which of the two a `LIMIT 1` returned was arbitrary. Dropping leaves
  // the outer hold standing, which is the conservative reading for a door that
  // destroys work.
  const rows = db()
    .prepare(
      `SELECT DISTINCT b.instance_id AS instanceId, b.node_id AS loopNodeId,
                       b.node_name AS name, w.node_id AS memberId
         FROM workflow_instance_runs w
         JOIN workflow_instance_blocks b
           ON b.instance_id = w.instance_id
          AND b.status = 'looping'
          -- Every row a loop causes is named <loop>#pass-N...; 6 is the
          -- length of that separator. See passMemberId, which writes it.
          AND substr(w.node_id, 1, length(b.node_id) + 6) = b.node_id || '#pass-'
        WHERE w.run_id IN (${chain.map(() => "?").join(",")})
        ORDER BY b.node_id, w.node_id`,
    )
    .all(...chain.map((m) => m.runId)) as Array<{
    instanceId: string;
    loopNodeId: string;
    name: string;
    memberId: string;
  }>;

  for (const row of rows) {
    // Read off the **suffix** the matched loop prefixes, not off the whole id:
    // a member of a loop nested in a loop carries two pass numbers, and the one
    // that belongs to this row is the one after this row's own node id.
    const pass = passNumberOf(row.memberId.slice(row.loopNodeId.length));
    if (
      owner &&
      owner.instanceId === row.instanceId &&
      owner.loopNodeId === row.loopNodeId &&
      owner.pass === pass
    ) {
      continue;
    }
    return { blockName: row.name, pass };
  }
  return null;
}

/** The sentence every door that would move or destroy the branch shares. */
export function loopRefusal(
  loop: { blockName: string; pass: number | null },
  doing: string,
): string {
  // The pass, because a loop may have taken a dozen and the operator has to be
  // able to find the one that holds this branch. Null is a member id from before
  // the format carried a number; the sentence drops the clause rather than
  // inventing a pass that may be the wrong one.
  const which =
    loop.pass === null ? "A pass" : `Pass ${loop.pass}`;
  return (
    `${which} of the workflow block “${loop.blockName}” is still running on ` +
    `this branch and lands it at its own merge block, so ${doing}. Stop that ` +
    "run of the workflow first."
  );
}

/** The two ways a branch leaves its run: into the checkout, or off the machine. */
export type BranchExit = "land" | "deliver";

/** How `unsettledBranchRefusal`'s sentences name the exit they refuse. */
export const EXIT_WORDS: Record<BranchExit, { done: string; does: string; doing: string }> = {
  land: { done: "landed", does: "lands", doing: "Landing" },
  deliver: { done: "delivered", does: "delivers", doing: "Delivering" },
};

/**
 * Who runs a verify command in a run's own checkout: either exit, or a review
 * block deciding whether the branch goes on towards one.
 */
export type VerifyAsker = BranchExit | "review";

/**
 * The last sentence of a verify refusal: what it meant for the exit that asked,
 * or nothing for a review block. The block's note already says the branch was
 * set aside, and every exit's sentence here — nothing was landed, clear the
 * command in Settings, land again — is advice about a door the block is not.
 */
export function verifyRefusalEnd(asker: VerifyAsker, end: (exit: BranchExit) => string): string {
  return asker === "review" ? "" : ` ${end(asker)}`;
}

/**
 * Why this branch may not leave by `exit` yet because something can still
 * commit to it, or null when nothing can.
 *
 * The half of `landRefusal` that is about the *run* rather than about git or
 * the operator's checkout, split out so that `deliverRun` asks the same
 * question in the same words. Deliver arrived without it: it pushed the branch
 * of a running, queued or paused run, of a chain link with a successor still
 * committing, and of a live loop pass, and opened a pull request on half the
 * work. One function for both exits is what keeps the two doors from drifting
 * apart again.
 */
export function unsettledBranchRefusal(
  s: {
    runId: string;
    runStatus: RunRow["status"];
    /** Every run on this branch, oldest first. See `ChainMember`. */
    chain: readonly ChainMember[];
    /** A live pass of a loop that owns this branch. See `loopStillRepeating`. */
    loopBlock?: { blockName: string; pass: number | null } | null;
  },
  exit: BranchExit,
): string | null {
  const words = EXIT_WORDS[exit];

  // `needs-review` is deliberately absent, and it looks like an omission. A run
  // that asked for review cannot commit again unless somebody reopens it —
  // exactly like `completed`, `stopped` and `failed`, all three of which are
  // landable today — and an operator who has read the reason may well decide the
  // partial work is worth having. Taking the button away would leave them with a
  // branch and no route to it.
  if (
    s.runStatus === "running" ||
    s.runStatus === "queued" ||
    s.runStatus === "paused" ||
    s.runStatus === "waiting-for-stack"
  ) {
    return (
      "This run is still active. It can commit again at any moment, so anything " +
      `${words.done} now would be half its work.`
    );
  }

  // Before the chain tests rather than inside them: a loop on its first pass is
  // a chain of one, so the whole block below is skipped and the branch would
  // read as a finished run's.
  if (s.loopBlock) {
    return loopRefusal(
      s.loopBlock,
      `anything ${words.done} now would be what it has done so far rather than all of it`,
    );
  }

  // One branch, one Land button. Three runs extending each other's work share a
  // ref, so without this every one of them offers to land it: the operator
  // merges the first, the second still reads unmerged because the branch has
  // moved since, and the merge queue would take the same branch three times.
  // The last link is the one that has all of it. Both refusals name a run,
  // because "this cannot be landed" with no address is a dead end on a page
  // whose whole purpose is to get the work merged.
  if (s.chain.length > 1) {
    const owner = branchOwner(s.chain);
    if (owner && owner !== s.runId) {
      const last = s.chain.find((m) => m.runId === owner)!;
      return (
        `Run ${short(owner)} carries this branch on from here and is the one that ${words.does} it ` +
        `(it is ${last.status}). ${words.doing} from this run would take the same branch a second time, ` +
        "not a smaller part of it — the whole chain is on one ref."
      );
    }
    const busy = chainBlocker(s.runId, s.chain);
    if (busy) {
      return (
        `Run ${short(busy.runId)} is ${busy.status} on this same branch and can still commit to it, ` +
        `so anything ${words.done} now would be part of the chain rather than all of it.`
      );
    }
  }
  return null;
}

/**
 * Why a branch whose work is already on its target has nothing left to land,
 * or null when it is not there.
 *
 * Apart from `landRefusal` because the merge queue asks it on its own: a queued
 * branch can reach its target before its turn, and the queue records that as
 * already landed rather than as a refusal — which `landRefusal` cannot say for
 * a chain link, since it names the branch's owner first.
 */
export function alreadyOnTargetRefusal(s: {
  target: string;
  merged: boolean;
  landedUnchanged: boolean;
}): string | null {
  if (s.merged) return `Already in ${s.target} — there is nothing left to land.`;
  // A squash leaves no ancestry to find, so without this the branch reads as
  // unmerged and would be offered for landing a second time — which replays a
  // change that is already in the target.
  if (s.landedUnchanged) {
    return `Already squashed into ${s.target}, and nothing new has been committed to it since.`;
  }
  return null;
}

/**
 * Why this branch cannot be landed right now, or null when it can.
 *
 * Pure, and separated from everything that touches a filesystem, because this
 * is the decision that writes into a directory the operator owns. Every branch
 * of it is a refusal that has to be *explained*: the handoff card's rule was
 * "withhold and say why, never show-and-caveat", and a landing button that is
 * simply greyed out is the same failure in a different shape.
 */
export function landRefusal(s: {
  runId: string;
  runStatus: RunRow["status"];
  branchExists: boolean;
  target: string | null;
  merged: boolean;
  landedUnchanged: boolean;
  /** Null when git could not count the branch's commits. */
  ahead: number | null;
  /** Uncommitted paths in the run's own checkout. */
  pendingCount: number;
  preview: MergePreview;
  checkout: CheckoutState | null;
  /** Every run on this branch, oldest first. See `ChainMember`. */
  chain: readonly ChainMember[];
  /**
   * A live pass of a loop that owns this branch. See `loopStillRepeating` — the
   * pass is what lands it, and `chain` cannot see a pass.
   */
  loopBlock?: { blockName: string; pass: number | null } | null;
}): string | null {
  if (!s.branchExists) return "This branch no longer exists.";
  if (!s.target) return "There is no recorded branch for this work to land into.";

  const unsettled = unsettledBranchRefusal(s, "land");
  if (unsettled) return unsettled;

  const onTarget = alreadyOnTargetRefusal({ ...s, target: s.target });
  if (onTarget) return onTarget;
  // An empty branch with a full checkout behind it is not an empty run — it is
  // an agent that wrote everything and committed none of it, which is what
  // `commitPending` exists for. Saying only "no commits" sends the operator
  // looking for work that is sitting right there.
  if (s.ahead === 0) {
    return s.pendingCount > 0
      ? `This branch has no commits of its own, but ${s.pendingCount} path(s) are uncommitted in its checkout. Commit them first.`
      : "This branch has no commits of its own.";
  }
  // Not read as "something to land": a count git refused is a repository this
  // app cannot see clearly, which is the wrong moment to write into a checkout.
  if (s.ahead === null) {
    return `Could not count this branch's commits against ${s.target}, so nothing is offered. Check it by hand.`;
  }

  if (s.preview.outcome === "conflict") {
    return `Merging into ${s.target} conflicts in ${s.preview.files.length} file(s). Resolve them on the branch first.`;
  }
  if (s.preview.outcome === "unknown") return s.preview.reason;

  return checkoutRefusal(s.checkout, s.target);
}

/**
 * The half of `landRefusal` that is about the operator's checkout rather than
 * the work, split out so that `landRecheck` refuses in the same sentences.
 */
export function checkoutRefusal(checkout: CheckoutState | null, target: string): string | null {
  if (!checkout) return "This run's folder is no longer inside a workspace mount.";
  if (!checkout.readable) {
    return "Could not read your checkout's status, so nothing is offered. Check it by hand.";
  }
  // Ahead of `dirty`, which a merge with conflicts also is: stashing, which
  // that sentence offers, is not a way out of a merge.
  if (checkout.merging) {
    return "Your checkout is in the middle of a merge — finish it, or run git merge --abort there, then land again.";
  }
  if (checkout.dirty) {
    return "Your checkout has uncommitted changes — commit or stash them first.";
  }
  if (checkout.headBranch !== target) {
    return (
      `Your checkout is on ${checkout.headBranch ?? "a detached HEAD"}, and this work belongs on ` +
      `${target}. Switch to it first — landing onto the wrong branch is not something this can undo.`
    );
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Doing it                                                            */
/* ------------------------------------------------------------------ */

export type LandOutcome =
  | {
      ok: true;
      message: string;
      /**
       * The `run_reviews` row a conflict resolution started, for a caller that
       * has to wait for it. Absent when nothing was spawned — including the
       * resolution that finds the branches agree after all.
       */
      assistId?: string;
    }
  | {
      ok: false;
      reason: string;
      conflicts?: string[];
      /**
       * The checkout, when what refused is that something else holds it — a
       * land or delivery already in it, or a run working in it — and nothing
       * about this branch. The merge queue waits for `checkoutHeld` to clear
       * rather than failing the row; the reason is still the sentence a person
       * pressing Land is shown.
       */
      heldCheckout?: string;
    };

/**
 * The paths git names when it refuses a merge over files it does not track,
 * which under `--no-overwrite-ignore` include the ones it ignores. Empty for
 * any other refusal. The first line of git's message names none of them.
 */
export function untrackedInTheWay(stderr: string): string[] {
  const lines = stderr.split("\n");
  const at = lines.findIndex((line) =>
    /untracked working tree files would be (overwritten|removed) by/.test(line),
  );
  if (at < 0) return [];
  const paths: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("\t")) break;
    paths.push(line.slice(1));
  }
  return paths;
}

/**
 * Which of `added` the checkout already holds something git does not track at,
 * or a file where one of their directories would go — read off the disk,
 * because what is at risk is exactly what git is not tracking. A path that
 * could not be read is counted as in the way, `checkoutStateOf`'s rule.
 */
export function untrackedAt(folder: string, added: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of added) {
    const parts = file.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const at = parts.slice(0, depth).join("/");
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(path.join(folder, at));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") found.add(at);
        break;
      }
      if (depth === parts.length || !stat.isDirectory()) {
        found.add(at);
        break;
      }
    }
  }
  return [...found];
}

/** First line of the task, as a commit subject. */
export function taskSubject(run: RunRow): string {
  const first = run.prompt.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  const subject = first.length > 68 ? `${first.slice(0, 65)}…` : first;
  return subject || `UsageFoundry run ${run.id.slice(0, 8)}`;
}

/**
 * The line of git's stderr that says why it failed.
 *
 * `worktree add` announces itself on stderr — `Preparing worktree (checking out
 * 'x')` — and only then fails, so its first line is progress and the diagnosis
 * is under it. Taking `[0]`, which is right for every other git call here,
 * reported "Preparing worktree" to an operator as the reason a resolution could
 * not start and threw away `fatal: '<branch>' is already checked out at '<slot>'`,
 * which is the whole answer.
 *
 * Exported because three modules beside this one build their refusal sentences
 * out of it — `landResolve.ts` and `landDelivery.ts` directly, `projects.ts`
 * through `land.ts`'s re-export, which the tests also import from.
 */
export function gitFailureLine(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[lines.length - 1] ?? "";
}

/**
 * Why git refused a commit or a merge for want of an identity to write it
 * under, or null when that is not why it refused.
 *
 * The commits this app makes — a land's squash and merge, a resolution's, the
 * Commit button's — carry whatever identity git resolves for the repository:
 * its own config, `~/.gitconfig`, the image's system-wide one, or
 * `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. None is ever named on the command line,
 * because a `-c user.name` outranks the repository's own and the author is what
 * blame, `shortlog` and a forge's account mapping read (`commit-trailers.md`).
 * The image sets one with `--system` so that a checkout's own still wins
 * (Dockerfile); outside it a host can have none, and git's first line,
 * "Committer identity unknown", says neither what to set nor that this app will
 * not set it. git prints that line, or its "Author" twin, ahead of every
 * refusal of a strict identity: no name, no email, or an email it would only
 * have guessed (measured on 2.39.5). A fast-forward needs no identity and is
 * never refused for one.
 */
export function missingIdentityLine(stderr: string): string | null {
  if (!/^(Author|Committer) identity unknown$/m.test(stderr)) return null;
  return (
    "git has no user.name and user.email to commit under in this repository. This app commits " +
    "under your own git identity and never makes one up, so set them there " +
    '(git config user.name "Your Name" and git config user.email you@example.com, ' +
    "or with --global for every repository) and try again"
  );
}

/** How many dirty paths a refusal names before it counts the rest. */
export const DIRT_NAMED = 3;

/**
 * Whether a conflict resolution holds this run's branch right now.
 *
 * Both halves, because each covers a stretch the other does not: the checkout
 * claim from entry until `startAssist` writes the row, which is where the merge
 * is made, and the row from then until `after` has finished or rolled it back.
 * While either holds, the run's own checkout can be mid-merge with a billed
 * agent editing the conflicted files, and nothing else may write to it.
 *
 * The row is asked of every run on the branch, because a resolution is
 * recorded on the run it was started for — the card's, or whichever link the
 * merge queue was handed — and a chain's links share the checkout it opens its
 * merge in. The claim is keyed on the branch already. Exported for the land
 * route, so a link's card stops offering Purge and Resolve while another link
 * resolves.
 */
export function resolutionHolds(run: RunRow): boolean {
  return checkoutWriter(run) === "resolution" || resolutionRowRunning(run);
}

/** The row half of `resolutionHolds`, which a resolution holding the claim asks alone. */
export function resolutionRowRunning(run: RunRow): boolean {
  return runsOnBranch(run).some((id) => assistRunning(id, "resolve"));
}

/** The root half of `resolutionPathMoved`, for the writes made before the checkout exists. */
export function repositoryMoved(repoRoot: string): string | null {
  return repoPathFor(repoRoot) === repoRoot ? null : repositoryMovedSentence(repoRoot);
}

export function repositoryMovedSentence(repoRoot: string): string {
  return `This run's repository at ${repoRoot} is no longer the folder it recorded inside its workspace mount`;
}

/* ------------------------------------------------------------------ */
/* Committing what an agent left in its checkout                       */
/* ------------------------------------------------------------------ */

/**
 * Work an agent did and did not commit.
 *
 * This exists because that state is reachable and its symptoms point the wrong
 * way. `acceptEdits` held mutating git for a human until `buildArgs` started
 * granting `git add`/`git commit` to an isolated run, so every run from before
 * that — and any run whose agent simply never got round to committing — ends
 * `completed` with a full checkout and an empty branch. What the land card then
 * said was "this branch has no commits of its own", which reads as a run that
 * did nothing.
 *
 * It is also what unblocks the slot: `ensureWorktree` refuses to reuse a
 * checkout with uncommitted work in it, so leftovers do not just sit there —
 * they take a worktree slot out of circulation until someone deals with them.
 */

/** Paths listed per checkout. The count beside them is always the whole set. */
const MAX_PENDING_FILES = 40;

/**
 * Parse `git status --porcelain -z`.
 *
 * Records are `XY <space> <path> NUL`, and a rename or copy carries its source
 * in the *next* field — with `-z` the arrow is dropped and the order reversed,
 * so the current path comes first and the original follows. Consuming that
 * second field is not optional: left in the stream it becomes a change of its
 * own, with the first two characters of a filename read as status letters.
 *
 * The caller must not trim this output. `" M path"` opens with a space that
 * means "unstaged", and losing it shifts every field in that record — which is
 * why `git()` takes `trim: false`.
 */
export function parseStatusZ(raw: string): PendingChange[] {
  const out: PendingChange[] = [];
  const fields = raw.split("\0");

  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    // `XY ` and at least one character of path. The trailing field after the
    // final NUL is empty and lands here too.
    if (record.length < 4 || record[2] !== " ") continue;

    const code = record.slice(0, 2);
    const renamed = /[RC]/.test(code);
    const origPath = renamed ? (fields[i + 1] ?? null) : null;
    // A record cut short — a killed git — must not silently pair a rename with
    // whatever field happens to follow it later.
    if (renamed && origPath === null) break;
    if (renamed) i++;

    out.push({ path: record.slice(3), origPath, code });
  }

  return out;
}

/** A run's own checkout as it stands now, which need not still be its own. */
interface SlotState {
  /** The checkout recorded for this run, or null when it never had one. */
  path: string | null;
  /** The branch that checkout holds **now**: a slot is reused by later runs. */
  checkedOutBranch: string | null;
  /** False when `git status` failed — which is not the same as clean. */
  readable: boolean;
  files: PendingChange[];
  /** `MERGE_HEAD` exists there. Always false when `readable` is. */
  mergeInProgress: boolean;
  /**
   * Part-way through a rebase or bisect of the run's branch. Either detaches
   * HEAD, so `checkedOutBranch` is null while the slot is still this run's.
   */
  operation: BranchInOperation["operation"] | null;
  /**
   * There, with HEAD readable and on no branch: such an operation, or a plain
   * `git checkout <commit>`, and still this run's. Not a checkout that is gone
   * or a later run's.
   */
  detached: boolean;
  /**
   * There, with HEAD readable and on no branch, in a slot a later run was given
   * — which is where that run's own rebase, bisect or `git checkout <commit>`
   * leaves it. The run's branch is not in it, so it reads as taken over, and
   * not as `detached`, which would tell the operator to switch it back.
   */
  detachedByLaterRun: boolean;
}

/**
 * Whether git's two status letters mark a path it could not merge.
 *
 * `U` in either column, or both sides adding or both deleting: the seven
 * unmerged states `git status` documents. A path in one holds a conflict
 * nobody has settled, usually with its markers still in it.
 */
export function isUnmerged(code: string): boolean {
  return code.includes("U") || code === "AA" || code === "DD";
}

/**
 * Whether a checkout has a merge open, or null when git could not say.
 *
 * `rev-parse -q --verify` answers a missing ref with exit 1 and nothing on
 * stderr, and that is the only reading taken as "no merge": anything else is
 * git failing, and a guard that took it as absent would commit on a guess.
 */
export async function mergeHeadIn(dir: string): Promise<boolean | null> {
  const head = await git(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], NO_CLOCK);
  if (head.ok) return true;
  return head.code === 1 && head.stderr === "" ? false : null;
}

/**
 * Whether a run outside this run's branch chain was recorded at `slot` after
 * this one: `allocateSlotPath` gives a finished run's slot to the next isolated
 * run in the repository, which cuts its own branch there.
 *
 * A continuation is in the chain and is this run's own, so it does not count.
 * Recorded rather than active, because a finished later run's rebase is no
 * more this run's than a running one's.
 */
function laterRunHolds(run: RunRow, slot: string): boolean {
  const own = new Set([run.id, ...chainRuns(run).map((member) => member.id)]);
  const row = db()
    .prepare(
      `SELECT 1 FROM runs
        WHERE worktree_path = ? AND created_at > ?
          AND id NOT IN (${[...own].map(() => "?").join(",")})
        LIMIT 1`,
    )
    .get(slot, run.created_at, ...own);
  return row !== undefined;
}

export async function slotState(run: RunRow): Promise<SlotState> {
  const slot = run.worktree_path;
  // Gone, or a link, which reads as gone: through one, `headBranchOf` answers
  // for whatever checkout it points at, and Commit then put that checkout's
  // changes on this run's branch (driven, board task 9e0badc3).
  if (!slot || !isSlotDirectory(slot)) {
    return {
      path: slot ?? null,
      checkedOutBranch: null,
      readable: false,
      files: [],
      mergeInProgress: false,
      operation: null,
      detached: false,
      detachedByLaterRun: false,
    };
  }

  const { readable: headReadable, branch: checkedOutBranch } = await headBranchOf(slot, NO_CLOCK);
  // Detached is also what a rebase or bisect of this run's branch looks like,
  // and that slot is still this run's: reading it as holding nothing had Commit
  // call it gone and the verify gate call it taken over.
  if (headReadable && !checkedOutBranch && run.worktree_branch) {
    const mid = await slotMidOperation(slot, run.worktree_branch);
    // Only while something ties it to this run: an operation on its branch, or
    // no later run recorded at the path. Otherwise the detached HEAD is that
    // run's own rebase, bisect or `git checkout <commit>`, and "switch it back"
    // would have the operator move a live run's checkout onto this branch.
    if (!(mid.ok && mid.operation) && laterRunHolds(run, slot)) {
      return {
        path: slot,
        checkedOutBranch: null,
        readable: headReadable,
        files: [],
        mergeInProgress: false,
        operation: null,
        detached: false,
        detachedByLaterRun: true,
      };
    }
    // What is uncommitted there is read only once the slot is known to be
    // mid-operation: it is what Purge would remove with the checkout, and the
    // card says so. A plain detached HEAD still reports nothing, as before.
    const status =
      mid.ok && mid.operation
        ? await git(slot, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false })
        : null;
    return {
      path: slot,
      checkedOutBranch: null,
      readable: mid.ok && (status === null || status.ok),
      files: status?.ok ? parseStatusZ(status.stdout) : [],
      mergeInProgress: false,
      operation: mid.ok ? mid.operation : null,
      detached: true,
      detachedByLaterRun: false,
    };
  }
  // Status is read only once the slot is proved to still hold this run's
  // branch. Anything uncommitted under a different branch is a later run's, and
  // reporting it here would offer to commit one run's work onto another's.
  if (!checkedOutBranch || checkedOutBranch !== run.worktree_branch) {
    return {
      path: slot,
      checkedOutBranch,
      readable: headReadable,
      files: [],
      mergeInProgress: false,
      operation: null,
      detached: false,
      detachedByLaterRun: false,
    };
  }

  const [status, merging] = await Promise.all([
    git(slot, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false }),
    mergeHeadIn(slot),
  ]);
  const readable = status.ok && merging !== null;
  return {
    path: slot,
    checkedOutBranch,
    readable,
    files: status.ok ? parseStatusZ(status.stdout) : [],
    mergeInProgress: readable && merging === true,
    operation: null,
    detached: false,
    detachedByLaterRun: false,
  };
}

/** What the land card shows about uncommitted work, or nothing to show. */
function pendingWork(run: RunRow, slot: SlotState): PendingWork | null {
  if (!slot.path) return null;
  // A slot mid-operation is detached, so the branch comparison below would drop
  // it, and it is still this run's — the state is the news, whatever is in it.
  if (!slot.operation) {
    if (slot.checkedOutBranch !== run.worktree_branch) return null;
    // An unreadable status still surfaces: "we could not tell" and "there is
    // nothing there" are different sentences, and only the second one is silence.
    if (slot.readable && slot.files.length === 0) return null;
  }

  return {
    path: slot.path,
    count: slot.files.length,
    files: slot.files.slice(0, MAX_PENDING_FILES),
    readable: slot.readable,
    // Over every path rather than the listed ones: an unmerged file past
    // `MAX_PENDING_FILES` is still in what a Commit would stage. Not under a
    // rebase, whose own stop leaves unmerged paths and is ended another way.
    merging:
      !slot.operation && (slot.mergeInProgress || slot.files.some((f) => isUnmerged(f.code))),
    operation: slot.operation,
    suggestedMessage: taskSubject(run),
  };
}

/** Where `landVerifyCommand` may run, or why there is nowhere to run it. */
export type VerifyTree =
  | { ok: true; path: string }
  | { ok: false; reason: string };

/**
 * The tree `landVerifyCommand` has to run in, or why there is not one.
 *
 * The run's **own** checkout, and this is a named decision rather than a path
 * expression because the first version of the gate passed
 * `state.checkout.path` — the operator's tree, which `landRefusal` has already
 * required to be clean and standing on the *target*. A check run there tests
 * the branch the work is about to be merged into and never sees the work at
 * all, so it passes or fails identically whatever the agent wrote. Nothing
 * about that is visible from either side: a gate configured as `/bin/false`
 * still refuses and one configured as `/bin/true` still allows, which is why
 * the live evidence that the gate "worked" could not have caught it.
 *
 * A **fresh** worktree is deliberately not cut when the slot is gone, and that
 * is the same reasoning `resolveConflicts` records above when it hands a
 * temporary checkout `resolveAllowedTools: []` — a slot cut from bare git has no
 * `node_modules`, no `.venv` and no build output, so `npm test` there fails for
 * a reason that is not the work. A gate reporting a missing dependency tree as
 * "your branch is bad" would be worse than no gate, because an operator would
 * believe it.
 *
 * So: the slot while it still holds this run's branch, and otherwise a refusal
 * naming what is missing. Refusing is what the field asks for — `landVerdict`
 * already treats a command that could not be parsed as a failure rather than a
 * pass, for the same reason. A slot a later run has taken over is the one
 * refusal the callers do not stop at: `verifyRunBranch` switches it back to the
 * run's branch when it can, and this sentence is what it continues when it
 * cannot, so an operator is not left to work out why a branch that landed
 * yesterday will not land today.
 *
 * Pure, and separated from the slot read for the reason `landRefusal` and
 * `commitRefusal` are: it is the half that decides *what gets checked*, and it
 * fails silently. A version answering the operator's checkout would pass every
 * test a subprocess-driven one could write, because the command it runs there
 * exits 0 or 1 on its own terms either way.
 */
export function verifyTreeVerdict(s: {
  /** The checkout recorded for this run, or null when it never had one. */
  slotPath: string | null;
  /** The branch that checkout holds **now** — a slot is reused by later runs. */
  checkedOutBranch: string | null;
  /** The branch recorded for this run. */
  runBranch: string | null;
  /** That checkout is part-way through a rebase or bisect of `runBranch`. */
  operation: BranchInOperation["operation"] | null;
  /** That checkout is there and on no branch. See `SlotState`. */
  detached: boolean;
  /**
   * Uncommitted paths in that checkout, or null when its status could not be
   * read — which is not the same as clean.
   */
  uncommitted: readonly string[] | null;
  /**
   * Whose command it is. Land's sentences when absent — Deliver's too, which
   * has always been handed them. See `verifyRefusalEnd`.
   */
  asker?: VerifyAsker;
}): VerifyTree {
  const asker = s.asker ?? "land";
  const exitEnd = (rest: string) => verifyRefusalEnd(asker, () => rest);
  const carries = asker === "review" ? "would be handed on" : "the land would carry";
  if (!s.slotPath) {
    return {
      ok: false,
      reason:
        "A verify command is configured, but this run has no checkout of its " +
        "own to run it in, so nothing here can tell whether its branch is " +
        "good." +
        exitEnd("Nothing was landed. Clear the command in Settings to land without a check."),
    };
  }
  // Ahead of the comparison below, which it fails only because the operation
  // detached HEAD: nobody took the checkout over, and the way out is there.
  if (s.operation) {
    return {
      ok: false,
      reason:
        `A verify command is configured, but ${s.slotPath} is part-way through a ` +
        `${s.operation} of ${s.runBranch ?? "this run's branch"}, which leaves it on no ` +
        `branch, so there is nothing there to run the check against.` +
        exitEnd(
          `Nothing was landed. Run \`${OPERATION_ENDED_BY[s.operation]}\` there, or ` +
            "finish it, and land again.",
        ),
    };
  }
  // Nor a plain `git checkout <commit>`, which detaches it the same way with
  // nothing in progress: the checkout is standing there, and it need not hold
  // the commits the land would carry.
  if (s.detached) {
    const branch = s.runBranch ?? "this run's branch";
    return {
      ok: false,
      reason:
        `A verify command is configured, but ${s.slotPath} is on a detached HEAD rather than on ` +
        `${branch}, so what is there need not be what ${carries}.` +
        exitEnd(`Nothing was landed. Switch it back to ${branch} there and land again.`),
    };
  }
  if (!s.runBranch || s.checkedOutBranch !== s.runBranch) {
    return {
      ok: false,
      reason:
        `A verify command is configured, but ${s.slotPath} no longer holds ` +
        `${s.runBranch ?? "this run's branch"} — a later run has taken that ` +
        `checkout over, so there is nowhere to run the check against this ` +
        `work.` +
        exitEnd("Nothing was landed. Clear the command in Settings to land without a check."),
    };
  }
  // The command runs against the files on disk and the land carries only the
  // commits, so with anything uncommitted the tree checked is not the tree
  // landed — and it can pass *because of* the difference, an agent's fix to a
  // failing test that never got committed being the ordinary case.
  // `landRefusal` does not catch this: it refuses on uncommitted paths only
  // when there are no commits at all.
  if (s.uncommitted === null) {
    return {
      ok: false,
      reason:
        `A verify command is configured, but git could not read the status of ` +
        `${s.slotPath}, so there is no telling whether the check would run ` +
        `against ${s.runBranch}'s commits or against edits that are not on it.` +
        exitEnd("Nothing was landed. Check that checkout by hand."),
    };
  }
  if (s.uncommitted.length > 0) {
    const n = s.uncommitted.length;
    const named = s.uncommitted.slice(0, 5).join(", ");
    return {
      ok: false,
      reason:
        `A verify command is configured, but ${n} path(s) in ${s.slotPath} are ` +
        `not committed to ${s.runBranch}: ${named}${n > 5 ? `, and ${n - 5} more` : ""}. ` +
        (asker === "review"
          ? "The check would run against them and only the commits would be handed on."
          : `The check would run against them and the land would carry only the ` +
            `commits, so nothing was landed. Commit them first — "Commit ${n}" under ` +
            `"Uncommitted in the checkout" on this card — or discard them.`),
    };
  }
  return { ok: true, path: s.slotPath };
}

/** `verifyTreeVerdict` against a slot already read. */
export function verifyTreeIn(run: RunRow, slot: SlotState, asker?: VerifyAsker): VerifyTree {
  return verifyTreeVerdict({
    slotPath: slot.path,
    checkedOutBranch: slot.checkedOutBranch,
    runBranch: run.worktree_branch,
    operation: slot.operation,
    detached: slot.detached,
    uncommitted: slot.readable ? slot.files.map((f) => f.path) : null,
    asker,
  });
}

/** A checkout a later run reused, as the card says Land and Deliver will treat it. */
export interface VerifySwitch {
  /** The checkout recorded for this run. */
  path: string;
  /** The branch it holds instead, which it is put back on afterwards. */
  holds: string;
}

/**
 * What the verify gate says before a press: why it would refuse without running
 * anything, or the checkout it would switch, or neither.
 */
interface VerifyGate {
  refusal: string | null;
  switches: VerifySwitch | null;
}

const NO_GATE_REFUSAL: VerifyGate = { refusal: null, switches: null };

/**
 * `landState`'s reading of the verify gate: the refusals that need no command
 * run, for the card to say before Land is pressed — nothing at all with no
 * command configured.
 *
 * `landRun` and `deliverRun` ask `verifyRunBranch` of a fresh read before the
 * command runs; this is the same verdict off the read the card's poll already
 * makes. A slot a later run reused is not refused here when the press would
 * switch it, and then the card says so (`switches`): refusing it at every poll
 * and switching it at the press were two answers to one question. When the
 * switch is not possible the refusal is the one the press would give, in the
 * words it would use. That costs the poll a few more git reads, but only for a
 * slot standing on another branch; every other slot is answered from the read
 * `landState` had already made.
 */
async function verifyGateOf(run: RunRow, slot: SlotState): Promise<VerifyGate> {
  if (!verifyCommandOf(run).trim()) return NO_GATE_REFUSAL;
  const tree = verifyTreeIn(run, slot);
  if (tree.ok) return NO_GATE_REFUSAL;
  const taken = takenOverBy(run, slot);
  if (!taken) return { refusal: tree.reason, switches: null };
  const why = await switchRefusal(taken);
  if (why) return { refusal: unswitchedReason(taken, why, "land"), switches: null };
  return { refusal: null, switches: { path: taken.path, holds: taken.holds } };
}

/** The checkout a run was recorded in, standing on another run's branch. */
export interface TakenOverSlot {
  path: string;
  /** The run's own branch, which the slot no longer holds. */
  branch: string;
  /** The branch it holds instead. */
  holds: string;
  /**
   * `verifyTreeVerdict`'s sentence for it, in a review block's words: every
   * refusal about the switch continues it, and an exit adds its own ending.
   */
  reason: string;
}

/**
 * The slot, when it is there and standing on a branch that is not this run's —
 * the case `verifyTreeVerdict` words as "a later run has taken that checkout
 * over" — or null for every other reason it is no use: gone, unreadable, mid
 * rebase, detached (a later run's included, which has no branch to put back),
 * or holding the run's own branch.
 *
 * Whether it is clean is not known from here: `slotState` reads the status of a
 * slot only once it holds the run's own branch.
 */
export function takenOverBy(run: RunRow, slot: SlotState): TakenOverSlot | null {
  if (!slot.path || !slot.readable || slot.operation || slot.detached) return null;
  if (!run.worktree_branch || !slot.checkedOutBranch) return null;
  if (slot.checkedOutBranch === run.worktree_branch) return null;
  const verdict = verifyTreeIn(run, slot, "review");
  // A slot standing on another branch is never a pass, so this is the case.
  if (verdict.ok) return null;
  return {
    path: slot.path,
    branch: run.worktree_branch,
    holds: slot.checkedOutBranch,
    reason: verdict.reason,
  };
}

/** Why `slotHolder` keeps a slot from being switched, in `unswitchedReason`'s clause. */
export const HELD_WHY = {
  check: "another verify command is running in it",
  run: "a run is working in it",
} as const;

/**
 * Why a door that writes to or removes `slot` has to wait, or null when no
 * verify command is running in it.
 *
 * `holdSlot` and `borrowSlot` keep other checks, runs and continuations out of
 * the slot; this is the same exclusion asked from the doors that do not go
 * through them. A command's tree is the branch's only while nothing else writes
 * to it, and a slot switched for a check is a later run's checkout, which no
 * press on this run's branch owns. `doing` says what the press would have done
 * to it and `left` what that leaves undone.
 */
export function checkHoldsSlot(slot: string, branch: string, doing: string, left: string): string | null {
  if (slotHolder(slot) !== "check") return null;
  const name = path.basename(slot);
  const where = isSlotBorrowed(slot)
    ? `A verify command has switched ${name}, a later run's checkout, to ${branch} for its check`
    : `A verify command is running its check in ${name}, where ${branch} is checked out`;
  return `${where}, so ${doing}. ${left} Try again once the check has finished.`;
}

/**
 * The refusal when the switch cannot be made: the original sentence, then why
 * nothing was switched, then what it meant for the exit that asked.
 */
export function unswitchedReason(
  taken: TakenOverSlot,
  why: string,
  asker: VerifyAsker,
): string {
  return (
    `${taken.reason} It was not switched back to ${taken.branch} for the check, because ${why}.` +
    verifyRefusalEnd(asker, (exit) => {
      const verb = exit === "land" ? "land" : "deliver";
      return (
        `Nothing was ${EXIT_WORDS[exit].done}. Try again once that checkout is free, ` +
        `or clear the command in Settings to ${verb} without a check.`
      );
    })
  );
}

/**
 * Why a slot a later run reused cannot be switched to this run's branch just
 * now, or null when it can — for the card, which must not claim the slot to
 * find out. `verifyOnSwitchedSlot` asks the same things under the hold.
 */
async function switchRefusal(taken: TakenOverSlot): Promise<string | null> {
  const holder = slotHolder(taken.path);
  if (holder) return HELD_WHY[holder];
  return switchBlocker(taken);
}

/**
 * What the later run left in the slot that makes a switch unsafe, or null.
 *
 * The last read is the one `git status` cannot make: a file the slot holds that
 * git ignores, at a path the run's branch tracks. The slot reads clean over it,
 * and `runOnSwitchedBranch`'s `checkout` refuses it, so the card and the press
 * would otherwise give two answers: the card offering the switch and the press
 * refusing it. The press asks this function too, before it runs a checkout, so
 * both say it in `git would not switch it`'s words.
 */
export async function switchBlocker(taken: TakenOverSlot): Promise<string | null> {
  const { path: slot, branch, holds } = taken;
  const [status, merging, exists, elsewhere] = await Promise.all([
    git(slot, ["status", "--porcelain", "-z"], { ...NO_CLOCK, trim: false }),
    mergeHeadIn(slot),
    git(slot, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], NO_CLOCK),
    worktreeHolding(slot, branch),
  ]);
  if (!status.ok || merging === null) return `git could not read what ${holds} left in it`;
  const files = parseStatusZ(status.stdout);
  if (files.length > 0) {
    const named = files.slice(0, 5).map((f) => f.path).join(", ");
    const more = files.length > 5 ? `, and ${files.length - 5} more` : "";
    return `it holds ${files.length} uncommitted path(s) from ${holds}: ${named}${more}`;
  }
  if (merging) return `it has a merge open on ${holds}`;
  if (!exists.ok) return `${branch} no longer exists`;
  // This slot holds `holds`, so a worktree holding `branch` is another one:
  // two runs whose checkouts were swapped, or a continuation that attached the
  // branch to a slot of its own. git refuses the switch either way, and the
  // card would have drawn Land over it.
  if (elsewhere) return `${branch} is checked out in ${elsewhere}`;

  // Plumbing, so no diff driver and no rename detection, `mergePastSquash`'s
  // reason: a renamed file's new path is a path the slot may already hold. The
  // slot reads clean, so anything on the disk at one of these paths is a file
  // git ignores, which is exactly what a switch must not replace.
  const added = await git(
    slot,
    ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=A", "HEAD", `refs/heads/${branch}`],
    { ...NO_CLOCK, trim: false },
  );
  if (!added.ok) {
    return `git could not read which files ${branch} would add to it: ${gitFailureLine(added.stderr) || "unknown error"}`;
  }
  const inTheWay = untrackedAt(slot, added.stdout.split("\0").filter((file) => file !== ""));
  if (inTheWay.length > 0) return `git would not switch it: ${inTheWayLine(CHECKOUT_OVERWRITES, inTheWay)}`;
  return null;
}

/**
 * git's own first line for a `checkout` over files it does not track, which
 * `switchBlocker` says in place of running one so that the card's sentence and
 * the press's are the same string.
 */
const CHECKOUT_OVERWRITES =
  "error: The following untracked working tree files would be overwritten by checkout:";

/** `first`, git's line for the refusal, then the paths in the way, as many as `DIRT_NAMED`. */
export function inTheWayLine(first: string, inTheWay: readonly string[]): string {
  const rest = inTheWay.length - DIRT_NAMED;
  return (
    `${first.replace(/:$/, "")}: ${inTheWay.slice(0, DIRT_NAMED).join(", ")}` +
    `${rest > 0 ? ` and ${rest} more` : ""} — ignored, most likely`
  );
}

/**
 * Which checkout holds each branch, for every worktree this repository has.
 *
 * One call rather than one per branch: the inventory asks this of every row it
 * lists, and `worktree list` already answers for all of them at once.
 */
async function worktreeBranches(repoRoot: string): Promise<Map<string, string>> {
  return (await worktreeListing(repoRoot)).held;
}

/**
 * `worktreeBranches`, and the checkouts that name no branch at all.
 *
 * A rebase or bisect detaches the checkout it stops in, so it never appears in
 * `held`. The inventory needs the detached ones as well, to know which slots
 * are worth asking what they are part-way through.
 */
export async function worktreeListing(
  repoRoot: string,
): Promise<{ held: Map<string, string>; detached: Set<string> }> {
  const held = new Map<string, string>();
  const detached = new Set<string>();
  const list = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!list.ok) return { held, detached };

  let current: string | null = null;
  for (const line of list.stdout.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/") && current) {
      held.set(line.slice("branch refs/heads/".length), current);
    } else if (line === "detached" && current) detached.add(current);
  }
  return { held, detached };
}

/** The worktree with this branch checked out, if any is still registered. */
export async function worktreeHolding(
  repoRoot: string,
  branch: string,
): Promise<string | null> {
  return (await worktreeBranches(repoRoot)).get(branch) ?? null;
}

/** A checkout stopped part-way through an operation it will finish on a branch. */
export interface BranchInOperation {
  checkout: string;
  operation: "rebase" | "bisect";
}

/**
 * Where each operation keeps the name of the branch it will return to, inside
 * one checkout's own git directory. `head-name` holds the full ref and
 * `BISECT_START` the short name; git's own `get_branch` strips the prefix off
 * either, and so does the comparison below.
 */
export const BRANCH_IN_OPERATION: ReadonlyArray<readonly [string, BranchInOperation["operation"]]> = [
  ["rebase-merge/head-name", "rebase"],
  ["rebase-apply/head-name", "rebase"],
  ["BISECT_START", "bisect"],
];

/**
 * The operation one checkout's git directory is part-way through on this
 * branch, or null. Throws on anything but absence, for `worktreeMidOperation`'s
 * reason.
 */
export function operationOn(gitDir: string, branch: string): BranchInOperation["operation"] | null {
  for (const [file, operation] of BRANCH_IN_OPERATION) {
    const named = readIfPresent(() => fs.readFileSync(path.join(gitDir, file), "utf8"));
    if (named?.trim().replace(/^refs\/heads\//, "") === branch) return operation;
  }
  return null;
}

/**
 * `worktreeMidOperation`'s reading of one checkout, for the doors that start
 * from the run's own slot rather than from the registry.
 */
export async function slotMidOperation(
  dir: string,
  branch: string,
): Promise<{ ok: true; operation: BranchInOperation["operation"] | null } | { ok: false }> {
  const gitDir = await git(dir, ["rev-parse", "--absolute-git-dir"], NO_CLOCK);
  if (!gitDir.ok) return { ok: false };
  try {
    return { ok: true, operation: operationOn(gitDir.stdout, branch) };
  } catch {
    return { ok: false };
  }
}

/** `read()`, or null when what it reads does not exist. Anything else throws. */
export function readIfPresent<T>(read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The remote Deliver pushes to, and so the one whose tracking refs it measures from. */
export const DELIVER_REMOTE = "origin";
