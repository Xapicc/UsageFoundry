/**
 * The plans: what a proposed workflow would run, and what one node's run would
 * be — with every refusal the disk never gets to see.
 *
 * No row read and nothing spawned: a plan is a list of refusals or a list of
 * runs-to-start, decided from the catalogue and the knowledge the caller
 * holds, plus one lookup into the static mount list for a folder label.
 * `workflows.ts` re-exports all of it, so the split is invisible to importers.
 */

import {
  agentDefinition,
  agentKnowledgeOf,
  agentRefusal,
  type RegistryAgent,
} from "./agents";
import { composeTask } from "./chat";
import { mountById } from "./config";
import { type CreateRunInput } from "./orchestrator";
import { providerTerminusRefusal } from "./budget";
import { modelRefusal, type ModelCatalogueEntry } from "./modelCatalogue";
import { type RunGuards } from "./settings";
import { type RunTemplate } from "./templates";
import { type WorkflowNodeKind } from "./apiTypes";
import { guardsFor } from "./workflowBlockTurn";
import { isJsonObject } from "./http";
import {
  chooseFolder,
  chooseValues,
  commandVerdictRefusal,
  emptiedTaskRefusal,
  isDependencyEdge,
  normalizeWorkflowInput,
  withVariables,
  type Workflow,
  type WorkflowFolder,
  type WorkflowGraph,
  type WorkflowInput,
  type WorkflowKnowledge,
  type WorkflowNode,
} from "./workflowGraph";

/* ------------------------------------------------------------------ */
/* A workflow the chat wrote                                           */
/* ------------------------------------------------------------------ */

/**
 * How a graph the chat proposed reads on the card the operator approves.
 *
 * Everything here is a *guard-shaped* fact — where a block runs, what it may
 * do, how many agents it may start, whether it may spend on a conflict — and it
 * is assembled here rather than in the page for `defaultGuardsLabel`'s reason:
 * an approval gate that does not show what is being approved is a gate that
 * gets clicked through, and the guards are not on the graph, they are on the
 * templates it names.
 */
export interface ProposedBlockSummary {
  name: string;
  kind: WorkflowNodeKind;
  /** The template's name, or what the untemplated guard set permits. */
  guardsLabel: string;
  /**
   * The agent this block's child is started as, by name, or null for none.
   *
   * Separate from `guardsLabel` rather than folded into it, which is the same
   * separation `BlockStatement` makes in the editor and for the same reason: an
   * agent bounds nothing, so a phrase inside the guard clause would claim it
   * does. `"agent deleted"` when the id names nothing, which is what
   * `guardsLabel` already says one field over about a template — approval
   * refuses it by name either way.
   */
  agentLabel: string | null;
  /** Where it runs, as the folder picker words it. Null on a merge block. */
  folderLabel: string | null;
  /** How many runs a deciding block may start. Null on every other kind. */
  fanOut: number | null;
  /**
   * How many times a deciding block's failed turn is started again, each one a
   * billed turn nobody approves individually. 0 on every other kind.
   */
  turnRetries: number;
  /** Whether a merge block may pay a model to reconcile a conflict. */
  mergeAutoResolve: boolean;
  /** The blocks it starts after, by name. */
  after: string[];
}

export type WorkflowProposalPlan =
  | { ok: true; input: WorkflowInput }
  | { ok: false; reason: string };

/**
 * Turn a proposed graph into the workflow it asks for, or say why not.
 *
 * `planProposal` one level up, and the same division of labour: the chat says
 * what work to do and something a person wrote says what an agent may do. Every
 * guard in the graph comes from a block's named template or from
 * `settings.chatDefaultGuards`, exactly as `planNode` resolves them — there is
 * no permission mode, budget, isolation choice or model anywhere on a node for
 * a model to reach, which is what makes a graph safe to let one write.
 *
 * **Approving it saves a workflow and starts nothing.** That is deliberate and
 * is the whole reason this is allowed at all: an orchestrator block's runs start
 * with nobody looking *because a person fixed its folder, its guard set and its
 * fan-out cap when they saved the graph*, and a graph a model wrote has no such
 * person in it. Saving rather than starting puts one back — the operator reads
 * the card, then opens the canvas, then presses Run — so by the time an agent
 * exists, two separate human decisions stand behind every number in it.
 *
 * The instance budget is **not** carried from the proposal, and there is
 * nothing on the wire that could carry it: it is a limit on billed spend, which
 * is the one class of value no route here lets a model set. `startWorkflow`
 * still refuses a fraction guard with no ceiling, and a schedule still refuses a
 * workflow whose budget sets nothing, so what an approved proposal produces is a
 * workflow that runs by hand and cannot yet be scheduled. The card says so.
 *
 * Re-normalized rather than trusted: the graph was checked when it was
 * proposed, and the templates and mounts it names can be gone by the time
 * anyone clicks — the same window `planProposal`'s missing-template refusal
 * covers, and refused the same way rather than falling back to guards nobody
 * chose.
 */
