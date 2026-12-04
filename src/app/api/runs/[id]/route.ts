import { NextResponse } from "next/server";
import {
  dependenciesOf,
  describeFolder,
  getRun,
  haltedWorkflowOf,
  isRunning,
  queueBlockerOf,
  queuePosition,
  stopRun,
} from "@/lib/orchestrator";
import { telemetryForRun } from "@/lib/otlp";
import { contextOccupancy } from "@/lib/contextSamples";
import { runAgentDTO } from "@/lib/agents";
import { tasksLinkedToRun } from "@/lib/tasks";
import { workflowOriginOf } from "@/lib/workflows";
import { gitDirOf } from "@/lib/gitDirWatch";
import { normalizePolicy } from "@/lib/budget";
import { auditMutation } from "../../../../lib/requestLog";
import { readReceipts } from "../../../../lib/stacks";
import { stackRequestDTOs, stackRequestsOfRun } from "../../../../lib/stackRequests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * One run's row, and nothing that belongs to its log.
 *
 * The run page polls this every three seconds for as long as the tab is open,
 * and what it reads is the row: status, spend, guards, telemetry. The log
 * arrives over `/api/runs/[id]/stream`, which is the one place that bounds a
 * history — it replays under both a row cap and a byte budget and says what it
 * dropped.
 *
 * This route used to ship up to 500 events beside the row under a comment
 * warning that doing so would be pure waste, and nothing read them: the page's
 * own response type names `run`, `telemetry` and `error`, and `setEvents` is
 * fed solely by the EventSource. Measured on the live container before they
 * went — 582,469 bytes of a 591,574-byte response, repeated 20 times a minute
 * per open tab.
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = getRun(id);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { mountId, mountLabel, relPath } = describeFolder(run.folder);

  // Normalised on read: rows created before enforcement modes existed have no
  // `enforcement` or `continueAfterDone` key, and the DTO would otherwise say
  // they do. One place to default them, rather than every client defaulting
  // them and one client forgetting.
  const rawBudget = JSON.parse(run.budget) as Record<string, unknown>;

  // Only while the run waits, and only what it waits on: the card is the one
  // reader, and a request this run asked for and was answered on is in its log.
  const stackRequests =
    run.status === "waiting-for-stack"
      ? await stackRequestDTOs(
          stackRequestsOfRun(id).filter((request) =>
            request.runs.some((attached) => attached.runId === id && attached.releasedAt === null),
          ),
          readReceipts().receipts,
        )
      : undefined;

  // The two git-directory columns go out as one parsed field: the baseline is
  // only ever compared against, and the page needs when and where it was read.
  //
  // `second_guess_prompt` stays here: it is the loop's own held prompt for the
  // run's next cycle, and no reader on any page draws it. `second_guess` beside
  // it does go out — one bit, and the page's cycle figures add it into the cap.
  const {
    git_dir_baseline: _gitDirBaseline,
    git_dir_report: _gitDirReport,
    second_guess_prompt: _secondGuessPrompt,
    ...row
  } = run;

  return NextResponse.json({
    run: {
      ...row,
      gitDir: gitDirOf(run),
      budget: {
        ...normalizePolicy(rawBudget),
        permissionMode: rawBudget.permissionMode,
      },
      // The whole definition is on the row, including the agent's own system
      // prompt; the page needs the name and the description and this route is
      // polled while the run is live. The only reader left — the runs list
      // stopped shipping `agent` at all, since nothing on it draws one.
      agent: runAgentDTO(run.agent),
      mountId,
      mountLabel,
      relPath,
      dependsOn: dependenciesOf([id]).get(id) ?? [],
      queuePosition: run.status === "queued" ? queuePosition(id) : undefined,
      // What it is *actually* waiting for. `queuePosition` alone cannot say: it
      // counts folder overlaps, so a run the concurrency cap is holding has 0
      // and reads as next in line for a folder nothing is using.
      queueBlocker: run.status === "queued" ? queueBlockerOf(id) : undefined,
      // What `reopenRun` will refuse this run for, sent so the page can decline
      // to offer the button rather than let the operator find out by pressing it.
      haltedWorkflow: haltedWorkflowOf(id),
      // The press of Run and the block this run was made for, so the origin
      // line can link back to the instance page. Provenance beside `origin` and
      // never authority; on the run's own page only, because the list would pay
      // a join a row for a link it does not draw.
      workflowOrigin: workflowOriginOf(id),
      // What this run was started for, if anything wrote it down. Provenance
      // beside `origin` and never authority: nothing on the run's loop reads it,
      // and the run reaching a terminal status does not close what is named here —
      // a run can complete without having done the thing, so the board keeps
      // deciding its own status. Resolved rather than sent as an id, for
      // `agent`'s reason: a task deleted since must read as a deletion rather
      // than as a link to nothing. On the run's own page only — the runs list
      // draws no link and would pay a query a row for one.
      tasks: tasksLinkedToRun(id),
      stackRequests,
    },
    running: isRunning(id),
    // Reported alongside spent_usd, never merged into it. The two are
    // independent measurements of the same run and disagreeing is
    // informative — telemetry counts requests the CLI's `result` event
    // never got to report.
    telemetry: telemetryForRun(id),
    // How full this run's context has been, on the poll the page already runs
    // rather than an endpoint of its own — this is the row's own state and it
    // arrives with the rest of it. One indexed read bounded by
    // `CONTEXT_SERIES_MAX_POINTS`, and undefined for a run with no samples, so
    // nothing is added to the payload of a run that predates the series or
    // never went live. **Not spend, and never summed with anything above.**
    context: contextOccupancy(id),
  });
}

async function deleteHandler(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = getRun(id);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // "cancelled" is a success, not a fallback: between work cycles there is no
  // child to signal and the loop stops on its own at the next check.
  const outcome = stopRun(id);
  return NextResponse.json({ ok: outcome !== "not-active", outcome });
}

/** Wrapped so the request that changed something is on the audit log. */
export const DELETE = auditMutation(deleteHandler);
