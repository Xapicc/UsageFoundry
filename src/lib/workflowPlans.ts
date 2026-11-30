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
import {
  commandVerdictRefusal,
  isDependencyEdge,
  normalizeWorkflowInput,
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