export function planWorkflowProposal(
  proposal: { title: string; graph: string | null },
  known: WorkflowKnowledge,
): WorkflowProposalPlan {
  if (!proposal.graph) {
    return { ok: false, reason: "This proposal carries no workflow to save." };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(proposal.graph);
  } catch {
    return { ok: false, reason: "This proposal's workflow could not be read." };
  }

  const parsed = normalizeWorkflowInput(
    // The name is the proposal's title, so what the operator approved and what
    // appears in the workflow list are the same string.
    //
    // No `variables`, as no `folders`: a chat cannot propose a declaration,
    // and a workflow that declares no input has no placeholders, so `{{x}}` in
    // a task a model wrote is saved as that literal text and never becomes a
    // field Run asks a person to fill in. Inputs are added in the editor.
    { name: proposal.title, graph: raw, instanceBudget: null },
    known,
  );
  if (!parsed.ok) return { ok: false, reason: parsed.error };
  // Asked again at the click, for the re-normalization's reason: what is
  // approved is what is saved, and a card names no command for a person to read.
  const commandVerdict = commandVerdictRefusal(parsed.value.graph);
  if (commandVerdict) return { ok: false, reason: commandVerdict };
  return { ok: true, input: parsed.value };
}

/** What the chat proposed, in the terms the card has to show. */
export function summarizeProposedGraph(
  graph: WorkflowGraph,
  known: WorkflowKnowledge,
  untemplatedLabel: string,
): ProposedBlockSummary[] {
  const names = new Map(graph.nodes.map((n) => [n.id, n.name]));
  return graph.nodes.map((node) => ({
    name: node.name,
    kind: node.kind,
    guardsLabel:
      node.kind === "merge" ||
      node.kind === "deliver" ||
      node.kind === "review" ||
      node.kind === "gate"
        ? "no agent"
        : node.templateId === null
          ? untemplatedLabel
          : (known.templates.get(node.templateId)?.name ?? "template deleted"),
    // The registry's own spelling rather than the graph's id, because the id is
    // a thing only this app's forms hold and the card is read by a person.
    agentLabel: node.agentId
      ? (known.agents.get(node.agentId)?.name ?? "agent deleted")
      : null,
    folderLabel:
      node.kind === "merge" ||
      node.kind === "deliver" ||
      node.kind === "review" ||
      node.kind === "gate"
        ? null
        : `${mountById(node.mountId)?.label ?? node.mountId}${
            node.folder ? `/${node.folder}` : " (mount root)"
          }`,
    fanOut: node.fanOut,
    turnRetries: node.turnRetries ?? 0,
    mergeAutoResolve: node.mergeAutoResolve,
    // Dependencies only. A `repeats` link names the loop that *contains* this
    // block, which is not something it waits for — one pass creates it.
    after: graph.edges
      .filter((e) => e.to === node.id && isDependencyEdge(e))
      .map((e) => names.get(e.from) ?? e.from),
  }));
}

/* ------------------------------------------------------------------ */
/* A press of Run the chat proposed                                    */
/* ------------------------------------------------------------------ */

/**
 * What a workflow-run proposal carries: the workflow, the text the chat wrote
 * for its inputs, and which of its saved folders the press works in.
 *
 * `values` holds only the inputs the chat **named**. An input it left out is
 * not frozen as the default it would have taken: the default is a person's
 * text on a workflow they can open and edit, so it is read live with the rest
 * of the workflow, and the card marks it as theirs rather than the chat's.
 *
 * `folder` is the choice as `chooseFolder` resolved it when the card was
 * written — the saved entry itself, or null for a workflow that saves none —
 * so the card names one folder and a folder added to the list while it waited
 * cannot turn "the only one" into a question nobody answered.
 */
