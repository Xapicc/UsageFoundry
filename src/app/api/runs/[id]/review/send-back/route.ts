import { NextResponse } from "next/server";
import { sendBack } from "@/lib/certifyingReview";
import { getRun } from "@/lib/orchestrator";
import { auditMutation } from "../../../../../../lib/requestLog";
import { readJsonObject } from "../../../../../../lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Send a rejected review of a local model's branch back for a fix: a run that
 * carries the branch on, briefed with the review.
 *
 * The body names the review the card showed, so a press made against a review
 * that has since been superseded is refused rather than answered with a fix
 * for something else. Starts a run, so it is a POST of its own, beside Review.
 */
async function postHandler(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!getRun(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = await readJsonObject(req);
  if (!body.ok) return body.response;
  const reviewId = body.body.reviewId;
  if (typeof reviewId !== "string" || reviewId === "") {
    return NextResponse.json(
      { error: `reviewId must name the review being sent back; got ${JSON.stringify(reviewId)}.` },
      { status: 400 },
    );
  }
  const outcome = await sendBack(id, reviewId);
  if (!outcome.ok) return NextResponse.json({ error: outcome.reason }, { status: 400 });
  return NextResponse.json({ ok: true, runId: outcome.runId });
}

export const POST = auditMutation(postHandler);
