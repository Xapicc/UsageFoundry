// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a module a test loads has to import
// the way src/lib and Meter.tsx already do.
import {
  CHAT_IDLE_TIMEOUT_MS,
  listChats,
  listMessages,
  listProposals,
  listQuestions,
  pendingProposals,
  pendingQuestions,
  proposalDeps,
  proposalGuards,
  proposalTaskIds,
  planTemplateEditProposal,
  proposedTemplateEditOf,
  questionChoices,
  type ChatQuestionRow,
  type ChatRow,
} from "../../../lib/chat";
import {
  currentKnowledge,
  getWorkflow,
  instanceExists,
  listWorkflows,
  planWorkflowRunProposal,
  proposedWorkflowRunOf,
  summarizeProposedGraph,
  type WorkflowGraph,
  type WorkflowKnowledge,
} from "../../../lib/workflows";
import {
  describeSchedule,
  getSchedule,
  nextOccurrence,
  normalizeScheduleInput,
  planScheduleProposal,
  proposedScheduleOf,
} from "../../../lib/schedules";
import { instanceBudgetIsOff, type InstanceBudgetPolicy } from "../../../lib/budget";
import { getTemplate, templateHoldingName } from "../../../lib/templates";
import { currentAgentKnowledge, getAgent } from "../../../lib/agents";
import { getTask } from "../../../lib/tasks";
import { chatGuards, type RunGuards } from "../../../lib/settings";
import { mountById } from "../../../lib/config";
import { fmtPct, fmtUSD } from "../../../lib/format";
import type {
  ChatDTO,
  ChatListEntryDTO,
  ChatProposalDTO,
  ChatQuestionDTO,
  ProposedBlockDTO,
  ProposedScheduleDTO,
  ProposedTemplateEditDTO,
  ProposedWorkflowRunDTO,
} from "../../../lib/apiTypes";

/**
 * A chat as the page reads it.
 *
 * Shared by the list route and the single-chat route so the two cannot answer
 * differently about the same thread. Resolving the template *name* here rather
 * than on the client is what lets the card say "the template this was proposed
 * against is gone" — a null name is the same fact `planProposal` refuses on,
 * shown before the operator clicks rather than after.
 *
 * `afterSeq` is the poll's cursor and defaults to the whole thread, so the two
 * routes still answer identically to the same question — it changes how much of
 * the answer is re-sent, not what the answer is. Only the messages ride it:
 * they are the half that grows without bound and the only half that is
 * append-only, so they are the only half a cursor can be right about. The
 * proposal and question lists are re-read whole on every poll deliberately —
 * both are updated in place after they are written, and a decided proposal or
 * an answered question that the page never re-read would be a card still
 * offering a button for work already done.
 */
export function chatDTO(chat: ChatRow, afterSeq = 0): ChatDTO {
  return {
    id: chat.id,
    createdAt: chat.created_at,
    updatedAt: chat.updated_at,
    title: chat.title,
    status: chat.status,
    costUSD: chat.cost_usd,
    tokens: chat.tokens,
    error: chat.error,
    turnStartedAt: chat.turn_started_at,
    // The same fallback `staleTurn` applies, resolved here so the page and the
    // sweeper cannot disagree about when a turn last said anything: nothing
    // heard from yet is measured from the claim.
    turnHeardAt:
      chat.status === "thinking"
        ? (chat.partial_at ?? chat.turn_started_at)
        : null,
    turnIdleTimeoutMs: CHAT_IDLE_TIMEOUT_MS,
    // What the turn in flight has said so far, and only while one is. The row
    // is cleared at the settle, so a value surviving a status change would be
    // the last turn's half-answer drawn under the finished one.
    partialText: chat.status === "thinking" ? (chat.partial_text ?? null) : null,
    // Beside the total and never inside it: this is what turns that were cut
    // off are believed to have cost, priced by this app rather than reported by
    // the CLI. Zero on every thread that has never lost one.
    costEstUSD: chat.cost_usd_est ?? 0,
    messages: listMessages(chat.id, afterSeq).map((m) => ({
      id: m.id,
      ts: m.ts,
      seq: m.seq,
      role: m.role,
      text: m.text,
    })),
    messagesFrom: afterSeq,
    proposals: proposalDTOs(listProposals(chat.id)),
    questions: listQuestions(chat.id).map(questionDTO),
  };
}

