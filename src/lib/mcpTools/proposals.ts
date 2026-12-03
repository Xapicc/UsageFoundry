import {
  appendMessage,
  createProposal,
  createProposalReplacing,
  createQuestions,
  listProposals,
  MAX_CHOICE_CHARS,
  MAX_OPEN_QUESTIONS,
  MAX_PENDING_PROPOSALS,
  MAX_PROPOSAL_TASK_CHARS,
  MAX_QUESTION_CHARS,
  MAX_QUESTION_CHOICES,
  normalizeChoices,
  pendingProposals,
  pendingQuestions,
  planTemplateEditProposal,
  proposalByReference,
  proposalDeps,
  proposalGuards,
  proposedTemplateEditBlob,
  proposedTemplateEditOf,
  templateTextOf,
  type ChatProposalRow,
  type ProposalDependency,
  type ProposalInput,
  type QuestionInput,
} from "../chat";
import {
  commandVerdictRefusal,
  currentKnowledge,
  folderRefusal,
  foldWorkflowName,
  getWorkflow,
  listWorkflows,
  normalizeWorkflowInput,
  planWorkflowRunProposal,
  proposedWorkflowRunBlob,
  type WorkflowFolder,
} from "../workflows";
import {
  describeSchedule,
  nextOccurrence,
  normalizeScheduleInput,
  proposedScheduleBlob,
  proposedScheduleOf,
  getSchedule,
  scheduleRefusal,
} from "../schedules";
import {
  createTemplate,
  getTemplate,
  normalizeTemplateInput,
  templateHoldingName,
  type RunTemplate,
  type TemplateInput,
} from "../templates";
import { agentRefusal, currentAgentKnowledge, getAgent } from "../agents";
import { decideRunModel, deciderApplies, type ModelDecision } from "../modelDecider";
import { modelRefusal } from "../modelCatalogue";
import { chatGuards, getSettings } from "../settings";
import {
  DEPENDENCY_EDGES,
  resolveWorkspaceFolder,
  type DependencyEdge,
} from "../orchestrator";
import { providerTerminusRefusal } from "../budget";
import { getLocalSignIn } from "../localProvider";
import { RUN_PROVIDER_LABEL, RUN_PROVIDERS, type RunProviderDTO } from "../apiTypes";
import { mountById } from "../config";
import { isJsonObject, jsonKind } from "../http";
import { currentTaskKnowledge, readTaskLinks } from "../tasks";
import { rivalContinuation } from "../proposalContinuation";
import { nonStringArg, nonStringEntry, text } from "./common";
import { PROPOSABLE_BLOCK_KINDS } from "./chat";

/**
 * The writes a chat turn may propose and the operator approves by hand: a run,
 * a workflow, a schedule, a start of a saved workflow, a question, a template
 * — and nothing that starts.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

/**
 * What a chat may call a proposal, so another one can point at it.
 *
 * The same shape a workflow node id and an emitted spec id take, and for the
 * same reason: it travels in messages and in refusals a person reads.
 */
const SPEC_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A `model` argument as "named none" or a name.
 *
 * `"inherit"` is the sentinel both tool descriptions have always offered and
 * neither handler had ever read: `String("inherit").trim() || null` is the
 * string, so a model that followed the instruction got `--model inherit` on the
 * argv and a spawn the CLI refuses. Now that the enum publishes the value there
 * is one place it stops being one.
 */
function modelArgument(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  return !value || value === "inherit" ? null : value;
}

/**
 * What replacing `superseded` with a card that is not a run does to the
 * cards still waiting to start after it, as a sentence to append to the tool's
 * reply — or "" when none is.
 *
 * Told rather than refused. Turning a run card into a workflow, a schedule or
 * a start of a saved workflow is the correction `supersedes` exists for, and a refusal would only make the
 * model re-point every sibling before it may make it — while nothing about a
 * sibling left pointing here is unsafe, since the click refuses it by name
 * rather than starting it unchained, which is the direction that fails safe.
 * What the reply has to stop is the model learning nothing: this call is the
 * one moment it can act on that, and the click is the operator's.
 */
function strandedDependents(
  chatId: string,
  superseded: ChatProposalRow | null,
  kind: "workflow" | "schedule" | "workflow-run",
): string {
  const label = superseded?.spec_id;
  if (!label) return "";
  const waiting = pendingProposals(chatId).filter((p) =>
    proposalDeps(p).some((d) => d.specId === label),
  );
  if (waiting.length === 0) return "";
  const named = waiting.map((p) => `“${p.title}” (id ${p.id})`).join(", ");
  // `unresolvedDependency`'s two wordings, for its reason: a card that starts
  // a saved workflow does start agents, so "saves rather than starts" would be
  // false of it.
  const instead =
    kind === "workflow-run"
      ? "presses Run on a saved workflow rather than starting one run"
      : `saves ${kind === "workflow" ? "a graph" : "a schedule"} rather than starting a run`;
  return (
    ` ${named} ${waiting.length === 1 ? "is" : "are"} set to start after ` +
    `"${label}", which this replaces: approving this ${instead}, ` +
    "so the operator's click will refuse " +
    `${waiting.length === 1 ? "it" : "them"}. Re-propose ` +
    `${waiting.length === 1 ? "it" : "each"} with supersedes and a dependsOn ` +
    "that names a run proposal, or none."
  );
}

/**
 * Record one workflow proposal, refusing anything that could not be saved.
 *
 * The graph goes through the *same* `normalizeWorkflowInput` and the same
 * `folderRefusal` the save route and the editor's validate route call, with the
 * same `currentKnowledge()` — a second set of rules about what a workflow may
 * be would be a second set to keep in step, confidently wrong about what
 * approval would do the day one of them changed. It is checked here as well as
 * at approval for `proposeRun`'s reason: a proposal that cannot be approved is
 * otherwise discovered by a person clicking Approve, which is the wrong moment
 * and the wrong person.
 *
 * The normalized graph is what is stored, so what the card describes and what
 * approval saves are one object rather than two readings of the model's text.
 *
 * There is no `instanceBudget` argument and no column that could carry one:
 * that is a limit on billed spend, and this route has never let a model set
 * one. The workflow is saved without it and the card says what that costs —
 * it can be run by hand and cannot be scheduled until the operator sets one.
 */
