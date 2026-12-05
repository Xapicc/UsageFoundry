import { NextResponse } from "next/server";
// Relative, not "@/…" — see the note in the login route.
import {
  commitPending,
  deleteBranch,
  deliveryState,
  landRun,
  landState,
  purgeBranch,
  resolutionChange,
  resolutionHolds,
  resolveConflicts,
  type LandStrategy,
} from "../../../../../lib/land";
import { optionalStringField, readJsonObject } from "../../../../../lib/http";
import { latestAssist, reviewPaths } from "../../../../../lib/review";
import { getRun } from "../../../../../lib/orchestrator";
import { getSettings } from "../../../../../lib/settings";
import { auditMutation } from "../../../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * What would happen if this branch were landed.
 *
 * A GET that writes nothing to any working tree: the merge is tried in memory
 * with `merge-tree`, so the answer — fast-forward, clean, or a list of
 * conflicting files — is honest *before* the operator decides anything, and
 * finding it out costs them nothing.
 */
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = getRun(id);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // The latest resolution travels with the state so the card polls one route.
  // Its diff is read only once it has one: the card polls this route every few
  // seconds while a resolution runs, and there is nothing to diff until it
  // commits.
  const row = latestAssist(id, "resolve");
  // One reading, handed to both: `landState` is several git children and this
  // route is polled while a resolution runs.
  const state = await landState(id);
  return NextResponse.json({
    state,
    defaultStrategy: getSettings().landStrategy,
    // The other exit, decided here rather than at the press for the reason
    // `deliveryState` gives: every refusal it can return is one the press would
    // give, so the card can say it instead of offering a button whose whole
    // answer is that sentence.
    delivery: await deliveryState(id, state),
    // Apart from `resolution`, which is this run's own: a resolution started on
    // another link of its chain has its merge open in the checkout this card's
    // Purge would remove and its Commit would stage.
    branchResolving: resolutionHolds(run),
    resolution: row
      ? {
          id: row.id,
          kind: row.kind,
          createdAt: row.created_at,
          finishedAt: row.finished_at,
          status: row.status,
          model: row.model,
          costUSD: row.cost_usd,
          tokens: row.tokens,
          text: row.text,
          error: row.error,
          diffFiles: row.diff_files,
          diffShown: row.diff_shown,
          truncated: row.truncated === 1,
          unread: null,
          paths: reviewPaths(row),
          changed: await resolutionChange(row),
          verdict: row.verdict,
        }
      : null,
  });
}

/**
 * Land the branch, commit what an agent left in its checkout, or get rid of it.
 *
 * The branch is never taken from the request — only the run id is, and the
 * branch is read off that row. A body that could name a branch would be a way
 * to ask this app to merge or delete something it never created. `purge` does
 * carry a branch name, and it is a *confirmation*: it has to equal the one on
 * the row or nothing happens, which is the opposite of naming a target.
 *
 * Refusals are 400 with a sentence naming what to change, matching `reopen`.
 * The check runs again inside `landRun` from a fresh read: the page the
 * operator pressed the button on may have been open for an hour.
 */
async function postHandler(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!getRun(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;
  const action = String(body.action ?? "land");

  if (action === "delete") {
    const outcome = await deleteBranch(id);
    return outcome.ok
      ? NextResponse.json({ ok: true, message: outcome.message })
      : NextResponse.json({ error: outcome.reason }, { status: 400 });
  }

  if (action === "purge") {
    const outcome = await purgeBranch(id, String(body.confirmBranch ?? ""));
    return outcome.ok
      ? NextResponse.json({ ok: true, message: outcome.message })
      : NextResponse.json({ error: outcome.reason }, { status: 400 });
  }

  if (action === "commit") {
    // Absent means "use the run's task as the subject", which `commitPending`
    // resolves. An empty string is a message the operator cleared, and it is
    // refused there rather than quietly replaced with the default.
    const outcome = await commitPending(
      id,
      body.message === undefined ? undefined : String(body.message),
    );
    return outcome.ok
      ? NextResponse.json({ ok: true, message: outcome.message })
      : NextResponse.json({ error: outcome.reason }, { status: 400 });
  }

  if (action === "resolve") {
    const outcome = await resolveConflicts(id);
    return outcome.ok
      ? NextResponse.json({ ok: true, message: outcome.message })
      : NextResponse.json({ error: outcome.reason }, { status: 400 });
  }

  if (action !== "land") {
    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  }

  // Narrowed against the two literals before it selects a git command, for the
  // same reason `permissionMode` is narrowed in `POST /api/runs`. Type-checked
  // first: `String(…)` read `["squash"]` as "squash".
  const strategyField = optionalStringField(body, "strategy");
  if (!strategyField.ok) {
    return NextResponse.json({ error: strategyField.error }, { status: 400 });
  }
  const raw = strategyField.value ?? getSettings().landStrategy;
  if (raw !== "merge" && raw !== "squash") {
    return NextResponse.json({ error: `Unknown strategy: ${raw}` }, { status: 400 });
  }

  const outcome = await landRun(id, raw as LandStrategy);
  return outcome.ok
    ? NextResponse.json({ ok: true, message: outcome.message })
    : NextResponse.json(
        { error: outcome.reason, conflicts: outcome.conflicts ?? [] },
        { status: 400 },
      );
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