/**
 * One question, with its choices parsed on the way out.
 *
 * Parsed here rather than on the client for `proposalDTO`'s reason: the column
 * is JSON this module wrote, and a page that parsed it would be a second reader
 * of a format only `chat.ts` defines. `questionChoices` never throws, so a row
 * an older build left renders as a question with no shortlist rather than as a
 * chat page that 500s — and `allowText` is what decides whether that is still
 * answerable, which is why the two are separate fields.
 */
function questionDTO(q: ChatQuestionRow): ChatQuestionDTO {
  return {
    id: q.id,
    createdAt: q.created_at,
    question: q.question,
    choices: questionChoices(q),
    allowText: q.allow_text === 1,
    status: q.status,
    answer: q.answer,
    answeredAt: q.answered_at,
  };
}

/**
 * Every proposal of one thread, with what they all share read once.
 *
 * The template/mount knowledge is a database read and the chat page polls this
 * route every few seconds, so it is taken per request rather than per proposal.
 * `currentKnowledge()` is only read when a workflow proposal is actually there,
 * which on nearly every thread is never.
 *
 * The untemplated guard set is here for a *second* reason now, and the two
 * point opposite ways. Taking it per request used to be the whole answer, and
 * it made the label live: the card was re-derived from `chatGuards()` on every
 * poll, so it changed under the operator between renders and the run took a
 * third reading at the click. An untemplated proposal now freezes its own set
 * when it is written, so the card is drawn from the row and cannot go stale —
 * see `proposalGuards`. What is read here is only what a row *without* one
 * falls back to: a proposal from before the column, or a blob nothing can read.
 * A value already on the row is cheaper than this read rather than dearer, so
 * nothing about the polling cost argues the other way.
 */
function proposalDTOs(
  rows: ReturnType<typeof listProposals>,
): ChatProposalDTO[] {
  const untemplated = spellGuards(chatGuards());
  const known = rows.some((p) => p.kind === "workflow")
    ? currentKnowledge()
    : null;
  // The replaced-by link, read backwards. Built here rather than in the row
  // projection because it is the one field on a card that is a fact about
  // another row: only the replaced proposal records the link, so the card that
  // replaced it can learn of it only from the set.
  const replaced = new Map(
    rows.flatMap((p) => (p.superseded_by ? [[p.superseded_by, p.id]] : [])),
  );
  return rows.map((p) =>
    proposalDTO(p, untemplated, known, replaced.get(p.id) ?? null),
  );
}

/**
 * The chat list, as every chat GET answers with it.
 *
 * Here rather than in the list route because the *single-chat* route returns it
 * too: that is the only route the page polls, so a list assembled by the list
 * route alone is fetched once on mount and then stops describing reality — a
 * thread stays "Untitled" after `finishTurn` names it, and a waiting count
 * never moves. Sharing the projection is the same rule `chatDTO` follows: two
 * routes that answer about the same rows must not answer differently.
 */
export function chatListDTO(rows = listChats()): ChatListEntryDTO[] {
  return rows.map((c) => ({
    id: c.id,
    title: c.title,
    updatedAt: c.updated_at,
    status: c.status,
    costUSD: c.cost_usd,
    pendingCount: pendingProposals(c.id).length,
    pendingQuestionCount: pendingQuestions(c.id).length,
  }));
}

