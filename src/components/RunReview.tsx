"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { RunDTO, RunReviewDTO, RunReviewListDTO } from "@/lib/apiTypes";
import { fmtDateTime, fmtUSD, pollFailureMessage } from "@/lib/format";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { unreadClause } from "@/lib/reviewCoverage";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardTitle, Empty } from "@/components/ui/Card";
import { Disclosure } from "@/components/ui/Disclosure";
import { Hint } from "@/components/ui/Hint";
import { Notice } from "@/components/ui/Notice";
import { Spinner } from "@/components/ui/Log";
import { Markdown } from "@/components/Markdown";

/**
 * An AI read of what the run changed — asked for, and automatic only for a
 * local model's branch.
 *
 * The button is the whole point everywhere else: a review is a billed Claude
 * Code invocation, and one that ran on its own would be spend nobody
 * authorised. A branch a local model wrote cannot land without one, so while
 * `localAutoReview` is on it is started when the run ends, and a rejection of
 * it can be sent back for a fix from here. Its cost is shown here and nowhere
 * else — it is deliberately absent from the run's own spend, which counts work
 * cycles.
 *
 * The renderer this used to own now lives in `Markdown.tsx`, because a work
 * cycle's own final message is rendered with it too. It gained fenced code and
 * inline markers there — a review that quotes a patch is better for it.
 */

function ReviewBody({ review }: { review: RunReviewDTO }) {
  // The land gate's own clause, so the badge cannot promise a landing Land
  // refuses. Asked of a verdict alone: a review that was not asked for one
  // recorded no coverage and gates nothing.
  const unread = review.verdict ? unreadClause(review) : null;
  return (
    <div className="border-t border-line pt-3 first:border-t-0 first:pt-0">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
        <span>{fmtDateTime(review.createdAt)}</span>
        {review.status === "running" ? (
          <Badge tone="accent">
            <Spinner /> running
          </Badge>
        ) : review.status === "failed" ? (
          <Badge tone="danger">failed</Badge>
        ) : (
          <Badge tone="ok">done</Badge>
        )}
        {/* Only a review of a local model's branch asks for one, and it is what
            opens Land — so it is drawn where the reader looks first. */}
        {review.verdict === "approve" &&
          (unread ? (
            <Badge tone="warn">approved, but not read whole</Badge>
          ) : (
            <Badge tone="ok">approved for landing</Badge>
          ))}
        {review.verdict === "reject" && <Badge tone="danger">rejected</Badge>}
        {review.verdict === "escalate" && <Badge tone="warn">needs your decision</Badge>}
        {/* A command's rejection costs nothing and no model wrote it; the
            usual "$0.00 · default model" would claim one did. */}
        <span>
          {review.checkedBy === "command"
            ? "verify command · no model asked"
            : `${fmtUSD(review.costUSD)} · ${review.model ?? "Claude Code's own default"}`}
        </span>
      </div>

      {review.truncated && (
        <Notice tone="warn" quiet>
          <strong>
            {review.diffShown} of {review.diffFiles} changed files were shown to it.
          </strong>{" "}
          {unread
            ? `It ${unread}.`
            : review.unread
              ? "It read every changed line of the rest."
              : "The rest were named only."}
        </Notice>
      )}

      {review.status === "failed" && <Notice tone="danger">{review.error}</Notice>}
      {review.status === "running" && (
        <div aria-live="polite">
          <Empty>Reading the diff — this takes a minute or two.</Empty>
        </div>
      )}
      {review.text && <Markdown text={review.text} />}
    </div>
  );
}