export function proposeWorkflow(args: Record<string, unknown>, chatId: string) {
  // Asked here and not left to `normalizeWorkflowInput`, which refuses the same
  // thing: it is handed the name after this line has already made it text. The
  // other two are read after it and nowhere else — a list-wrapped `supersedes`
  // was quietly the label inside it, which is a card the model never named
  // decided as replaced, and an object `summary` was the card's task text.
  const notString = nonStringArg(args, "name", "summary", "supersedes");
  if (notString) return notString;
  const name = String(args.name ?? "").trim();
  if (!name) return text("A workflow needs a name.", true);
  const summary = String(args.summary ?? "").trim();
  const longSummary = cardTextRefusal(
    "summary",
    summary,
    "Say in a line what the graph does; each block's own task carries its brief.",
  );
  if (longSummary) return longSummary;

  const blocks = Array.isArray(args.blocks) ? args.blocks : null;
  if (!blocks || blocks.length === 0) {
    return text("A workflow needs at least one block of work.", true);
  }

  // The tool takes each block's own `dependsOn`, which is the shape `emit_runs`
  // already uses; a graph is `{nodes, edges}`. Converted here rather than asked
  // for in edge form, so a model that has written one has written the other.
  const edges: Array<Record<string, unknown>> = [];
  for (const [index, entry] of blocks.entries()) {
    const b = (entry ?? {}) as Record<string, unknown>;
    // `name` is read below only to word a refusal, but it is read before
    // `normalizeNode` checks it, so it is asked here to keep "[object Object]"
    // out of the sentence.
    const notBlockString = nonStringEntry(`Block ${index + 1}`, b, "id", "kind", "name");
    if (notBlockString) return notBlockString;
    const to = String(b.id ?? "");
    // `normalizeNode`'s own reading, so a kind is refused here exactly when it
    // would have been saved as that kind.
    const kind = String(b.kind ?? "run");

    // Not a kind a chat may draft, though `normalizeWorkflowInput` accepts it
    // from the editor. A deliver block publishes — it pushes branches and opens
    // pull requests — and approving this card saves the graph for a person to
    // press Run on, but the card would describe it as "no agent" beside blocks
    // that only write to disk. Left to be built where its consequence is stated.
    if (kind === "deliver") {
      return text(
        `“${String(b.name ?? to)}” is a deliver block, which pushes branches and ` +
          "opens pull requests. A chat cannot propose one: tell the operator to " +
          "add it in the workflow editor, after the blocks whose branches it " +
          "should publish.",
        true,
      );
    }

    // Refused for `deliver`'s reason with the understatement on the other
    // axis: the card has no loop case. It sums `fanOut`, so a 10-pass loop round
    // a fan-out of 4 read "up to 4 runs" over a graph whose worst case is 50,
    // and it labelled the loop with guards and a folder it does not have.
    if (kind === "loop") {
      return text(
        `“${String(b.name ?? to)}” is a loop block, which repeats the blocks ` +
          "inside it, and a chat cannot propose one: the approval card would " +
          "count the runs of a single pass. Propose the blocks for one pass, " +
          "and tell the operator to put a loop round them in the workflow editor.",
        true,
      );
    }
    if (!(PROPOSABLE_BLOCK_KINDS as readonly string[]).includes(kind)) {
      return text(
        `“${String(b.name ?? to)}” has kind "${kind}", which a chat cannot ` +
          `propose. A block is one of: ${PROPOSABLE_BLOCK_KINDS.join(", ")}.`,
        true,
      );
    }

    // `""` is the mount root, and `normalizeWorkflowInput` is right to treat it
    // as a real answer — the editor's picker offers it, and choosing it is a
    // decision. An *omitted* field is not that decision, and reading one as the
    // other would silently put a block on the whole workspace, which is the one
    // selection that blocks every other run in the tree. So it is required
    // here, exactly as `propose_run` requires a folder beside a mountId. `null`
    // is refused with it: it is how a model spells "no value", and the
    // normalizer's `?? ""` would read it as the mount root all the same.
    const startsNoRun = ["merge", "review", "gate"].includes(kind);
    if (!startsNoRun && (b.folder === undefined || b.folder === null)) {
      return text(
        `“${String(b.name ?? to)}” names no folder. Pass it exactly as ` +
          'list_folders gives it, or "" if you really mean the whole ' +
          "workspace, which blocks every other run under it.",
        true,
      );
    }

    // Absent is "starts at once" and anything else that is not a list is
    // refused, `planEmission`'s rule: read as absent, the list sent as a JSON
    // string saves a graph with the edge missing, and a card with no "after".
    if (b.dependsOn !== undefined && b.dependsOn !== null && !Array.isArray(b.dependsOn)) {
      return text(
        `“${String(b.name ?? to)}” has a dependsOn that is not a list. It has ` +
          "to be a list of {id, edge} objects naming other blocks, or left out " +
          "for a block that starts at once.",
        true,
      );
    }
    for (const [at, raw] of (Array.isArray(b.dependsOn) ? b.dependsOn : []).entries()) {
      const d = (raw ?? {}) as Record<string, unknown>;
      const notEdgeString = nonStringEntry(
        `Block ${index + 1} dependsOn entry ${at + 1}`,
        d,
        "id",
        "edge",
      );
      if (notEdgeString) return notEdgeString;
      // What puts a block inside a loop, so it goes with the loop, and by name
      // rather than as whatever the normalizer says of one out of a block that
      // is not a loop.
      if (String(d.edge ?? "") === "repeats") {
        return text(
          `“${String(b.name ?? to)}” is linked to “${String(d.id ?? "")}” by ` +
            "repeats, which puts it inside a loop, and a chat cannot propose " +
            "one. Link it with on-success, on-finish or on-failure, and tell " +
            "the operator to add the loop in the workflow editor.",
          true,
        );
      }
      edges.push({
        from: String(d.id ?? ""),
        to,
        edge: String(d.edge ?? ""),
        continueBranch: d.continueBranch === true,
      });
    }
  }

  const known = currentKnowledge();
  const parsed = normalizeWorkflowInput(
    // No `variables`, and there is no argument on this tool that could carry
    // one: a chat cannot propose an input declaration. Two things rest on
    // that. A workflow that declares none has no placeholders, so `{{x}}` in a
    // task written here is saved as that literal text rather than becoming a
    // field Run asks for. And `propose_workflow_run` refuses a workflow with no
    // inputs, so a graph this tool wrote cannot be started by a second card:
    // it gains an input only when a person opens it in the editor and saves
    // one.
    { name, graph: { nodes: blocks, edges }, instanceBudget: null },
    known,
  );
  if (!parsed.ok) return text(parsed.error, true);

  // Refused by name, `deliver`'s way above but asked of the normalized graph:
  // a review block's verify command is a program this app runs in every
  // branch's checkout, and only a person saves one. See `commandVerdictRefusal`.
  const commandVerdict = commandVerdictRefusal(parsed.value.graph);
  if (commandVerdict) return text(commandVerdict, true);

  const missing = folderRefusal(parsed.value.graph);
  if (missing) return text(missing, true);

  // The card this one replaces, on `proposeRun`'s reasoning and with its rules:
  // refused by name, freeing the label it held, and counting against nothing.
  // Cross-kind on purpose — what is being recorded is only that this card
  // replaced that one, and a run the operator asked to see as a workflow is
  // exactly the correction this argument is for.
  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  // The click saves through `idx_workflows_name`, and a card refused there is
  // failed for good, so a name it would refuse is asked here, where the model
  // can still rename it — `proposeSchedule`'s second-card refusal, for its
  // reason. The card being replaced is not a rival, so a correction keeps its
  // name. The click keeps its own catch: a person can save the name by hand
  // while the card waits.
  const nameKey = foldWorkflowName(name);
  const holder = listWorkflows().find((w) => foldWorkflowName(w.name) === nameKey);
  if (holder) {
    return text(
      `A workflow called “${holder.name}” is already saved (id ${holder.id}), ` +
        "and no two may share a name in any letter case. Propose this under " +
        "another name, or tell the operator what to change in that one, which " +
        "a chat cannot edit. Nothing was proposed.",
      true,
    );
  }
  const rival = pending.find(
    (p) => p.kind === "workflow" && foldWorkflowName(p.title) === nameKey,
  );
  if (rival) {
    return text(
      `“${rival.title}” is already waiting (proposalId ${rival.id}), and only ` +
        "one workflow can be saved under that name. Pass that as supersedes " +
        "to correct it, or give this one another name. Nothing was proposed.",
      true,
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const input: ProposalInput = {
    kind: "workflow",
    templateId: null,
    title: name,
    task: summary || `A workflow of ${parsed.value.graph.nodes.length} block(s).`,
    promptOverride: null,
    mountId: null,
    folder: null,
    graph: JSON.stringify(parsed.value.graph),
    // This tool has no id argument of its own, so the only label a workflow
    // proposal ever carries is one `createProposalReplacing` hands over from
    // the card it replaced — for `proposeRun`'s reason: a sibling's dependsOn
    // resolves against the label, and a correction must not be what breaks a
    // chain nobody touched. It then resolves to a proposal that saves a graph
    // rather than starting a run, so the sibling is refused by name at the
    // click rather than started with no dependency at all, which is the
    // direction that fails safe.
    specId: null,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this workflow, and no change to that one.",
      true,
    );
  }
  const proposal = written.proposal;

  const deciding = parsed.value.graph.nodes.filter(
    (n) => n.kind === "orchestrator",
  );
  return text(
    `Proposed the workflow “${name}” (id ${proposal.id}) with ` +
      `${parsed.value.graph.nodes.length} block(s). Approving it **saves** the ` +
      "workflow; it starts nothing, and the operator presses Run on it " +
      "themselves." +
      (superseded
        ? ` It replaces “${superseded.title}”, which is no longer waiting.`
        : "") +
      (deciding.length > 0
        ? ` ${deciding.length} block(s) decide what to run and may start up to ` +
          `${deciding.reduce((n, d) => n + (d.fanOut ?? 0), 0)} run(s) between ` +
          "them with no approval, which the card says."
        : "") +
      " It is saved with no workflow-wide budget, so it can be run by hand and " +
      "cannot be scheduled until the operator sets one." +
      strandedDependents(chatId, superseded, "workflow"),
  );
}

/** `ScheduleSpec.weekday`'s numbering, which is `Date#getUTCDay`'s. */
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** `"09:30"` → `570`, or null for anything that is not a 24-hour clock time. */
function clockMinutes(raw: unknown): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/**
 * Record one schedule proposal, refusing anything approval would refuse.
 *
 * The recurrence goes through the same `normalizeScheduleInput` the schedule
 * form's route calls, and the workflow through the same `scheduleRefusal`, for
 * `proposeWorkflow`'s reason: a second reading of what a schedule may be would be
 * confidently wrong about the click the day one of them changed. Both are asked
 * again at approval, because the workflow is read live.
 *
 * The tool takes a clock time and a weekday *name* where the form sends minutes
 * and a number, because those are what a model writes without arithmetic, and a
 * weekday off by one is a schedule firing on the wrong day under words that name
 * the right one.
 *
 * A second waiting schedule for the same workflow is refused rather than
 * written: a workflow holds one schedule, so two cards are two answers to one
 * question, and approving both in one click would keep whichever the route
 * happened to reach last.
 */
export function proposeSchedule(args: Record<string, unknown>, chatId: string) {
  // `["daily"]` was read as `daily`, `["<id>"]` as the workflow inside it, and
  // a list-wrapped `supersedes` as the card it names. `time` and `weekday` are
  // asked below, only for the kinds that read them: `timeZone` and `hours`
  // are checked for their type by `normalizeScheduleInput` itself.
  const notString = nonStringArg(args, "workflowId", "kind", "supersedes");
  if (notString) return notString;

  const workflowId = String(args.workflowId ?? "").trim();
  const workflow = workflowId ? getWorkflow(workflowId) : null;
  if (!workflow) {
    return text(`No workflow with id "${workflowId}". Call list_workflows.`, true);
  }

  const refusal = scheduleRefusal(workflow);
  if (refusal) return text(`${refusal} Nothing was proposed.`, true);

  const kind = String(args.kind ?? "");
  const raw: Record<string, unknown> = { kind, timeZone: args.timeZone };
  if (kind === "everyHours") raw.hours = args.hours;
  if (kind === "daily" || kind === "weekly") {
    const notTime = nonStringArg(args, "time");
    if (notTime) return notTime;
    const minutes = clockMinutes(args.time);
    if (minutes === null) {
      return text(
        'A daily or weekly schedule needs time as a 24-hour "HH:MM", such as "09:30".',
        true,
      );
    }
    raw.minutes = minutes;
  }
  if (kind === "weekly") {
    const notWeekday = nonStringArg(args, "weekday");
    if (notWeekday) return notWeekday;
    const weekday = WEEKDAY_NAMES.indexOf(String(args.weekday ?? ""));
    if (weekday < 0) {
      return text("A weekly schedule needs weekday, Sunday through Saturday.", true);
    }
    raw.weekday = weekday;
  }

  const now = Date.now();
  const parsed = normalizeScheduleInput(raw, now);
  if (!parsed.ok) return text(parsed.error, true);
  const { spec, timeZone } = parsed.value;

  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  const rival = pending.find(
    (p) => p.kind === "schedule" && proposedScheduleOf(p)?.workflowId === workflow.id,
  );
  if (rival) {
    return text(
      `A schedule for “${workflow.name}” is already waiting (proposalId ` +
        `${rival.id}). Pass that as supersedes to correct it rather than ` +
        "proposing a second one. Nothing was proposed.",
      true,
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const description = describeSchedule(spec, timeZone);
  const input: ProposalInput = {
    kind: "schedule",
    templateId: null,
    // The workflow's own name and nothing around it: every sentence that quotes
    // a proposal title already wraps it in quotation marks, and the card's badge
    // and the decided row's "— scheduled" say what kind it is.
    title: workflow.name,
    task: description,
    promptOverride: null,
    mountId: null,
    folder: null,
    schedule: proposedScheduleBlob(workflow.id, spec, timeZone),
    // `proposeWorkflow`'s reason: no id argument, so the only label this card
    // carries is one handed over from the card it replaced.
    specId: null,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this schedule, and no change to that one.",
      true,
    );
  }

  const existing = getSchedule(workflow.id);
  const first =
    spec.kind === "everyHours"
      ? `${spec.hours} hour(s) after approval`
      : `at ${new Date(nextOccurrence(spec, timeZone, now)).toISOString()}`;
  return text(
    `Proposed putting “${workflow.name}” on a schedule (id ` +
      `${written.proposal.id}): ${description}. Nothing starts until the ` +
      "operator approves it. Once approved, the workflow starts itself at " +
      `every occurrence with nobody present — the first ${first} — under ` +
      "its own workflow-wide limits." +
      (existing
        ? ` It replaces the current schedule: ${describeSchedule(existing.spec, existing.timeZone)}` +
          (existing.paused ? " (paused, and it stays paused)." : ".")
        : "") +
      (superseded
        ? ` It replaces “${superseded.title}”, which is no longer waiting.`
        : "") +
      strandedDependents(chatId, superseded, "schedule"),
  );
}

/**
 * Record one proposal to press Run on a saved workflow, refusing anything
 * approval would refuse.
 *
 * The chat writes two things and nothing else: the text of the inputs the
 * workflow declares, and which of the folders a person saved on it this press
 * works in. Both are frozen on the row, because the card spells them out. The
 * workflow is an id read live at the click, and every block, template, guard,
 * fan-out cap and workflow-wide limit a start runs under is the saved
 * workflow's — there is no argument here that reaches one, and
 * `WorkflowTrigger` has no field one could arrive in.
 *
 * **A workflow that declares no inputs is refused**, and that is what lets
 * this tool exist beside `propose_workflow`. Approving a graph the chat wrote
 * saves it and starts nothing, so that a person opens it and presses Run: two
 * human decisions behind every number in it. A tool that could start any saved
 * workflow would let the chat write a graph on one card and start it on the
 * next, and the second decision would be a tick in a list. A chat-written
 * graph can never declare an input — `proposeWorkflow` passes no `variables` —
 * so a workflow with one is by construction a workflow a person edited and
 * saved in the editor, which is the decision that was to be kept.
 *
 * `values` is refused unless it is an object whose every member is a string,
 * by the member's name: each one is pasted into an unattended agent's
 * instructions, and a list or a number read as text is "1,2" or
 * "[object Object]" in a prompt with nothing said. It is required rather than
 * read as empty when absent, `propose_run`'s rule for a folder: an omitted
 * field is not the answer "every saved default", and `{}` is how that answer
 * is given on purpose.
 *
 * Everything else is `planWorkflowRunProposal`'s, the function the card and
 * the click ask, so the three cannot disagree. A second waiting card for the
 * same workflow is **not** refused, unlike a schedule's: two starts with
 * different values or folders are two pieces of work, and two that would share
 * a folder are settled at the click, where `startWorkflow` starts the first
 * and leaves the second waiting.
 */
export function proposeWorkflowRun(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "workflowId", "supersedes");
  if (notString) return notString;

  if (!isJsonObject(args.values)) {
    return text(
      '"values" has to be an object giving the text for each input by its ' +
        "name from list_workflows — {} to take every saved default; got " +
        `${args.values === undefined ? "nothing" : jsonKind(args.values)}.`,
      true,
    );
  }
  const sent: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(args.values)) {
    // `null` included, which `nonStringArg` reads as "not given": here that
    // would hand the input its saved default under a call that sent something
    // else for it.
    if (typeof value !== "string") {
      return text(
        `"values" holds the text for each input, so "${name}" has to be a ` +
          `string; got ${jsonKind(value)}.`,
        true,
      );
    }
    sent.push([name, value]);
  }
  // `Object.fromEntries` and not assignment onto `{}`, which drops a key
  // called `__proto__` into the prototype setter: kept as an own property,
  // the plan refuses it by name as an input the workflow does not declare.
  const values: Record<string, string> = Object.fromEntries(sent);

  // A choice among the workflow's saved folders and never a path: read here
  // only for its shape, and held to the saved list by `chooseFolder` inside
  // the plan below. Absent and `null` both mean no choice was made, which is
  // an answer only for a workflow that saves at most one.
  let folder: WorkflowFolder | null = null;
  if (args.folder !== undefined && args.folder !== null) {
    if (!isJsonObject(args.folder)) {
      return text(
        `"folder" has to be an object when it is given; got ${jsonKind(args.folder)}.`,
        true,
      );
    }
    const notFolderString = nonStringEntry("folder", args.folder, "mountId", "folder");
    if (notFolderString) return notFolderString;
    const { mountId, folder: within } = args.folder;
    if (typeof mountId !== "string" || typeof within !== "string") {
      return text(
        '"folder" names one of the workflow\'s saved folders by its "mountId" ' +
          'and "folder", exactly as list_workflows gives them; one of the two ' +
          "is missing.",
        true,
      );
    }
    folder = { mountId, folder: within };
  }

  const workflowId = String(args.workflowId ?? "").trim();
  const workflow = workflowId ? getWorkflow(workflowId) : null;
  if (!workflow) {
    return text(`No workflow with id "${workflowId}". Call list_workflows.`, true);
  }

  const plan = planWorkflowRunProposal(
    { workflow_run: proposedWorkflowRunBlob({ workflowId: workflow.id, values, folder }) },
    workflow,
  );
  // The name goes here and not on the refusal: the model named the workflow by
  // id, and the plan's own sentences are also a card's line and a thread
  // note's, which already lead with it.
  if (!plan.ok) {
    return text(`${plan.reason} Nothing was proposed for “${workflow.name}”.`, true);
  }

  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const namedInputs = Object.keys(values);
  const input: ProposalInput = {
    kind: "workflow-run",
    templateId: null,
    // The workflow's own name, `proposeSchedule`'s choice and for its reason:
    // the card's badge and the decided row say what kind it is.
    title: workflow.name,
    // What the chat wrote and nothing resolved: this text is frozen with the
    // row, and a default is the workflow's to change. It is what
    // `list_proposals` and a search of past proposals read; the card draws
    // the values off the blob.
    task:
      namedInputs.length > 0
        ? namedInputs.map((name) => `${name}: ${values[name].trim()}`).join("\n")
        : "No input written: each is left as the workflow saves it.",
    promptOverride: null,
    // Null although a folder may be chosen: these two columns are a run
    // proposal's own workspace, and the choice here is an entry on the
    // workflow's saved list, which the blob holds.
    mountId: null,
    folder: null,
    workflowRun: proposedWorkflowRunBlob({
      workflowId: workflow.id,
      values,
      // The folder as resolved, so a workflow saving exactly one freezes that
      // one rather than "whichever is the only one at the click".
      folder: plan.folder,
    }),
    // `proposeWorkflow`'s reason: no id argument, so the only label this card
    // carries is one handed over from the card it replaced.
    specId: null,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this start, and no change to that one.",
      true,
    );
  }

  // `fromDefault` says the chat did not send the input, not that a default
  // exists: an optional one saved without a default resolves to nothing, and
  // calling that "its saved default" tells the model a person typed text.
  const unsent = plan.inputs.filter((i) => i.fromDefault);
  const defaulted = unsent.filter((i) => i.value !== "").map((i) => i.name);
  const empty = unsent.filter((i) => i.value === "").map((i) => i.name);
  return text(
    `Proposed starting “${workflow.name}” (id ${written.proposal.id}) with ` +
      (namedInputs.length > 0
        ? `the text you wrote for ${namedInputs.join(", ")}`
        : "no input written by you") +
      (defaulted.length > 0
        ? `, and its saved default for ${defaulted.join(", ")}`
        : "") +
      (empty.length > 0 ? `, and ${empty.join(", ")} left empty` : "") +
      (plan.folder
        ? `, in ${mountById(plan.folder.mountId)?.label ?? plan.folder.mountId}` +
          (plan.folder.folder ? `/${plan.folder.folder}` : " (mount root)")
        : "") +
      ". Nothing starts until the operator approves it. Approving presses " +
      "Run on the workflow as it is saved at that moment: its blocks, guards " +
      "and limits are its own, and the card shows the operator every value " +
      "in full." +
      (superseded
        ? ` It replaces “${superseded.title}”, which is no longer waiting.`
        : "") +
      strandedDependents(chatId, superseded, "workflow-run"),
  );
}