function proposalDTO(
  p: ReturnType<typeof listProposals>[number],
  untemplated: string,
  known: WorkflowKnowledge | null,
  /** The proposal this one replaced, which only the *other* row records. */
  supersedes: string | null,
): ChatProposalDTO {
  const template = p.template_id ? getTemplate(p.template_id) : null;
  // Resolved here rather than on the client for the template's reason: the name
  // is in the registry and the row holds an id, so a card that did not resolve
  // it could only show the id — and could not tell "no agent" from "the agent
  // is gone", which is the one of the two that approval refuses.
  // An agent the CLI would not register counts as missing: `planProposal` refuses it,
  // so a card calling it fine would be a card the click contradicts.
  const agent = p.agent_id ? getAgent(p.agent_id) : null;
  // Each resolved on its own, so a task deleted since reads as that rather than
  // as no task at all. Bounded by `MAX_RUN_TASKS` per proposal at the door.
  const tasks = proposalTaskIds(p).map((taskId) => {
    const task = getTask(taskId);
    return { id: taskId, title: task?.title ?? null, status: task?.status ?? null };
  });
  // The set this proposal froze, or null for a row that froze none — which is
  // every templated and every workflow proposal, and every run proposal made
  // before the column existed. Those fall back to `untemplated`, the live set,
  // which is what this card showed however the guards were resolved.
  const frozen = proposalGuards(p);
  return {
    id: p.id,
    createdAt: p.created_at,
    kind: p.kind,
    templateId: p.template_id,
    templateName: template?.name ?? null,
    guardsSource:
      template !== null ? "template" : p.template_id ? "missing" : "defaults",
    guardsLabel: template
      ? template.name
      : p.template_id
        ? "template deleted"
        : frozen
          ? spellGuards(frozen)
          : untemplated,
    // The figures behind the name, and only where a name is all the card shows.
    // An untemplated proposal already spells them out one field up — off its own
    // frozen set where it has one — and a deleted template has nothing left to
    // read them off, which is the fact `guardsSource: "missing"` carries and
    // approval refuses on.
    guardsDetail: template ? spellGuards(template) : null,
    promptOverride: p.prompt_override,
    agentName: agent?.name ?? null,
    // Truthy rather than `!== null`, `planProposal`'s rule: a row written before
    // the column existed reads as no agent rather than as a missing one.
    agentMissing: Boolean(p.agent_id) && (agent === null || !agent.usable),
    // The board rows this proposal came off, resolved here for the agent's
    // reason: the row holds ids, and a card that did not resolve them could
    // only show ids and could not tell "no task" from "the task has been
    // deleted". Unlike the agent, neither answer refuses the click — the link
    // records what prompted the run and decides nothing about it — so the card
    // states it and the approval says nothing about it.
    //
    // The title and the status are read **live**, which is what an id on the
    // row buys and what makes this a handle rather than a promise: the operator
    // can open the board and read the same row. It is deliberately not the
    // frozen copy the guards are, because nothing here is a value the run
    // starts under.
    tasks,
    // The row's own, and deliberately not `?? template?.model`: a card that
    // spells a value out promises the run starts under it, and a template's
    // model is a handle read live at the click for exactly the reason its
    // guards are. Trimmed to null the way the plan reads it, so a row carrying
    // whitespace draws no row rather than an empty one.
    model: p.model?.trim() || null,
    // Null on a row from before the column, which is every row the decider
    // was never asked about.
    modelNote: p.model_note ?? null,
    // Truthy for `planProposal`'s reason: a row from before the column exists.
    provider: p.provider || null,
    title: p.title,
    task: p.task,
    folderLabel: folderLabel(p.mount_id, p.folder),
    specId: p.spec_id,
    dependsOn: proposalDeps(p).map((d) => ({
      label: d.specId,
      edge: d.edge,
      continueBranch: d.continueBranch,
    })),
    blocks: known ? proposedBlocks(p.graph, known, untemplated) : [],
    schedule: p.kind === "schedule" ? proposedSchedule(p, Date.now()) : null,
    workflowRun: p.kind === "workflow-run" ? proposedWorkflowRun(p) : null,
    templateEdit: p.kind === "template-edit" ? proposedTemplateEdit(p) : null,
    status: p.status,
    runId: p.run_id,
    workflowId: p.workflow_id,
    // A link, so null once what it names has gone: the row keeps the id as a
    // record, and deleting the workflow takes the instance with it. The page
    // would otherwise link an approved card to a 404.
    instanceId: p.instance_id && instanceExists(p.instance_id) ? p.instance_id : null,
    supersededBy: p.superseded_by,
    // Read backwards out of the thread rather than off this row, because only
    // one of the two directions is a column: the card that replaced another
    // holds nothing saying so, and a panel drawing it as an ordinary new
    // proposal is what makes one correction look like two pieces of work.
    supersedes,
    error: p.error,
  };
}

/**
 * A workflow proposal's blocks, or nothing.
 *
 * Resolved here rather than on the client for `proposalDTO`'s own reason: the
 * guards are not on the graph, they are on the templates it names, and a
 * template deleted between the proposal and the click is the same fact
 * `guardsSource: "missing"` already carries one level down. A graph that cannot
 * be read at all yields no blocks rather than throwing — the card then shows
 * the title and the summary, and approval refuses it by name.
 */
function proposedBlocks(
  raw: string | null,
  known: WorkflowKnowledge,
  untemplated: string,
): ProposedBlockDTO[] {
  if (!raw) return [];
  try {
    return summarizeProposedGraph(
      JSON.parse(raw) as WorkflowGraph,
      known,
      untemplated,
    );
  } catch {
    return [];
  }
}

