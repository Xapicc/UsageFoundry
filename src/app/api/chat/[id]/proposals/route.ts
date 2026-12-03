import { NextResponse } from "next/server";
// Relative, not "@/…", so `jsonObjectBody.test.ts` can load this handler —
// `../route.ts` gives the reason.
import type { GuardSnapshots } from "../../../../../lib/budget";
import { codexGuardSnapshot } from "../../../../../lib/codexAccount";
import {
  appendMessage,
  approvalGuardWindows,
  approveRunBatch,
  approveTemplateEditProposal,
  decisionNote,
  localModelRefusal,
  getChat,
  getProposal,
  pendingProposals,
  rejectProposal,
  type DecisionTally,
} from "../../../../../lib/chat";
import {
  approveWorkflowProposal,
  approveWorkflowRunProposal,
  workflowRunGuardWindows,
} from "../../../../../lib/workflows";
import { approveScheduleProposal } from "../../../../../lib/schedules";
import { currentSnapshot, promoteQueued } from "../../../../../lib/orchestrator";
import { readJsonObject } from "../../../../../lib/http";
import { chatDTO } from "../../dto";
import { auditMutation } from "../../../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * The approval gate.
 *
 * This is the only route in the app that turns something a model wrote into
 * processes with write access to folders, so it is deliberately narrow: it
 * takes an explicit list of proposal ids belonging to *this* chat, and an
 * action of exactly `approve` or `reject`. There is no "approve everything from
 * now on" and no setting that would create one — the authorisation is the
 * click, and it covers the batch in front of the operator and nothing else.
 * Same reasoning `merge_queue.auto_resolve` follows in recording per row what
 * was authorised per batch.
 *
 * Approvals run in one synchronous pass with no `await` between them, because
 * `createRun`'s folder claim is only atomic within an event-loop turn — two
 * proposals for the same folder must not both decide it is free. That property
 * is load-bearing twice over now that a proposal can name another one: a
 * dependency has to point at a run that exists, and every run it can point at
 * is created in this same pass. `approveRunBatch` is where the order comes
 * from, which is why the run proposals go through it as a batch rather than one
 * at a time — the page sends what it displayed, and what it displayed is
 * creation order, not dependency order.
 *
 * A workflow proposal is the other kind and settles differently: approving one
 * **saves a workflow** and starts nothing. It is still an approval — the
 * operator is agreeing to a graph a model wrote — and the second gate, the one
 * that turns it into agents, is the press of Run on the workflow page.
 *
 * A schedule proposal is the third, and the one whose approval *does* lead to
 * agents with nobody present: it puts a workflow a person saved on a
 * recurrence, through the same `putSchedule` the schedule form uses. It claims
 * no folder and starts nothing inside this click, so like a workflow it is
 * settled after the run half and is not asked the install limit here: each
 * occurrence goes through `startWorkflow`, which is what a press of Run goes
 * through.
 *
 * A workflow-run proposal is the fourth, and beside `run` the only one whose
 * approval starts agents inside this click: it presses Run on a workflow a
 * person saved, with the text the chat wrote for the inputs that workflow
 * declares. `startWorkflow` claims folders exactly as `createRun` does, so it
 * is settled in the same synchronous turn, after the run batch, and the
 * readings it is judged against are fetched before that turn begins. A
 * refusal from `startWorkflow` leaves the card waiting rather than failing
 * it, and `approveWorkflowRunProposal` has why.
 *
 * A template-edit proposal is the fifth: approving one rewrites a saved
 * template's name, prompt and model to the text the card froze, and only
 * while the template still reads as the card says it does. It claims no folder
 * and starts nothing, so it is settled with the two kinds that only save —
 * but what it saves is read live by every workflow block that names that
 * template, which is why it is a card at all.
 */
