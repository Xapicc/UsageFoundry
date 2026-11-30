import { NextResponse } from "next/server";
import type { RunReviewDTO, RunReviewListDTO } from "@/lib/apiTypes";
import { certificationRequired, preReviewState, pressReview, sendBackOffer } from "@/lib/certifyingReview";
import { getRun } from "@/lib/orchestrator";
import { listReviews, startReview } from "@/lib/review";
import { parseUnreadPaths } from "@/lib/reviewCoverage";
import { auditMutation } from "../../../../../lib/requestLog";
import { jsonMaybeGzipped } from "../../../../../lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Every review of this run, newest first, and what the card may offer after the latest. */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = getRun(id);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const reviews: RunReviewDTO[] = listReviews(id, "review").map((r) => ({
    id: r.id,
    kind: "review",
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    status: r.status,
    model: r.model,
    costUSD: r.cost_usd,
    tokens: r.tokens,
    text: r.text,
    error: r.error,
    diffFiles: r.diff_files,
    diffShown: r.diff_shown,
    truncated: r.truncated === 1,
    unread: parseUnreadPaths(r.unread_paths),
    // Both belong to a conflict resolution. This route serves reviews only,
    // and a review changes nothing by construction.
    paths: [],
    changed: null,
    verdict: r.verdict,
    checkedBy: r.checked_by === "command" ? "command" : null,
  }));
  // Asked only where there is a rejection to send back, because the offer
  // reads the branch tip with git and this route is polled while a review runs.
  const latest = reviews[0];
  const offerable =
    latest?.status === "completed" && latest.verdict === "reject" && certificationRequired(run);
  const body: RunReviewListDTO = {
    reviews,
    preReview: preReviewState(id),
    sendBack: offerable ? await sendBackOffer(id, latest.id) : null,
  };
  // Gzipped: `text` is a whole model-written review per row and nothing caps
  // how many rows a run accumulates, so this is prose that only grows.
  return jsonMaybeGzipped(req, body);
}

/**
 * Start one. Spends money, so a review started from the run page exists only
 * behind a deliberate POST. The other starters are a workflow's review block,
 * and the end of a run whose branch a local model wrote while
 * `localAutoReview` is on (`certifyingReview.ts`) — neither through this route.
 *
 * Returns as soon as the work is on its way rather than holding the connection
 * for the minutes a review takes; the row, or the pre-review state before the
 * row exists, is the handle and the page polls it. On a local model's branch
 * with a verify command set, the command runs first and the answer is
 * `checking`. Refusals are 400 with a sentence, because each one names
 * something the operator can act on.
 */
async function postHandler(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = getRun(id);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const outcome = certificationRequired(run) ? await pressReview(id) : await startReview(id);
  if (!outcome.ok) {
    return NextResponse.json({ error: outcome.reason }, { status: 400 });
  }
  return NextResponse.json("checking" in outcome ? { ok: true, checking: true } : { ok: true, id: outcome.id });
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