/**
 * A schedule proposal, in the terms its card has to state, or null where the
 * row's schedule cannot be read — which the page draws as a refusal, because
 * approval refuses it.
 *
 * The refusal is `planScheduleProposal`'s own sentence rather than a second
 * reading of the same conditions, so the card and the click cannot disagree
 * about whether the click will work. Only while pending: on a decided card the
 * outcome is already on the row.
 */
function proposedSchedule(
  p: ReturnType<typeof listProposals>[number],
  now: number,
): ProposedScheduleDTO | null {
  const stored = proposedScheduleOf(p);
  if (!stored) return null;
  const workflow = getWorkflow(stored.workflowId);
  const plan = planScheduleProposal(p, workflow, now);

  const parsed = normalizeScheduleInput(stored.recurrence, now);
  let nextFireAt: number | null = null;
  if (parsed.ok) {
    try {
      nextFireAt = nextOccurrence(parsed.value.spec, parsed.value.timeZone, now);
    } catch {
      // `scheduleView`'s rule: an instant that cannot be worked out is not drawn,
      // and the refusal above already carries the zone this build rejects.
      nextFireAt = null;
    }
  }
  const existing = workflow ? getSchedule(workflow.id) : null;

  return {
    workflowId: stored.workflowId,
    workflowName: workflow?.name ?? null,
    description: parsed.ok
      ? describeSchedule(parsed.value.spec, parsed.value.timeZone)
      : p.task,
    nextFireAt,
    intervalHours:
      parsed.ok && parsed.value.spec.kind === "everyHours"
        ? parsed.value.spec.hours
        : null,
    limitsLabel: workflow ? spellInstanceBudget(workflow.instanceBudget) : null,
    replaces: existing
      ? {
          description: describeSchedule(existing.spec, existing.timeZone),
          paused: existing.paused,
        }
      : null,
    refusal: p.status === "pending" && !plan.ok ? plan.reason : null,
  };
}

/**
 * A proposed press of Run, in the terms its card has to state, or null where
 * the row's record of it cannot be read — which the page draws as a refusal,
 * because approval refuses it.
 *
 * `proposedSchedule`'s arrangement: the refusal and the values are
 * `planWorkflowRunProposal`'s own, the function the click asks, so the card
 * cannot show an input filled one way and the press fill it another, or offer
 * a tick the click will refuse.
 *
 * Only while pending. A decided card is asked nothing of the live workflow:
 * what an approved one started is on the instance it links to, copied at the
 * press, and resolving its inputs again here would draw today's defaults
 * under a press made before they were edited. It carries what the chat wrote,
 * and so does a card the plan refuses, so the text a refusal is about is
 * still on the card. `limitOff` follows the same line: it is a fact about the
 * press this click would make, so it is read while the card can still be
 * clicked and is false afterwards, and false where the workflow has gone and
 * there is nothing for a limit to be missing from.
 */
function proposedWorkflowRun(
  p: ReturnType<typeof listProposals>[number],
): ProposedWorkflowRunDTO | null {
  const stored = proposedWorkflowRunOf(p);
  if (!stored) return null;
  const workflow = getWorkflow(stored.workflowId);
  const plan = p.status === "pending" ? planWorkflowRunProposal(p, workflow) : null;

  const folder = plan?.ok ? plan.folder : stored.folder;
  return {
    workflowId: stored.workflowId,
    workflowName: workflow?.name ?? null,
    folder: folder && {
      ...folder,
      label: workspaceLabel(folder.mountId, folder.folder),
    },
    values: plan?.ok
      ? plan.inputs
      : Object.entries(stored.values).map(([name, value]) => ({
          name,
          // The label as it reads now where the workflow still declares the
          // input, and none otherwise — the card then shows the name.
          label: workflow?.variables?.find((v) => v.name === name)?.label ?? "",
          value,
          fromDefault: false,
        })),
    limitOff:
      p.status === "pending" && workflow !== null && instanceBudgetIsOff(workflow.instanceBudget),
    refusal: plan && !plan.ok ? plan.reason : null,
  };
}

/**
 * A template-edit proposal as its card draws it, or null where its record
 * cannot be read.
 *
 * The two texts are the row's own and never the template read live: the card
 * is the diff the operator approves. What is read live is the verdict, through
 * `planTemplateEditProposal` with the same arguments the click passes it, so a
 * card whose template was edited or deleted since says so before the press —
 * and the reach, the saved workflows a block of which names the template,
 * which is the fact that made this a card rather than a write. Both are read
 * only while the card is waiting, when they describe a click; afterwards the
 * row's own `error` is the record.
 */