/**
 * Record what the chat wants to know, and tell it plainly that it is done.
 *
 * The tool result is the second place — after the description — where "this
 * turn is over" has to be unmissable, and it is the one the model reads
 * *after* deciding to call. It says what was recorded, that no answer is
 * coming here, and what to do instead, because a receipt that only confirms
 * the write reads as a step in a sequence rather than as the end of one.
 *
 * Nothing is appended to the thread. `save_template` does when it creates a
 * template, because that write leaves nothing behind for the operator to act
 * on; a question leaves a row of its own that the chat payload carries, and
 * the answer message quotes the question back — so it survives even the
 * replay a lost session falls back to, without a system message saying twice
 * what the row already says.
 */
export function askOperator(args: Record<string, unknown>, chatId: string) {
  const raw = Array.isArray(args.questions) ? args.questions : [];
  if (raw.length === 0) {
    return text(
      "ask_operator needs at least one question. If you know what to do, " +
        "propose it instead — the operator approves every proposal by hand.",
      true,
    );
  }

  // Bounded against what is *already* open as well as against this call: a
  // turn may call this twice, and a chat whose last turn asked five questions
  // the operator has not read yet does not need five more.
  const open = pendingQuestions(chatId);
  if (open.length + raw.length > MAX_OPEN_QUESTIONS) {
    return text(
      `That would leave ${open.length + raw.length} questions waiting, and the ` +
        `limit is ${MAX_OPEN_QUESTIONS}${
          open.length > 0 ? ` (${open.length} of them already asked)` : ""
        }. A list that long is a form rather than a question, and a form gets ` +
        "skimmed. Ask the ones that change what you would propose, and say the " +
        "rest in your reply.",
      true,
    );
  }

  const questions: QuestionInput[] = [];
  for (const [index, entry] of raw.entries()) {
    const q = (entry ?? {}) as Record<string, unknown>;
    const question = String(q.question ?? "").trim();
    if (!question) return text("Every question needs its text.", true);

    // Refused here because past this the operator is the one refused: the
    // answer message quotes every open question, and `sendChatMessage` turns
    // it away and tells them to shorten words they did not write. Named by
    // position rather than quoted, since quoting it is sending the log back.
    if (question.length > MAX_QUESTION_CHARS) {
      return text(
        `Question ${index + 1} is ${question.length.toLocaleString("en-US")} ` +
          "characters long, and a question can be at most " +
          `${MAX_QUESTION_CHARS.toLocaleString("en-US")} characters: every open question is ` +
          "quoted in full in the message that answers it, and past this that " +
          "message is too long to send. Nothing was asked. Put the long part — " +
          "a log, a diff, a listing — in your reply, or name the file it is in, " +
          "and ask the question on its own.",
        true,
      );
    }

    // Normalized first, so every refusal below counts what would actually be
    // rendered rather than what arrived: twenty distinct choices and twenty
    // copies of one are different mistakes and get different sentences.
    const choices = normalizeChoices(q.choices);
    const allowText = q.allowText !== false;

    if (choices.length > MAX_QUESTION_CHOICES) {
      return text(
        `"${question}" offers ${choices.length} choices, and the most that can ` +
          `be shown is ${MAX_QUESTION_CHOICES}. Past that it is a search rather ` +
          "than a decision — narrow it, or ask it in the open.",
        true,
      );
    }
    // The question cap's reason, for the text the operator answers with
    // rather than the text they answer: a picked choice is quoted as the
    // answer, so an overlong one gets them refused for pressing its button.
    // Named by position and not quoted, for the same reason as above.
    const overlong = choices.findIndex((choice) => choice.length > MAX_CHOICE_CHARS);
    if (overlong !== -1) {
      return text(
        `Choice ${overlong + 1} of question ${index + 1} is ` +
          `${choices[overlong].length.toLocaleString("en-US")} characters long, and a ` +
          `choice can be at most ${MAX_CHOICE_CHARS.toLocaleString("en-US")} characters: ` +
          "the one picked is quoted as the answer in the message that answers the " +
          "question, and past this that message can be too long to send. Nothing " +
          "was asked. Put the detail in your reply and offer a short label for it.",
        true,
      );
    }
    // One choice is not a choice, and the operator has no way to say so — it
    // reads as a decision already taken. Refused rather than quietly turned
    // into free text, because which of the two the model meant is not
    // something this route can know.
    if (choices.length === 1) {
      return text(
        `"${question}" offers one choice, which is not a choice. Offer at ` +
          "least two, or omit choices and let the operator answer in their " +
          "own words.",
        true,
      );
    }
    // The unanswerable question, and the one this route exists to catch: no
    // choices and no typing is a card with nothing on it to press, holding one
    // of the operator's five slots until some later message supersedes it. It
    // is reachable without the model meaning any of it — `choices` sent as a
    // bare string normalizes to none, which is exactly the arrival shape
    // `normalizeChoices` is built to survive — so it is refused by name rather
    // than by turning `allowText` back on, which would answer a different
    // question from the one that was asked.
    if (choices.length === 0 && !allowText) {
      return text(
        `"${question}" offers no choices and does not allow a typed answer, so ` +
          "there is no way to answer it. Offer at least two choices, or leave " +
          "allowText true.",
        true,
      );
    }

    questions.push({
      question,
      choices,
      // True unless the model says otherwise, including when it offers
      // choices: a question the operator cannot answer in their own words is
      // one they answer by ignoring, and a superseded question teaches the
      // model nothing about what it got wrong.
      allowText,
    });
  }

  createQuestions(chatId, questions);

  return text(
    `Recorded ${questions.length} question${questions.length === 1 ? "" : "s"} ` +
      "for the operator. Your turn ends here. Nothing returns their answer to " +
      "you: it arrives as their next message in this conversation, with each " +
      "question quoted above the answer to it. Finish your reply now — say " +
      "what you asked, why it changes what you would propose, and what you " +
      "would propose under each answer — and do NOT call this again.",
  );
}

