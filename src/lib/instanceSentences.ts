/**
 * The sentences the instance page says about what a block decided and what its
 * checks found, as pure functions of the DTO.
 *
 * Imports types only: `workflowReading.ts` opens the database, and this is read
 * by a client page.
 */
import type { ReviewItemDTO, WorkflowInstanceBlockDTO } from "./apiTypes";

type EmissionFields = Pick<
  WorkflowInstanceBlockDTO,
  "status" | "emitted" | "started" | "decided" | "setAside" | "workComplete"
>;

/**
 * What a block that settled says about the runs it decided on, or null when it
 * has nothing to say and the caller's own wording for a block that decided
 * nothing applies.
 *
 * A block that recorded set-asides or a completion and started nothing reads as
 * a decision, never as a block that failed or was stopped: `decided` alone
 * cannot tell it from a plain empty emission, so the stored decision is read.
 * Read only once the block's status is `emitted`: a restart-closed block can
 * still hold a stored decision and is a failure, not a report that the work is
 * complete.
 */
export function emissionSentence(b: EmissionFields): string | null {
  const isEmitted = b.status === "emitted";
  const asideCount = isEmitted ? (b.setAside?.length ?? 0) : 0;
  const aside = asideCount > 0 ? `set ${asideCount} task(s) aside` : null;
  if (b.started < b.emitted) {
    const base =
      b.started === 0
        ? `decided on ${b.emitted} run(s), none could be started`
        : `decided on ${b.emitted} run(s), started ${b.started}`;
    return aside === null ? base : `${base}; ${aside}`;
  }
  if (b.started > 0) {
    const base = `started ${b.started} run(s)`;
    return aside === null ? base : `${base}; ${aside}`;
  }
  if (!isEmitted) return null;
  if (b.workComplete != null) {
    const base = `reported the work complete: ${b.workComplete}`;
    return aside === null ? base : `${base} (${aside})`;
  }
  if (aside !== null) return `${aside}; nothing to start`;
  if (b.decided) return "decided there was nothing to start";
  return null;
}

/** One review item's check, as the page's line says it. */
export function checkSentence(check: NonNullable<ReviewItemDTO["check"]>): string {
  if (!check.ran) return `${check.command}: could not run — ${check.reason}`;
  return check.passed
    ? `${check.command}: passed`
    : `${check.command}: failed — ${check.reason}`;
}

export interface ReviewCheckCounts {
  /** Items a model reviewed, the denominator `reviewBlockSummary` uses. */
  total: number;
  /** Items with no check result: the check never ran, or the block was not asked to run one. */
  withoutResult: number;
  /** Items whose diff touched files outside the slice's list. */
  outsideSlice: number;
}

/**
 * The block-level counts that stand in for holding a branch on a check that did
 * not run: the reviewer still sees the branch, and the operator sees how many
 * went through unchecked or wandered outside their slice.
 */
export function reviewCheckCounts(items: ReviewItemDTO[]): ReviewCheckCounts {
  // Only a branch a model reviewed counts, as in `reviewBlockSummary`: one still
  // waiting for its review, or set aside before any, has no check to be missing.
  const reviewed = items.filter((i) => i.reviewId !== null);
  return {
    total: reviewed.length,
    withoutResult: reviewed.filter((i) => !i.check || !i.check.ran).length,
    outsideSlice: reviewed.filter((i) => (i.outsideFiles ?? 0) > 0).length,
  };
}

/**
 * Whether the block's items carry anything the counts read: a stored check, or
 * a slice comparison, which is kept without one. A block that judges by status
 * or command stores neither and draws no counts.
 */
export function reviewBlockHasCounts(items: ReviewItemDTO[]): boolean {
  return items.some((i) => i.check != null || i.outsideFiles != null);
}