function proposedTemplateEdit(
  p: ReturnType<typeof listProposals>[number],
): ProposedTemplateEditDTO | null {
  const stored = proposedTemplateEditOf(p);
  if (!stored) return null;
  const pending = p.status === "pending";
  const plan = pending
    ? planTemplateEditProposal(
        p,
        getTemplate(stored.templateId),
        { agents: currentAgentKnowledge() },
        templateHoldingName(stored.after.name, stored.templateId),
      )
    : null;
  return {
    templateId: stored.templateId,
    before: stored.before,
    after: stored.after,
    workflowCount: pending
      ? listWorkflows().filter((w) =>
          w.graph.nodes.some((n) => n.templateId === stored.templateId),
        ).length
      : null,
    refusal: plan && !plan.ok ? plan.reason : null,
  };
}

/**
 * A workflow-wide limit written out, or null where none is set.
 *
 * Null is not "unlimited" on a card that schedules: `scheduleRefusal` refuses
 * such a workflow, so the card is already carrying that refusal beside it.
 */
function spellInstanceBudget(budget: InstanceBudgetPolicy): string | null {
  const parts = [
    budget.maxInstanceCostUSD === null
      ? null
      : `${fmtUSD(budget.maxInstanceCostUSD)} per start`,
    budget.maxSessionFraction === null
      ? null
      : `stops at ${fmtPct(budget.maxSessionFraction)} of the 5-hour window`,
    budget.maxWeeklyFraction === null
      ? null
      : `stops at ${fmtPct(budget.maxWeeklyFraction)} of the weekly window`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * A guard set spelled out, whoever it belongs to.
 *
 * Three callers and one string on purpose — the live default set, the set an
 * untemplated proposal froze when it was written, and a template's own figures.
 * The card says a *template's* name rather than those figures, because that is a
 * thing the operator wrote and can go and read, and an untemplated proposal has
 * no such handle — so the card has to carry those guards itself, otherwise the
 * only place the answer exists is a settings page two clicks away, and an
 * approval gate that does not show what is being approved is a gate that gets
 * clicked through. That argument stopped one step short: `Bug fix` names the
 * rules without stating them, so the same sentence applies to the template's own
 * numbers, which is what `guardsDetail` carries behind the card's fold. Written
 * by *this* function rather than by a second one beside it, since two spellings
 * of one guard set are two things to keep in step and the day they diverge the
 * card asserts a limit the run does not have — which is the same reason a card
 * drawn from a frozen set and one drawn from the live set are spelled by this
 * one function: differing in *wording* would read as the guards having changed
 * when they had not.
 *
 * The promise in those figures is also why an untemplated proposal freezes its
 * set onto its own row: values on a card are a promise, and a promise
 * re-derived on every poll is one the operator can be shown and never given.
 * The live set stays as the fallback for a row carrying none, and as what a
 * *workflow* proposal's blocks are summarised against — approving one of those
 * saves a graph rather than starting anything, so the guards it names are read
 * when somebody presses Run.
 *
 * `RunGuards` rather than three arguments because that is already the name of
 * this triple, and a `RunTemplate` satisfies it as it stands.
 */
export function spellGuards(guards: RunGuards): string {
  const { maxIterations, maxDurationMinutes, maxRunCostUSD } = guards.budget;

  return [
    guards.permissionMode,
    guards.isolate ? "own checkout" : "your folder",
    maxIterations === null
      ? null
      : `${maxIterations} cycle${maxIterations === 1 ? "" : "s"}`,
    maxDurationMinutes === null ? null : `${maxDurationMinutes} min`,
    maxRunCostUSD === null ? null : fmtUSD(maxRunCostUSD),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Where a proposal would run, in the words the folder picker uses.
 *
 * Null when the proposal names no folder, which is not "nowhere" — it means
 * the template's folder is used, and the card says that instead of showing a
 * blank. The empty path is the mount root and is labelled as such, because it
 * is the one selection that blocks every other run in the tree and a reader
 * about to approve twenty proposals should see it.
 */
function folderLabel(mountId: string | null, folder: string | null): string | null {
  return mountId === null ? null : workspaceLabel(mountId, folder);
}

/** A folder in a mount, in the picker's words. One spelling for both cards. */
function workspaceLabel(mountId: string, folder: string | null): string {
  const label = mountById(mountId)?.label ?? mountId;
  return folder ? `${label}/${folder}` : `${label} (mount root)`;
}