/**
 * What a `supersedes` argument names, refusing it by name where it names
 * nothing. Shared by every proposal tool that takes one, because the argument
 * is shared.
 *
 * Refused rather than dropped, which is `agentId`'s rule and matters more here:
 * a supersede the model believes it made and this route quietly ignored is the
 * corrected card written *beside* the wrong one, which is two cards for one job
 * and the exact outcome the argument exists to remove. The sentence names both
 * spellings, because the model holds two — its own label and the proposalId
 * that came back — and a refusal that names one sends it to guess the other.
 */
function supersedeTarget(
  proposals: readonly ChatProposalRow[],
  reference: string,
): { ok: true; target: ChatProposalRow } | { ok: false; message: string } {
  const target = proposalByReference(proposals, reference);
  if (target) return { ok: true, target };
  return {
    ok: false,
    message:
      `Nothing in this conversation is called "${reference}", so there is ` +
      "nothing to replace and nothing was proposed. Call list_proposals: " +
      "supersedes takes either the id you gave a proposal or the proposalId " +
      "that came back when you made it.",
  };
}

/**
 * The refusal for a card's task text past `MAX_PROPOSAL_TASK_CHARS`, or null.
 *
 * Names the field and how long it was rather than quoting it, `ask_operator`'s
 * rule: quoting it is sending it back. Refused rather than cut, because a cut
 * brief is a different brief from the one the model wrote and nobody would be
 * told which half the run got.
 */