async function postHandler(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const chat = getChat(id);
  if (!chat) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;
  const action = String(body.action ?? "");
  if (action !== "approve" && action !== "reject") {
    return NextResponse.json(
      { error: `Unknown action: ${action}` },
      { status: 400 },
    );
  }

  // `ids` is required even for "approve all": the page sends what it displayed,
  // so a proposal the chat added between the render and the click is not swept
  // into an approval nobody saw. Bounded by what is pending on this chat.
  //
  // Each id once, whatever the body repeats. Everything below walks this list
  // against the cards that were pending when the click arrived, so a card
  // named twice was decided by its first mention and then handed to the same
  // function again as if still waiting — a start reported as made and, beside
  // it, as failed for being "no longer waiting".
  const wanted = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (wanted.length === 0) {
    return NextResponse.json({ error: "No proposals selected." }, { status: 400 });
  }

  // The readings a fraction guard on a proposal in this click will be judged
  // against, fetched **before** `eligible` is read and for that reason: every
  // line from there to the end of `approveRunBatch` has to stay one event-loop
  // turn, because `markProposal` does not check what it overwrites and a second
  // click on the same card that interleaved here would see it still pending and
  // then fail it over the run the first one started. Asked of `wanted` rather
  // than `targets` for the same reason, and only the windows some pending run
  // proposal needs, so the stock install — no fraction in its guards — pays for
  // no transcript scan, as at `POST /api/fleet`. A reject needs none.
  //
  // A workflow-run card adds its own: `startWorkflow` takes Claude's reading
  // as an argument whatever the workflow's guards say, and Codex's when a block
  // of the workflow needs it. Asked of the pending cards in `wanted`, for the
  // paragraph above's reason — nothing after `eligible` may await.
  const snapshots: GuardSnapshots = {};
  if (action === "approve") {
    const asked = new Set(wanted);
    const windows = [
      ...approvalGuardWindows(id, wanted),
      ...workflowRunGuardWindows(pendingProposals(id).filter((p) => asked.has(p.id))),
    ];
    if (windows.includes("claude")) snapshots.claude = await currentSnapshot();
    if (windows.includes("codex")) snapshots.codex = await codexGuardSnapshot();
    const notServed = await localModelRefusal(id, wanted);
    if (notServed) return NextResponse.json({ error: notServed }, { status: 400 });
  }

  const eligible = new Set(pendingProposals(id).map((p) => p.id));
  const targets = wanted.filter((pid) => eligible.has(pid));

  // Why an id is not actionable is two facts, not one. A proposal of this chat
  // that has since been decided is the ordinary stale-page case; an id naming
  // no proposal of this chat came from somewhere else entirely — a selection
  // carried across a chat switch — and those proposals are still waiting where
  // they were made. Calling that "already decided" is a claim about another
  // thread's proposals, written into this one.
  let decided = 0;
  let foreign = 0;
  for (const pid of wanted) {
    if (eligible.has(pid)) continue;
    if (getProposal(pid)?.chat_id === id) decided += 1;
    else foreign += 1;
  }

  // Nothing here to act on — the same refusal an empty `ids` gets above, and
  // for the same reason. A 200 with an empty `started` is indistinguishable
  // from a batch that worked: the page clears the selection on `res.ok` and
  // shows no error, so the click reads as having succeeded silently.
  if (targets.length === 0) {
    return NextResponse.json(
      {
        error: decisionNote({
          action,
          started: 0,
          rejected: 0,
          failed: [],
          saved: 0,
          scheduled: 0,
          startedWorkflows: 0,
          rewritten: [],
          waiting: [],
          decided,
          foreign,
        }),
      },
      { status: 400 },
    );
  }

  if (action === "reject") {
    let rejected = 0;
    for (const pid of targets) if (rejectProposal(pid)) rejected += 1;
    const note = decisionNote({
      action,
      started: 0,
      rejected,
      failed: [],
      saved: 0,
      scheduled: 0,
      startedWorkflows: 0,
      rewritten: [],
      waiting: [],
      decided,
      foreign,
    });
    if (note) appendMessage(id, "system", note);
    return NextResponse.json({
      started: [],
      rejected,
      failed: [],
      saved: [],
      scheduled: [],
      startedWorkflows: [],
      rewritten: [],
      waiting: [],
      chat: chatDTO(getChat(id)!),
    });
  }

  // Every half is synchronous, so the whole approval is still one event-loop
  // turn however they interleave. Runs first: a workflow or schedule proposal
  // claims no folder and takes no slot, so nothing it does can change what a
  // run proposal is admitted into. A workflow-run proposal does claim folders,
  // and it goes after the runs, so a run card and a workflow block aimed at one
  // folder in one click are settled by `createRun`'s claim in a fixed order:
  // the run is admitted and the block's run queues behind it.
  const batch = approveRunBatch(id, targets, snapshots);

  // The click refused whole, before anything was decided, by a condition that
  // will have cleared by the time the operator looks again — the install
  // limit's rolling window, another process holding the data directory, or a
  // fraction guard whose window has no reading.
  // The same 400 an empty batch gets above and for a stronger version of its
  // reason: nothing here is a verdict on a proposal, so every one of them is
  // still pending and the page must not clear the selection. Answered before
  // the workflow half rather than after it, so "nothing was decided" is true of
  // the click and not merely of its run proposals.
  if (batch.refused) {
    return NextResponse.json({ error: batch.refused }, { status: 400 });
  }

  const failed: DecisionTally["failed"] = [...batch.failed];

  // Presses of Run, straight after the run batch and before the two kinds that
  // only save. A plan refusal is a verdict on the card and joins `failed`; a
  // refusal from `startWorkflow` is not, and the card is still pending, so it
  // is reported apart as `waiting`.
  const startedWorkflows: Array<{ workflowId: string; instanceId: string; name: string }> = [];
  const waiting: DecisionTally["waiting"] = [];
  for (const pid of targets) {
    const proposal = getProposal(pid);
    if (proposal?.kind !== "workflow-run") continue;
    const res = approveWorkflowRunProposal(pid, snapshots);
    if (res.ok) {
      startedWorkflows.push({
        workflowId: res.workflowId,
        instanceId: res.instanceId,
        name: res.name,
      });
    } else if (res.stillPending) {
      waiting.push({ title: proposal.title, reason: res.reason });
    } else {
      failed.push({ title: proposal.title, reason: res.reason, kind: "workflow-run" });
    }
  }

  const saved: Array<{ workflowId: string; name: string }> = [];

  for (const pid of targets) {
    const proposal = getProposal(pid);
    if (proposal?.kind !== "workflow") continue;
    const res = approveWorkflowProposal(pid);
    if (res.ok) saved.push({ workflowId: res.workflowId, name: res.name });
    else failed.push({ title: proposal.title, reason: res.reason, kind: "workflow" });
  }

  const scheduled: Array<{ workflowId: string; name: string }> = [];
  for (const pid of targets) {
    const proposal = getProposal(pid);
    if (proposal?.kind !== "schedule") continue;
    const res = approveScheduleProposal(pid);
    if (res.ok) scheduled.push({ workflowId: res.workflowId, name: res.name });
    else failed.push({ title: proposal.title, reason: res.reason, kind: "schedule" });
  }

  const rewritten: Array<{ templateId: string; name: string }> = [];
  for (const pid of targets) {
    const proposal = getProposal(pid);
    if (proposal?.kind !== "template-edit") continue;
    const res = approveTemplateEditProposal(pid);
    if (res.ok) rewritten.push({ templateId: res.templateId, name: res.name });
    else failed.push({ title: proposal.title, reason: res.reason, kind: "template-edit" });
  }

  // Runs are admitted or queued by `createRun`; this is what starts whatever
  // the last approval made startable, exactly as `POST /api/runs` relies on.
  if (batch.started.length > 0) promoteQueued();

  // Recorded in the thread rather than only in the proposal rows, so the
  // conversation reads as what happened: the model proposed, a person decided,
  // and the decision is in the same place as the request.
  const note = decisionNote({
    action,
    started: batch.started.length,
    rejected: 0,
    failed,
    saved: saved.length,
    scheduled: scheduled.length,
    startedWorkflows: startedWorkflows.length,
    rewritten: rewritten.map((r) => r.name),
    waiting,
    decided,
    foreign,
  });

  // Nothing was decided: every card this click could act on is a workflow
  // `startWorkflow` refused, and each is still pending. The same 400 a click
  // refused whole gets above, for its reason — a 200 here would have the page
  // clear the selection and read as an approval — and nothing is written into
  // the thread, as nothing is for that one: the sentence is the refusal the
  // page draws, and a second press would write it again.
  const actedOn =
    batch.started.length +
    failed.length +
    saved.length +
    scheduled.length +
    startedWorkflows.length +
    rewritten.length;
  if (actedOn === 0 && waiting.length > 0) {
    return NextResponse.json({ error: note }, { status: 400 });
  }

  if (note) appendMessage(id, "system", note);

  return NextResponse.json({
    started: batch.started,
    rejected: 0,
    failed,
    saved,
    scheduled,
    startedWorkflows,
    rewritten,
    waiting,
    chat: chatDTO(getChat(id)!),
  });
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