export function RunReview({ run }: { run: RunDTO }) {
  const [reviews, setReviews] = useState<RunReviewDTO[] | null>(null);
  const [preReview, setPreReview] = useState<RunReviewListDTO["preReview"]>({
    checking: false,
    error: null,
  });
  const [sendBackOffer, setSendBackOffer] = useState<RunReviewListDTO["sendBack"]>(null);
  const [sending, setSending] = useState(false);
  const [sentRun, setSentRun] = useState<string | null>(null);
  // Beside its own button rather than in the card's alert at the top: the
  // press is at the bottom of a long review, and a refusal drawn up there
  // reads as nothing having happened.
  const [sendBackError, setSendBackError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  /** Which read is allowed to write; see `load`. */
  const loadRequest = useRef(0);

  // The land card's failure, in a card that spends money the same way: this
  // poll only runs while a review is in flight, so a read dropped on the floor
  // left "Reading the diff" on screen after the review had finished or failed.
  //
  // Only the newest read may write. Start is disabled while the poll runs, but
  // not while the mount read is out, and that read's answer landing after the
  // one `start` asks for would draw no review in flight — and with none in
  // flight no poll starts, so nothing would ever correct it.
  const load = useCallback(async () => {
    const ticket = ++loadRequest.current;
    const res = await jsonRequest<RunReviewListDTO>(`/api/runs/${run.id}/review`);
    if (ticket !== loadRequest.current) return;
    if (!res.ok) {
      setReadError(pollFailureMessage(res.status, res.error));
      return;
    }
    setReviews(res.data.reviews);
    setPreReview(res.data.preReview);
    setSendBackOffer(res.data.sendBack);
    setReadError(null);
  }, [run.id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Only while one is in flight — a finished run's page otherwise does no work.
  // The verify command ahead of a review counts: no row exists yet to poll on.
  const running = (reviews?.some((r) => r.status === "running") ?? false) || preReview.checking;
  useEffect(() => {
    if (!running) return;
    return startPoll(load, 3000);
  }, [running, load]);

  async function start() {
    setStarting(true);
    setError(null);
    try {
      const res = await jsonRequest(`/api/runs/${run.id}/review`, {
        method: "POST",
      });
      if (!res.ok) setError(actionFailureMessage(res, "Could not start a review."));
      await load();
    } finally {
      setStarting(false);
    }
  }

  async function sendBack(reviewId: string) {
    setSending(true);
    setSendBackError(null);
    try {
      const res = await jsonRequest<{ runId: string }>(`/api/runs/${run.id}/review/send-back`, {
        method: "POST",
        body: { reviewId },
      });
      if (res.ok) setSentRun(res.data.runId);
      else setSendBackError(actionFailureMessage(res, "Could not send it back."));
      await load();
    } finally {
      setSending(false);
    }
  }

  const latest = reviews?.[0];
  const earlier = reviews?.slice(1) ?? [];

  return (
    // Never the lead: a review is optional, billed, and only exists because
    // somebody pressed the button.
    <Card emphasis="quiet">
      <CardTitle>
        Review
        <Button
          className="ml-auto transition-colors duration-150"
          onClick={start}
          disabled={starting || running}
          variant="secondary"
        >
          {/* `starting` first and said aloud: the press blocks until the child
              is spawned and the row exists, and until then the card has no
              in-flight review to draw — a disabled button still reading
              "Review again" over the last one is how a fourteen-second start
              reads as a dead one. */}
          {starting
            ? "Starting…"
            : preReview.checking
              ? "Checking…"
              : running
                ? "Reviewing…"
                : reviews?.length
                  ? "Review again"
                  : "Review this run"}
        </Button>
      </CardTitle>

      <div role="alert">
        {readError && <Notice tone="danger">{readError}</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}
        {preReview.error && <Notice tone="danger">{preReview.error}</Notice>}
      </div>

      {/* Beside the button whether or not a review already exists: "Review
          again" spends exactly as much as the first one did. */}
      <Hint>
        Each press is billed and spends against the same 5-hour window as your
        runs
      </Hint>

      {preReview.checking && (
        <div aria-live="polite">
          <Empty>Running the verify command before the review.</Empty>
        </div>
      )}

      {!latest && !preReview.checking && <Empty>No review yet.</Empty>}

      {latest && <ReviewBody review={latest} />}

      {latest && sendBackOffer && (
        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line pt-3">
          <Button
            variant="secondary"
            onClick={() => void sendBack(latest.id)}
            disabled={sending || sendBackOffer.refusal !== null}
          >
            {sending ? "Sending…" : "Send back"}
          </Button>
          <Hint>
            {sendBackOffer.refusal ??
              `Fix round ${sendBackOffer.round} of ${sendBackOffer.maxRounds}: a new run on this branch, briefed with this review`}
          </Hint>
        </div>
      )}

      {sendBackError && (
        <div role="alert">
          <Notice tone="danger">{sendBackError}</Notice>
        </div>
      )}

      {sentRun && (
        <Notice tone="info" quiet>
          Fix run <Link href={`/runs/${sentRun}`}>{sentRun.slice(0, 8)}</Link> carries this branch on.
        </Notice>
      )}

      {earlier.length > 0 && (
        // The kit's fold, for the touch target this call site did not carry.
        // The count stays in the summary's own words — see `RunOutput`.
        <Disclosure
          className="mt-4 border-t border-line pt-3"
          summary={`${earlier.length} earlier review${earlier.length === 1 ? "" : "s"}`}
          summaryClassName="text-xs font-semibold text-ink-muted"
        >
          <div className="mt-3 flex flex-col gap-3">
            {earlier.map((r) => (
              <ReviewBody key={r.id} review={r} />
            ))}
          </div>
        </Disclosure>
      )}
    </Card>
  );
}