function cardTextRefusal(field: string, value: string, instead: string) {
  if (value.length <= MAX_PROPOSAL_TASK_CHARS) return null;
  return text(
    `"${field}" is ${value.length.toLocaleString("en-US")} characters, and it can be ` +
      `at most ${MAX_PROPOSAL_TASK_CHARS.toLocaleString("en-US")} characters: the ` +
      `operator reads all of it on the card before approving. ${instead} Nothing ` +
      "was proposed.",
    true,
  );
}

/** One sentence, shared by every proposal tool, because the limit is shared. */
function pendingLimitMessage(count: number): string {
  return (
    `This chat already has ${count} proposals waiting for approval, which is ` +
    `the limit (${MAX_PENDING_PROPOSALS}). A list that long stops getting read ` +
    "before it gets approved. Tell the operator what you would propose next " +
    "and ask them to approve or reject these first, or narrow what you are " +
    "proposing."
  );
}

/**
 * Create a template, or propose rewriting one, by its name, prompt and model
 * and nothing else.
 *
 * The guards are read off the existing row or off `chatGuards()` and written
 * straight back, so there is no argument on this tool that could move one. That
 * is the same division `planProposal` enforces at approval time, applied here
 * because a template the chat could arm would be a route to `--permission-mode`
 * that outlives the conversation — worse than a proposal, which at least gets
 * looked at once before it runs.
 *
 * The model is the third thing rather than a hole in that division, on the
 * ground `agents.ts` states and `planProposal` restates: it moves cost rather
 * than capability, and every cost guard already covers it because the run's
 * spend lands on its own `result` event whatever model produced it.
 *
 * **Creating writes; rewriting proposes.** A new template is written straight
 * away, because nothing names it yet: a run, a workflow block or a schedule
 * reaches a template only by its id, which `createTemplate` mints fresh, and
 * the name another template holds is refused by the index rather than taken
 * over. An existing template is a different thing — it is read live by every
 * workflow block that names it, scheduled ones included, so the text written
 * here would reach agents nobody is watching with no person having read it.
 * So a rewrite is a `template-edit` card holding the text before and after,
 * and the row changes only when the operator approves it
 * (`approveTemplateEditProposal`).
 */
export function saveTemplate(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "prompt", "name", "templateId", "model", "supersedes");
  if (notString) return notString;
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) return text("A template needs a prompt.", true);

  const templateId = String(args.templateId ?? "").trim();
  const existing = templateId ? getTemplate(templateId) : null;
  if (templateId && !existing) {
    return text(
      `No template with id "${templateId}". Call list_templates, or omit ` +
        "templateId to create a new one.",
      true,
    );
  }

  const name = String(args.name ?? "").trim() || existing?.name || "";
  const guards = existing ?? chatGuards();

  // Refused in the model's own turn, `agentRefusal`'s rule: this is the moment
  // it can act on the sentence, and a template that names a model no door will
  // accept is a run refused weeks later with nothing on the page to explain it.
  //
  // Only what the *argument* names. A model carried off the row is a field this
  // tool is preserving rather than writing — the update replaces the template
  // wholesale, so every untouched field passes through here — and refusing a
  // prompt rewrite over a model somebody else chose and an operator has since
  // switched off would be this check deciding something it was told not to.
  // That one is the run door's to refuse, in front of the person starting it.
  const model =
    args.model === undefined ? (existing?.model ?? null) : modelArgument(args.model);
  if (args.model !== undefined) {
    const refusal = modelRefusal(getSettings().modelCatalogue, model);
    if (refusal) return text(refusal, true);
  }
  const input = {
    name,
    prompt,
    mountId: existing?.mountId ?? null,
    folder: existing?.folder ?? null,
    isolate: guards.isolate,
    permissionMode: guards.permissionMode,
    // Carried from the row rather than taken from an argument, and named here
    // for the reason every other field on this object is: the update replaces
    // the template wholesale, so a field this list forgets is a field the chat
    // silently deletes. There is deliberately no argument for it — which agent
    // a template names is one of the facts a person chose, and this tool may
    // write a prompt and nothing else.
    agentId: existing?.agentId ?? null,
    // The one field on this object an argument may move, and the sentence
    // above is why it can: a model decides what a run from this template
    // costs, which every cost guard already covers, and never what it may do.
    // Omitted leaves the row's own answer alone — this update replaces the
    // template wholesale, so a forgotten field is one the chat silently
    // deletes — and the empty string is a real answer that clears it, since
    // `normalizeTemplateInput` reads blank as "names no model".
    model,
    budget: guards.budget,
  };

  // Re-read through the same normaliser the form uses, so a prompt or name this
  // tool accepts is exactly one the operator could have typed.
  const normalized = normalizeTemplateInput(input, {
    agents: currentAgentKnowledge(),
  });
  if (!normalized.ok) return text(normalized.error, true);

  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  if (existing) {
    return proposeTemplateEdit(existing, normalized.value, supersedesRef, chatId);
  }
  if (supersedesRef !== null) {
    return text(
      "supersedes replaces a waiting rewrite of a template, and creating one " +
        "files no card. Pass templateId to correct a rewrite, or leave " +
        "supersedes out to create a template. Nothing was saved.",
      true,
    );
  }

  try {
    const saved = createTemplate(normalized.value);
    // Said in the thread as well as the prompt, because a template the chat
    // made is a saved value the operator did not type, and the model it runs
    // on is the one they would otherwise meet on a bill.
    const onModel = saved.model
      ? ` It runs on ${saved.model}.`
      : " It names no model, so runs from it use your default.";
    appendMessage(
      chatId,
      "system",
      `The chat saved a new template, “${saved.name}”, under your default ` +
        `guard set.${onModel}`,
    );
    return text(
      `Saved template “${saved.name}” (id ${saved.id}). ` +
        `Model: ${saved.model ?? "none, so the operator's default applies"}. ` +
        `Its guards are the operator's default set: ${saved.permissionMode}, ` +
        `${saved.isolate ? "own checkout" : "the operator's own folder"}, ` +
        `${saved.budget.maxIterations ?? "no"} work-cycle limit.`,
    );
  } catch (err) {
    // A duplicate name arrives here as the sentence the form would show.
    return text(err instanceof Error ? err.message : String(err), true);
  }
}

/**
 * File the card that rewrites an existing template, refusing anything the
 * click would refuse.
 *
 * The card freezes the template's name, prompt and model as they read now
 * beside the ones this call asks for, and approval writes the second only
 * while the template still reads as the first — `planTemplateEditProposal`
 * has why, and it is asked here too with the row as it stands, so a rename
 * onto a name another template holds is refused in the model's turn rather
 * than failing the card at the click.
 *
 * `supersedes` may name only another waiting rewrite. A card of this kind
 * carries no label — the tool has no id argument — and replacing a run card
 * would hand it that card's label, which a sibling's `dependsOn` resolves
 * against and which no rewrite can satisfy. A second waiting rewrite of the
 * same template is refused, for the second-schedule-card reason: two cards are
 * two answers to one question, and approving both would write one and then
 * fail the other against text the first had just replaced.
 */
function proposeTemplateEdit(
  existing: RunTemplate,
  value: TemplateInput,
  supersedesRef: string | null,
  chatId: string,
) {
  const edit = {
    templateId: existing.id,
    before: templateTextOf(existing),
    after: templateTextOf(value),
  };
  const plan = planTemplateEditProposal(
    { template_edit: proposedTemplateEditBlob(edit) },
    existing,
    { agents: currentAgentKnowledge() },
    templateHoldingName(edit.after.name, existing.id),
  );
  if (!plan.ok) return text(`${plan.reason} Nothing was proposed.`, true);
  if (
    edit.before.name === edit.after.name &&
    edit.before.prompt === edit.after.prompt &&
    edit.before.model === edit.after.model
  ) {
    return text(
      `The “${existing.name}” template already reads exactly that, so there ` +
        "is nothing to change and nothing was proposed.",
    );
  }

  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(listProposals(chatId), supersedesRef);
    if (!found.ok) return text(found.message, true);
    if (found.target.kind !== "template-edit") {
      return text(
        `“${found.target.title}” is not a template rewrite, and save_template ` +
          "replaces only those. Nothing was proposed.",
        true,
      );
    }
    superseded = found.target;
  }

  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  const rival = pending.find(
    (p) => p.kind === "template-edit" && proposedTemplateEditOf(p)?.templateId === existing.id,
  );
  if (rival) {
    return text(
      `A rewrite of “${existing.name}” is already waiting (proposalId ` +
        `${rival.id}). Pass that as supersedes to correct it rather than ` +
        "proposing a second one. Nothing was proposed.",
      true,
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const input: ProposalInput = {
    kind: "template-edit",
    // Null although the card is about a template: that column is the template
    // a *run* inherits its guards from, and every reader of it means that.
    templateId: null,
    title: existing.name,
    // The new prompt, so `list_proposals` and a search of past proposals read
    // what the card would write. The card draws both texts off the blob.
    task: edit.after.prompt,
    promptOverride: null,
    mountId: null,
    folder: null,
    templateEdit: proposedTemplateEditBlob(edit),
    specId: null,
  };
  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this rewrite, and no change to that one.",
      true,
    );
  }

  const changed = [
    edit.before.name !== edit.after.name ? `renames it “${edit.after.name}”` : "",
    edit.before.prompt !== edit.after.prompt ? "rewrites its prompt" : "",
    edit.before.model !== edit.after.model
      ? edit.after.model
        ? `moves it to ${edit.after.model}`
        : "clears its model, so runs from it use the operator's default"
      : "",
  ].filter(Boolean);
  const listed =
    changed.length > 1
      ? `${changed.slice(0, -1).join(", ")} and ${changed[changed.length - 1]}`
      : changed[0];
  return text(
    `Proposed a change to the “${existing.name}” template (id ` +
      `${written.proposal.id}) that ${listed}. Nothing changes until the ` +
      "operator approves the card, which shows the template's name, prompt " +
      "and model as they are now beside what you wrote. Approving writes " +
      "exactly that, and is refused if the template is edited before then. " +
      "Its guards, folder and agent are left as they are." +
      (superseded ? " It replaces the rewrite waiting before it, which is no longer waiting." : ""),
  );
}