export interface ProposedWorkflowRun {
  workflowId: string;
  values: Record<string, string>;
  folder: WorkflowFolder | null;
}

export function proposedWorkflowRunBlob(proposed: ProposedWorkflowRun): string {
  return JSON.stringify(proposed);
}

/**
 * The column read back, or null.
 *
 * Never throws, for `proposalDeps`' reason: a row a hand edit left must not be
 * able to 500 the chat page. Null is then refused by name at the click, which
 * is the direction that starts nothing. A member of `values` that is not a
 * string makes the whole blob unreadable rather than being dropped or coerced:
 * every value is pasted into an agent's instructions, and a blob read
 * leniently is a prompt holding "[object Object]" or missing a line the card
 * showed.
 */
export function proposedWorkflowRunOf(row: {
  workflow_run: string | null;
}): ProposedWorkflowRun | null {
  if (!row.workflow_run) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(row.workflow_run);
  } catch {
    return null;
  }
  if (!isJsonObject(raw) || typeof raw.workflowId !== "string") return null;
  if (!isJsonObject(raw.values)) return null;
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(raw.values)) {
    if (typeof value !== "string") return null;
    entries.push([name, value]);
  }
  // `Object.fromEntries` and not assignment onto `{}`: `JSON.parse` makes a
  // key called `__proto__` an own property, and assigning it hits the
  // prototype setter and drops it. Kept, `chooseValues` refuses it by name as
  // an input the workflow does not declare.
  const values = Object.fromEntries(entries);
  let folder: WorkflowFolder | null = null;
  if (raw.folder !== null && raw.folder !== undefined) {
    if (
      !isJsonObject(raw.folder) ||
      typeof raw.folder.mountId !== "string" ||
      typeof raw.folder.folder !== "string"
    ) {
      return null;
    }
    folder = { mountId: raw.folder.mountId, folder: raw.folder.folder };
  }
  return { workflowId: raw.workflowId, values, folder };
}

/** One declared input as this click would fill it, and whose text that is. */
export interface ResolvedWorkflowRunInput {
  name: string;
  label: string;
  value: string;
  /**
   * The chat did not write this one. The value is then the workflow's saved
   * default — or empty, where the input is optional and saves none.
   */
  fromDefault: boolean;
}

export type WorkflowRunProposalPlan =
  | {
      ok: true;
      workflowId: string;
      name: string;
      /** `startWorkflow`'s trigger: the saved folder, or null where none is saved. */
      folder: WorkflowFolder | null;
      /** `startWorkflow`'s trigger: what the chat wrote, by input name. */
      values: Record<string, string>;
      /** Every declared input, resolved, in declared order — the card's list. */
      inputs: ResolvedWorkflowRunInput[];
    }
  | { ok: false; reason: string };

/**
 * Whether a proposal to press Run on a saved workflow may be approved now, and
 * what the press would be.
 *
 * Pure and unit-tested, for `planScheduleProposal`'s reason sharpened by what
 * this one authorises: it is the step at which text a model wrote becomes the
 * instructions of agents that start at the click. One function for the tool
 * that records the card, the card's own refusal line and the click, so the
 * three cannot disagree about whether the click will work. Every refusal is by
 * name.
 *
 * The workflow is read **live** — its blocks, guards, folders and limits are a
 * person's, on a page they can open — and the values and the folder are
 * **frozen**, because the card spells them out. So what is asked here is
 * whether the frozen half still fits the live half:
 *
 * - A workflow that declares **no inputs** is refused, whatever the row holds.
 *   This is the restriction the whole kind rests on. A graph the chat wrote
 *   through `propose_workflow` can never declare one — that tool has no
 *   argument for a declaration — so no chat-written graph can be saved by one
 *   card and started by another without a person having opened it in the
 *   editor and saved it themselves. Asked at the click as well as at the tool,
 *   because the last input can be removed while the card waits.
 * - A workflow that holds a **deliver block** is refused, whatever it declares.
 *   That block pushes branches and opens pull requests, and the doors that
 *   take the person out of the press are shut on it: `scheduleRefusal`
 *   refuses the same graph and `propose_workflow` cannot draft the block. A
 *   card is the third such door. On the workflow's page Run is one press over
 *   a graph that states what it publishes; here it would be one tick under
 *   "Approve N" on a card that shows input text and says nothing of a push.
 *   Asked at the click as well, because the block can be added while the card
 *   waits.
 * - The values go through `chooseValues` and the folder through
 *   `chooseFolder`, the functions `startWorkflow` asks. A second reading of
 *   what a press may carry would be confidently wrong about the click the day
 *   one of them changed. Their refusals are handed on as they are, without
 *   the workflow's name in front: the card's title is that name and so is the
 *   thread note's lead, and the tool's reply adds it where the model, which
 *   named the workflow by id, needs it.
 * - The filled graph is asked `emptiedTaskRefusal`, `startWorkflow`'s own
 *   question, here rather than only there: an optional input left empty that
 *   blanks a block's task is a fact about these values, so the tool should
 *   refuse it in the model's own turn, where it can write one.
 *
 * Nothing here reads a guard and nothing here could set one: the plan answers
 * with a folder a person saved and text, which is all `WorkflowTrigger` has
 * room for.
 */