/**
 * Record one proposal, refusing anything that could not later be approved.
 *
 * Deliberately stricter than it has to be. `planProposal` and `createRun` both
 * check these again at approval time and only those checks guard anything —
 * but a proposal that cannot be approved is discovered by a person clicking
 * Approve on a list of twenty, which is the wrong moment and the wrong person.
 * The same reasoning `normalizeTemplateInput` gives for validating at the form.
 */
export function proposeRun(args: Record<string, unknown>, chatId: string, decision: ModelDecision | null) {
  // Every text argument, asked before the first `String()` below reads any of
  // them: an object `task` was a card, and on approval a billed run, whose
  // whole brief was "[object Object]", and a one-element list `supersedes` or
  // `id` was quietly read as the label inside it.
  const notString = nonStringArg(
    args,
    "title",
    "task",
    "templateId",
    "agentId",
    "provider",
    "mountId",
    "folder",
    "supersedes",
    "id",
    "model",
  );
  if (notString) return notString;

  const templateId = String(args.templateId ?? "").trim();
  const template = templateId ? getTemplate(templateId) : null;
  if (templateId && !template) {
    return text(
      `No template with id "${templateId}". Call list_templates and use an id ` +
        "from it, or omit templateId to use the operator's default guard set.",
      true,
    );
  }

  // The agent, refused here as well as at approval for the reason the template
  // above it is: a proposal that cannot be approved is otherwise discovered by
  // a person clicking Approve on a list of twenty. It is the same
  // `agentRefusal` the run door, the template door and every workflow door use,
  // so an agent that has gone is one sentence wherever it is named — and it is
  // a refusal rather than a silent drop, because a run proposed "as the
  // reviewer" and started as nobody is bit-for-bit a run that was never given
  // one.
  const agentId = String(args.agentId ?? "").trim() || null;
  if (agentId !== null) {
    const refusal = agentRefusal(agentId, currentAgentKnowledge());
    if (refusal) return text(`${refusal} Call list_agents for the ids.`, true);
  }

  const title = String(args.title ?? "").trim();
  if (!title) return text("A proposal needs a title.", true);

  const task = String(args.task ?? "").trim();
  if (!task) {
    return text(
      "A proposal needs a task. It is the whole brief the agent gets besides " +
        "the template's own prompt.",
      true,
    );
  }
  const longTask = cardTextRefusal(
    "task",
    task,
    "Point the run at the files, issue or log to read rather than pasting " +
      "them, or split the work into several proposals.",
  );
  if (longTask) return longTask;

  // Null means "whatever the template says". "" is a real answer — the mount
  // root — so the two are never collapsed. See the same note in planProposal.
  const hasMount = args.mountId !== undefined && args.mountId !== null && args.mountId !== "";
  let mountId: string | null = null;
  let folder: string | null = null;

  if (hasMount) {
    mountId = String(args.mountId);
    if (!mountById(mountId)) {
      return text(
        `No workspace mount called "${mountId}". Call list_folders for the ids.`,
        true,
      );
    }
    // `propose_workflow`'s rule, for its reason: `""` is the mount root and a
    // real answer, where an omitted folder is not that answer, and reading one as
    // the other puts the run on the whole mount — the one folder claim that
    // blocks every other run under it, approved in a batch as a card that looks
    // like any other.
    if (args.folder === undefined || args.folder === null) {
      return text(
        "This names a mount and no folder. Pass the folder exactly as " +
          'list_folders gives it, or "" if you really mean the whole ' +
          "workspace, which blocks every other run under it.",
        true,
      );
    }
    folder = String(args.folder);
    try {
      resolveWorkspaceFolder(folder, mountId);
    } catch (err) {
      return text(
        `That folder cannot be used: ${err instanceof Error ? err.message : String(err)}. ` +
          "Use a folder exactly as list_folders gives it.",
        true,
      );
    }
  } else if (String(args.folder ?? "").trim() !== "") {
    // Refused rather than dropped, `list_tasks`' reason: a folder path alone
    // does not say which mount it is on, and a templated proposal would
    // otherwise run in the template's folder under a reply that never says the
    // one the model named was ignored.
    return text(
      `folder "${String(args.folder)}" needs mountId beside it — a folder path ` +
        "alone does not say which mount it is on. Call list_folders for both, " +
        "or leave both out to run where the template says.",
      true,
    );
  } else if (!template) {
    return text(
      "A proposal with no template has to name where it runs. Pass mountId " +
        "and folder from list_folders.",
      true,
    );
  } else if (template.mountId === null) {
    return text(
      `The "${template.name}" template does not name a folder, so this ` +
        "proposal has to. Pass mountId and folder from list_folders.",
      true,
    );
  }

  // The chat's own label, and what it says this run starts after. Checked here
  // rather than only at approval for the reason everything else in this
  // function is: a chain that cannot be wired is otherwise discovered by a
  // person clicking Approve on a list of twenty, and what they are shown then
  // is one proposal failing over a label they never saw.
  const proposals = listProposals(chatId);
  const labels = new Map<string, ChatProposalRow>();
  for (const p of proposals) {
    if (!p.spec_id) continue;
    // A replaced card does not hold its label: the replacement inherits it, and
    // the two can share a `created_at` — so insert order decides this on a uuid
    // tiebreak, and losing it refuses an edge onto a card that is still
    // waiting. `approveRunBatch` carries the same line for the same reason.
    if (p.status === "superseded" && labels.has(p.spec_id)) continue;
    labels.set(p.spec_id, p);
  }

  // The card this one replaces, resolved before anything below reads a label or
  // counts what is waiting: it frees the label it holds and it does not add a
  // card to the panel. The write itself is `createProposalReplacing`, at the
  // bottom, and only there is its status decided — everything here is read.
  const supersedesRef = String(args.supersedes ?? "").trim() || null;
  let superseded: ChatProposalRow | null = null;
  if (supersedesRef !== null) {
    const found = supersedeTarget(proposals, supersedesRef);
    if (!found.ok) return text(found.message, true);
    superseded = found.target;
  }

  // The limit counts cards waiting for a decision, and a replacement does not
  // add one — the same transaction that writes it decides the one it replaces.
  // Counting it would make a chat at the ceiling unable to correct its own
  // cards, and the refusal would tell it to propose fewer, which is the one
  // thing it was already doing.
  const pending = pendingProposals(chatId).filter((p) => p.id !== superseded?.id);
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    return text(pendingLimitMessage(pending.length), true);
  }

  const ownSpecId = String(args.id ?? "").trim() || null;
  if (ownSpecId !== null) {
    if (!SPEC_ID.test(ownSpecId)) {
      return text(
        `"${ownSpecId}" is not a usable id. An id is 1–64 letters, digits, ` +
          "hyphens or underscores.",
        true,
      );
    }
    // Only against what is still undecided: a label reused after the first one
    // has become a run is unambiguous, because a dependency resolves against
    // the batch first and only then against what already started. The card
    // being replaced is undecided as this is read and decided by the time the
    // row is written, so it is excluded here — otherwise re-proposing the same
    // work under the same label, which is the ordinary correction, refuses
    // itself.
    const holder = labels.get(ownSpecId);
    if (holder && holder.id !== superseded?.id && holder.status === "pending") {
      return text(
        "Another proposal waiting for approval in this chat is already " +
          `labelled "${ownSpecId}". Give this one a different id.`,
        true,
      );
    }
  }

  // What the row will end up labelled: a replacement that names no label of its
  // own inherits the one it replaces, so an edge a sibling already wrote
  // against that label still points at a card the operator can approve. The
  // *write* of it is `createProposalReplacing`'s, which is the only caller-proof
  // place for it; this is the same value, read here because the checks below
  // need to know the label before the row exists.
  const specId = ownSpecId ?? superseded?.spec_id ?? null;

  // Absent is "starts at once" and anything else that is not a list is
  // refused, `planEmission`'s rule: the list sent as a JSON string, read as
  // absent, is a card with no "starts after" line and a run started on top of
  // the one it was told to wait for.
  if (args.dependsOn !== undefined && args.dependsOn !== null && !Array.isArray(args.dependsOn)) {
    return text(
      "dependsOn is not a list. It has to be a list of {id, edge} objects " +
        "naming other proposals in this chat, or left out for a run that " +
        "starts once approved.",
      true,
    );
  }
  const dependsOn: ProposalDependency[] = [];
  for (const [at, raw] of (Array.isArray(args.dependsOn) ? args.dependsOn : []).entries()) {
    const d = (raw ?? {}) as Record<string, unknown>;
    // `["first"]` was read as the label inside it: an edge onto a card the
    // model never named, which is a run told to wait for the wrong thing.
    const notEntryString = nonStringEntry(`dependsOn entry ${at + 1}`, d, "id", "edge");
    if (notEntryString) return notEntryString;
    const on = String(d.id ?? "").trim();
    if (specId !== null && on === specId) {
      return text("A proposal cannot start after itself.", true);
    }
    const target = labels.get(on);
    if (!target) {
      return text(
        `This is set to start after "${on}", which is not a proposal in this ` +
          "chat. Give the earlier proposal an id and name that one, or call " +
          "list_proposals for the ids already used.",
        true,
      );
    }
    // The card this call is replacing, named as something to wait for. Refused
    // here rather than left to approval, where it arrives as "superseded and
    // never became a run" about a row this same call decided: the label either
    // belongs to this proposal by inheritance — which is starting after itself
    // — or belongs to a card that is about to stop existing as a run.
    if (superseded && target.id === superseded.id) {
      return text(
        `This replaces "${on}", so it cannot also start after it. Drop it from ` +
          "dependsOn, or propose the two separately.",
        true,
      );
    }
    // A card that starts a saved workflow holds a label the way the two below
    // do, by inheriting it, and is refused under `unresolvedDependency`'s own
    // words for it: approving it does start agents, a whole graph of them,
    // and no one run an edge could name.
    if (target.kind === "workflow-run") {
      return text(
        `"${on}" is a proposal to start a saved workflow: approving it presses ` +
          "Run on that workflow rather than starting one run, so nothing can " +
          "start after it. Name a run proposal, or drop it from dependsOn.",
        true,
      );
    }
    // A workflow or schedule card holds a label only by inheriting it from a
    // run card it replaced, and approving one saves something rather than
    // starting a run — so the click would refuse this card by name, in
    // `unresolvedDependency`'s words. Asked before the status checks, for that
    // function's reason: what the card is decides whether it could ever be a
    // run at all.
    if (target.kind !== "run") {
      const saves = target.kind === "workflow" ? "a graph" : "a schedule";
      return text(
        `"${on}" is a ${target.kind} proposal: approving it saves ${saves} ` +
          "rather than starting a run, so nothing can start after it. Name a " +
          "run proposal, or drop it from dependsOn.",
        true,
      );
    }
    if (target.status === "rejected" || target.status === "failed") {
      return text(
        `"${on}" was ${target.status} and never became a run, so nothing can ` +
          "start after it.",
        true,
      );
    }
    // A card that was replaced never becomes a run of its own, so an edge onto
    // it is one the operator's click would fail by name. The replacement
    // usually inherits the label, in which case `labels` resolved to the
    // replacement and this never fires; what reaches here is an edge onto a
    // label the correction deliberately dropped.
    if (target.status === "superseded") {
      return text(
        `"${on}" was replaced by another proposal and never became a run, so ` +
          "nothing can start after it. Name the proposal that replaced it — " +
          "call list_proposals for its id.",
        true,
      );
    }
    if (dependsOn.some((existing) => existing.specId === on)) {
      return text(
        `"${on}" is named twice, so it is unclear which condition applies.`,
        true,
      );
    }
    const edge = String(d.edge ?? "");
    if (!(DEPENDENCY_EDGES as readonly string[]).includes(edge)) {
      return text(
        `Starting after "${on}" needs a condition: ${DEPENDENCY_EDGES.join(" or ")}.`,
        true,
      );
    }
    dependsOn.push({
      specId: on,
      edge: edge as DependencyEdge,
      // `=== true` for the reason `POST /api/runs` reads it that way: it
      // decides which branch a billed agent commits to, so anything else off
      // the wire must fail safe.
      continueBranch: d.continueBranch === true,
    });
  }

  // Carrying a branch on needs a checkout at both ends, and at most one of
  // them. `admitDependencies` refuses both of these as well, but it does so
  // when the operator clicks and in terms of run ids they have never seen —
  // and the second one is not even a mistake the model can see it made, since
  // isolation is on a guard set it never chose.
  const continuing = dependsOn.filter((d) => d.continueBranch);
  if (continuing.length > 1) {
    return text(
      `This is set to carry on the branch of both "${continuing[0].specId}" and ` +
        `"${continuing[1].specId}". A run can only continue one branch.`,
      true,
    );
  }
  if (continuing.length === 1) {
    const predecessor = labels.get(continuing[0].specId)!;
    const flat = [
      { label: "This proposal", guards: template ?? chatGuards() },
      {
        label: `"${continuing[0].specId}"`,
        // An untemplated predecessor by the set its card froze, the one
        // `approveProposal` starts it under: today's default answers about a
        // run that will not exist if the operator changed it since.
        guards: predecessor.template_id
          ? (getTemplate(predecessor.template_id) ?? chatGuards())
          : (proposalGuards(predecessor) ?? chatGuards()),
      },
    ].find((end) => !end.guards.isolate);
    if (flat) {
      return text(
        `${flat.label} works directly in the folder rather than in a checkout ` +
          "of its own, so there is no branch to carry on. Both runs need guards " +
          "that isolate — a template that does, or ask the operator to change " +
          "the default guard set.",
        true,
      );
    }
    // The third condition `admitDependencies` refuses, and the one it is worst
    // at refusing: a rival is another *proposal*, so what the operator is shown
    // at the click is two run ids for two cards, and — since a proposal that
    // fails to start is terminal — one of the cards is gone. Asked here after
    // the guard check above, because with no branch at either end there is
    // nothing for a rival to be claiming. The card being replaced is no rival,
    // for the reason it does not count against the pending limit: it is
    // decided in the same transaction that writes this one, and counted it
    // refuses the correction of any card that carries a branch on.
    const rival = rivalContinuation(
      continuing[0].specId,
      continuing[0].edge,
      proposals.filter((p) => p.id !== superseded?.id).map((p) => ({
        specId: p.spec_id,
        title: p.title,
        status: p.status,
        dependsOn: proposalDeps(p),
      })),
    );
    if (rival) {
      const named = rival.specId ? `"${rival.specId}"` : `“${rival.title}”`;
      const instead = rival.specId
        ? `Start this one after "${rival.specId}" instead, or drop `
        : "That one carries no id, so nothing can be chained behind it: drop ";
      return text(
        `${named} is already waiting to carry on "${continuing[0].specId}"'s ` +
          "branch, and two runs cannot extend the same one unless one starts only " +
          `on success and the other only on failure. ${instead}` +
          "continueBranch so this one cuts a branch of its own.",
        true,
      );
    }
  }

  const notPrompt = nonStringArg(args, "promptOverride");
  if (notPrompt) return notPrompt;
  const promptOverride = String(args.promptOverride ?? "").trim() || null;

  // Checked against a list of models, unlike every version of this route before
  // `settings.modelCatalogue` existed. The objection that kept it free text was
  // that a list *this build* knows would refuse whatever ships next month, and
  // it stood for as long as the list would have been this build's; the one it
  // reads now is the operator's, and an id they have not got is a card that
  // starts a run which dies at its first spawn. What has not changed is what
  // this can refuse *for*: the model reaches `--model` and nothing else, so
  // this is validation and never a guard.
  //
  // Refused here and **not** again at the click. `docs/agent/chat.md` sorts a
  // proposal's fields by whether they decide something about the run: a model
  // switched off between the write and the press changes what the run costs,
  // which every guard on the card already measures rather than being set by,
  // and nothing about what it may do — so it sits with `task_ids` on the side
  // that never refuses an approval, not with `template_id` on the side that
  // does. Refusing there would be terminal for every member of the batch.
  //
  // Blank is "named none": whitespace must not become `--model "  "`.
  //
  // Judged against the list of the provider the card names, once that is
  // known below — a Codex slug is on the Codex list and never on the Claude
  // one, and the reverse.
  const model = modelArgument(args.model);

  // Narrowed against the list `POST /api/runs` narrows against, for its reason:
  // a value nothing recognises must not become a run that quietly spawned
  // Claude Code instead. Absent is the ordinary run and stays null.
  const providerRaw = String(args.provider ?? "").trim();
  if (providerRaw && !(RUN_PROVIDERS as readonly string[]).includes(providerRaw)) {
    return text(
      `Unknown provider "${providerRaw}". Use one of ${RUN_PROVIDERS.join(", ")}, ` +
        "or omit it for the ordinary Claude Code run.",
      true,
    );
  }
  const provider = (providerRaw || null) as RunProviderDTO | null;
  // Refused rather than dropped: `planProposal` would drop it, and a card
  // saying "on claude-opus-5-5" over a run that starts on Codex's default is
  // a card that says something false.
  // The same reason one field over: an agent's prompt reaches only Claude
  // Code's `--agent`, so a card saying "as the reviewer" over a Codex run is a
  // run that is not the reviewer, which the agent door refuses everywhere else.
  if (provider === "codex" && agentId) {
    return text(
      "A Codex run cannot be started as a saved agent — the agent's prompt " +
        "reaches Claude Code only. Drop agentId, or drop provider.",
      true,
    );
  }
  // Refused at the tool rather than left to the click, which refuses it too:
  // a card for a provider nobody is signed into is discovered by a person
  // pressing Approve.
  if (provider === "local" && !getLocalSignIn()) {
    return text(
      "The local provider is signed out, so a local run could not start. Ask " +
        "the operator to sign in under Settings, or drop provider.",
      true,
    );
  }
  if (provider === "local" && model) {
    return text(
      `A local run cannot take ${model}: its server knows none of the listed ` +
        "ids, and it runs the model the operator signed in with. Omit model.",
      true,
    );
  }
  if (provider !== "local") {
    const modelProblem =
      provider === "codex"
        ? modelRefusal(getSettings().codexModelCatalogue, model, "codex")
        : modelRefusal(getSettings().modelCatalogue, model);
    if (modelProblem) return text(modelProblem, true);
  }
  // Here as well as at the click, so the model can act on it while it is
  // still writing the card. The guards are the ones the run would start under
  // — the template's, or the default set this proposal is about to freeze.
  const terminus = providerTerminusRefusal(
    provider,
    template ? template.budget : chatGuards().budget,
  );
  if (terminus) {
    return text(
      `${terminus} ${template ? `The "${template.name}" template has` : "The operator's default guard set has"} ` +
        "neither. Name a template that does, or ask the operator.",
      true,
    );
  }

  // The board rows this run is for, refused here for the template's and the
  // agent's reason and gating nothing at the click, unlike either of them: a
  // proposal that named a task nobody can find is discovered by a person
  // reading a card, which is the wrong moment, but a task *deleted* between the
  // proposal and the press changes nothing about the run and must not refuse
  // the approval. `readTaskLinks` owns the rule and the wording so a chat and a
  // block say the same thing — including the refusal of a brief that names a
  // task this run would not be linked to, which is the one that keeps a run
  // from doing three tasks' work and closing one. A closed task is accepted —
  // see docs/agent/taskboard.md.
  //
  // Read on every proposal rather than only when ids were named, because the
  // failure is precisely the proposal that named none and put tasks in its text.
  //
  // `localRun` is the card's provider, for the orchestrator block's reason: a
  // task a frontier review marked needs-frontier is refused here by name, where
  // the chat can still act on it, and nothing at the click would stop the
  // local run claiming it.
  const board = currentTaskKnowledge();
  const links = readTaskLinks(
    args,
    [title, task, promptOverride ?? ""].join("\n"),
    board,
    { localRun: provider === "local" },
  );
  if (!links.ok) return text(`${links.reason} Nothing was proposed.`, true);
  const taskIds = links.taskIds;

  // The decider only ever answers where the chat named none, so this fills
  // the proposal's own rung rather than outranking anything on it; the note
  // goes on the card either way.
  const proposedModel = model ?? decision?.model ?? null;

  const input: ProposalInput = {
    templateId: template ? template.id : null,
    agentId,
    model: proposedModel,
    modelNote: decision?.note ?? null,
    provider,
    taskIds,
    title,
    task,
    promptOverride,
    mountId,
    folder,
    // Only the model's own. Null lets `createProposalReplacing` hand over the
    // label of the card being replaced, so one function decides it.
    specId: ownSpecId,
    dependsOn,
  };

  const written = superseded
    ? createProposalReplacing(chatId, input, superseded.id)
    : { ok: true as const, proposal: createProposal(chatId, input) };
  if (!written.ok) {
    return text(
      `${written.reason} You named "${supersedesRef}", and nothing was ` +
        "proposed — not this run, and no change to that one. Say what " +
        "happened; if the work is still worth doing, propose it as a new run " +
        "saying what you would have changed.",
      true,
    );
  }
  const proposal = written.proposal;

  const guards = template
    ? `template "${template.name}"${promptOverride ? ", with a prompt you rewrote" : ""}`
    : "the operator's default guard set";
  // Said outside the guard clause, because an agent bounds nothing — the same
  // separation the run page and the workflow canvas make, so this app never
  // words it as though naming one narrowed anything.
  const asAgent = agentId
    ? ` It runs as ${currentAgentKnowledge().get(agentId)?.name ?? "the agent you named"}.`
    : "";
  // Outside the guard clause for the agent's reason, and said back at all
  // because what a named model displaces is the operator's own default — so it
  // is a fact the reply should carry rather than one the operator meets on a
  // bill. Silent where none was named: the card draws no row there either.
  const onModel = model
    ? ` It runs on ${model}.`
    : proposedModel
      ? ` It runs on ${proposedModel}, which the model decider picked; the card says so.`
      : "";
  const onProvider =
    provider && provider !== "claude"
      ? ` It is spawned as ${RUN_PROVIDER_LABEL[provider]}, and the card says so.`
      : "";
  // Said back for the model's reason and with the model's caveat: it is a fact
  // the operator should meet on the card rather than work out. Every title, so
  // a model that meant three tasks can see whether it linked three. Worded so
  // nothing reads as a close: the run claims them when it starts and closes each
  // itself, and a reply reading as though finishing closed them is what would
  // make a model stop filing the follow-up.
  const forTask =
    taskIds.length > 0
      ? ` It is for ${taskIds
          .map((id) => `“${board.get(id)?.title ?? id}”`)
          .join(", ")} on the board; the run claims ${
          taskIds.length === 1 ? "that task" : `all ${taskIds.length}`
        } when it starts and can close only ${
          taskIds.length === 1 ? "it" : "those"
        }.`
      : "";
  const after =
    dependsOn.length === 0
      ? ""
      : ` It starts after ${dependsOn
          .map(
            (d) =>
              `"${d.specId}" (${d.edge}${d.continueBranch ? ", on its branch" : ""})`,
          )
          .join(" and ")} — say so, because both have to be approved in the ` +
        "same click unless the earlier one has already started.";
  // Said back because the operator sees one card where the model wrote two, and
  // the model's reply is the only place the *first* one is accounted for at all
  // — a reply that describes this as a new proposal reads as work added rather
  // than work corrected. The inherited label is named for `after`'s reason: it
  // is what a sibling's dependsOn resolves against.
  const replacing = superseded
    ? ` It replaces “${superseded.title}”, which is no longer waiting` +
      (ownSpecId === null && specId !== null
        ? ` and whose id "${specId}" this one now carries.`
        : ".")
    : "";
  return text(
    `Proposed "${title}" (id ${proposal.id}) under ${guards}.${asAgent}${onModel}${onProvider}${forTask}${replacing}${after} ` +
      "It is waiting for the operator to approve it; nothing is running.",
  );
}

/**
 * The model decider's verdict for a proposal, or null where it is off or the
 * proposal is not its to answer. Reads the arguments `proposeRun` will
 * validate, without validating them: a proposal that is then refused costs one
 * wasted local call, which is cheaper than threading an await through the
 * checks.
 */
export async function proposalModelDecision(args: Record<string, unknown>): Promise<ModelDecision | null> {
  // `proposeRun` refuses each of these by name before it reads the verdict, so
  // asking the decider about one read through `String()` is a local call spent
  // on a card that is never written.
  if (nonStringArg(args, "model", "templateId", "agentId", "provider", "title", "task")) return null;
  const templateId = String(args.templateId ?? "").trim();
  const template = templateId ? getTemplate(templateId) : null;
  const agentId = String(args.agentId ?? "").trim();
  const agent = agentId ? getAgent(agentId) : null;
  const provider = String(args.provider ?? "").trim() || null;
  const applies = deciderApplies({
    provider,
    named: modelArgument(args.model),
    templateModel: template?.model,
    agentModel: agent?.model,
  });
  const title = String(args.title ?? "").trim();
  const task = String(args.task ?? "").trim();
  // And a task past the cap, which `proposeRun` refuses for the same reason.
  if (!applies || !task || task.length > MAX_PROPOSAL_TASK_CHARS) return null;
  return decideRunModel({
    task: title ? `${title}\n\n${task}` : task,
    agent: agent?.name ?? null,
    template: template?.name ?? null,
    provider,
  });
}