export function planWorkflowRunProposal(
  proposal: { workflow_run: string | null },
  workflow: Pick<Workflow, "id" | "name" | "graph" | "folders" | "variables"> | null,
): WorkflowRunProposalPlan {
  const stored = proposedWorkflowRunOf(proposal);
  if (!stored) {
    return {
      ok: false,
      reason: "This proposal's workflow, inputs and folder could not be read.",
    };
  }
  if (!workflow || workflow.id !== stored.workflowId) {
    return {
      ok: false,
      reason:
        "The workflow this start was proposed for has been deleted, so there " +
        "is nothing to start.",
    };
  }
  const declared = workflow.variables ?? [];
  if (declared.length === 0) {
    return {
      ok: false,
      reason:
        `“${workflow.name}” declares no inputs, and a chat can only propose ` +
        "starting a workflow that asks for some: its Run is the operator's " +
        "to press, on the workflow's own page.",
    };
  }

  const deliver = workflow.graph.nodes.find((n) => n.kind === "deliver");
  if (deliver) {
    return {
      ok: false,
      reason:
        `“${workflow.name}” has a deliver block, “${deliver.name}”, which pushes ` +
        "branches and opens pull requests, and approving a card is not where a " +
        "publish is agreed to: its Run is the operator's to press, on the " +
        "workflow's own page.",
    };
  }

  const resolved = chooseValues(declared, stored.values);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const choice = chooseFolder(workflow.folders ?? [], {
    kind: "manual",
    folder: stored.folder,
  });
  if (!choice.ok) return { ok: false, reason: choice.reason };
  const emptied = emptiedTaskRefusal(withVariables(workflow.graph, resolved.values));
  if (emptied) return { ok: false, reason: emptied };

  return {
    ok: true,
    workflowId: workflow.id,
    name: workflow.name,
    folder: choice.folder,
    values: stored.values,
    inputs: declared.map((variable) => ({
      name: variable.name,
      label: variable.label,
      value: resolved.values[variable.name],
      // `chooseValues`' own test for "was it sent": an input the chat named
      // with an empty value was cleared on purpose and is not the default.
      fromDefault: !Object.hasOwn(stored.values, variable.name),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* One node becomes one run                                            */
/* ------------------------------------------------------------------ */

export type NodePlan =
  | { ok: true; input: Omit<CreateRunInput, "dependsOn" | "origin"> }
  | { ok: false; reason: string };

/**
 * Turn one node into the run it asks for, or say why not.
 *
 * `planProposal` with the folder moved onto the node — same division of labour,
 * same refusal for a template that has gone, same `composeTask` so the standing
 * instructions and the specific task are joined identically wherever a run is
 * started from something other than the form. Pure: it takes the template and
 * the untemplated guard set rather than reading either.
 *
 * The branch that matters is the one that is not here. No value off a node sets
 * a budget, a permission mode or an isolation choice. The agent is not one of
 * those and never becomes one: it is resolved by the caller for the reason the
 * template is — this function stays pure — and it reaches the run as a
 * definition rather than as a capability.
 */
export function planNode(
  node: WorkflowNode,
  template: RunTemplate | null,
  defaults: RunGuards,
  agent: RegistryAgent | null,
): NodePlan {
  if (node.templateId !== null && !template) {
    return {
      ok: false,
      reason:
        `“${node.name}” names a template that no longer exists, so there are ` +
        "no guards to start it under. Edit the workflow to pick another, or " +
        "none, which uses the guards in Settings.",
    };
  }

  // Refused by name for the template's reason and the registry's own: a run
  // that was to be started as an agent and is started as nobody is bit-for-bit
  // a run that was never given one, and nothing downstream can tell them apart
  // — not the event log, not the cost, not the transcript's own attribution.
  // Under `--agent` the other half is louder: a decayed definition reaches the
  // argv and the spawn fails, every cycle, with the reason only in stderr.
  //
  // Read as truthy rather than against null, unlike the template above it: a
  // graph blob copied onto an instance before this field existed has no key
  // here at all, and `undefined !== null` would refuse every block of every
  // instance still in flight across the upgrade.
  if (node.agentId) {
    const refusal = agentRefusal(node.agentId, agentKnowledgeOf(agent));
    if (refusal) return { ok: false, reason: `“${node.name}”: ${refusal}` };
  }

  const task = node.task.trim();
  if (!task) return { ok: false, reason: `“${node.name}” has no task.` };

  const guards = guardsFor(template, defaults);
  const base = node.promptOverride?.trim() || template?.prompt || null;

  // Truthy for `agentId`'s reason: a graph blob copied onto an instance before
  // the field existed has no key here. The terminus rule is the run form's and
  // the chat's, asked of the guards this run will actually start under.
  const provider = node.provider || null;
  const terminus = providerTerminusRefusal(provider, guards.budget);
  if (terminus) return { ok: false, reason: `“${node.name}”: ${terminus}` };

  return {
    ok: true,
    input: {
      folder: node.folder,
      mountId: node.mountId,
      prompt: composeTask(base, task),
      // Every one of these comes from the template or from settings, and none
      // of them from the node.
      permissionMode: guards.permissionMode,
      isolate: guards.isolate,
      budget: guards.budget,
      // And this one comes from the node and from nowhere else, because it is
      // work rather than permission — see `WorkflowNode.agentId`. Frozen onto
      // the run by `createRun`, so the row keeps what it was started with.
      agent: node.agentId && agent ? agentDefinition(agent) : null,
      // The template's, with the prompt and the guards and not with the agent
      // above it. `planProposal` states the asymmetry and it holds here for the
      // same reason: a node names its own agent and has no model of its own, so
      // the template is where the question was asked. A node deliberately does
      // not grow one — it names a template for the model exactly as it does for
      // the guards, which is what `db.ts`'s "no model on a node" now means.
      //
      // Never on a Codex or local run, whose CLI or server knows none of the
      // Claude ids a template holds: Codex runs its own default, and a local
      // run is given the sign-in's model by `readyToCreate`.
      model: provider === "codex" || provider === "local" ? null : (template?.model ?? null),
      provider,
    },
  };
}

/**
 * A planned run held to the operator's model list, or a refusal naming the
 * block.
 *
 * The run form, `propose_run` and `save_template` refuse a model the list has
 * switched off; the template door deliberately does not, because a template
 * outlives the list and the person who could fix it is not standing there. So a
 * template can hold a model the list has since retired, and a workflow is the
 * one path that hands it to a run with no form in front of it — a schedule
 * starts it with no person present at all. This is the refusal the form would
 * have given, in `modelRefusal`'s own words.
 *
 * Only a Claude run is asked. A Codex run's model is the decider's pick, held
 * to the Codex list when it was made, and a local run's is the sign-in's: neither
 * is a Claude id, and the Claude list would refuse both. An empty list refuses
 * nothing, which is `modelRefusal`'s rule and not restated here.
 *
 * Pure for `planNode`'s reason: the list is an argument.
 */
export function modelOnList(
  input: Omit<CreateRunInput, "dependsOn" | "origin">,
  blockName: string,
  catalogue: readonly ModelCatalogueEntry[],
): NodePlan {
  if (input.provider === "codex" || input.provider === "local") {
    return { ok: true, input };
  }
  const refusal = modelRefusal(catalogue, input.model);
  return refusal
    ? { ok: false, reason: `“${blockName}”: ${refusal}` }
    : { ok: true, input };
}
