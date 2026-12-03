import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { runLoopsEnded } from "../../../../../lib/runLoopsEnded";
import type { ProposalInput } from "../../../../../lib/chat";
import type { BudgetPolicy } from "../../../../../lib/budget";

/**
 * Approving a chat proposal refuses a fraction guard with nothing to read, and
 * leaves the proposal pending.
 *
 * `planProposal` takes the run's budget from the template or from the guard set
 * the card froze, and either can hold `maxWeeklyFraction`/`maxSessionFraction`
 * (`PUT /api/settings` accepts both on `chatDefaultGuards.budget`). `createRun`
 * does not ask whether that window can be read and the pre-cycle guard only
 * records it (`RUN_ENFORCEABLE_CODES`), so an approval on an install with no
 * reading started a run whose guard was never evaluated. The click is a person
 * with an error channel, so it refuses, as `POST /api/runs` does.
 *
 * Route-level because the gap was between the route and the batch: the route
 * fetches the readings and `approveRunBatch` judges with them, and a unit test
 * of either half passes with the other missing. Its own file with `DATA_DIR`
 * named before the first import, for `runOrigin.test.ts`'s reason: `config.ts`
 * is read at module load. The fleet is paused, so a run a regression lets
 * through is held in `waiting` rather than spawned.
 *
 * The workflow-run cases at the foot are here for the same reason: what they
 * pin is between the route and `startWorkflow` — that the text a card froze
 * is the text the instance's blocks hold, and which refusal fails a card for
 * good and which leaves it to be approved again. The paused fleet is what lets
 * them press Run for real: every member is created and held.
 */

type Answer = { status: number; body: Record<string, unknown> };

let root: string;
let mountId: string;
let budgetOf: () => BudgetPolicy;
let withGuards: (budget: Partial<BudgetPolicy>) => void;
let propose: (over?: Partial<ProposalInput>) => { chatId: string; id: string };
let approve: (chatId: string, ids: string[]) => Promise<Answer>;
let reject: (chatId: string, ids: string[]) => Promise<Answer>;
let statusOf: (proposalId: string) => string;
let runsFor: (proposalId: string) => number;
let makeTemplate: (budget: Partial<BudgetPolicy>) => string;
let setReading: (weeklyCostLimit: number | null) => void;

const WEEKLY = /^“[^”]+”: A weekly-fraction guard is set but that window has no reading/;

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-chat-approve-route-")));
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  // An empty home, so a Codex run has no sign-in and therefore no reading,
  // whatever this machine's own `~/.codex` holds.
  process.env.CODEX_HOME = path.join(root, "codex");
  process.env.WORKSPACE_ROOTS = `Scratch=${path.join(root, "workspace")}`;
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  const config = await import("../../../../../lib/config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  mountId = config.WORKSPACE_MOUNTS[0].id;
  (await import("../../../../../lib/fleet")).setFleetPaused(true);
  const settings = await import("../../../../../lib/settings");
  // No network here, so the Claude reading is whatever Settings holds.
  settings.saveSettings({ planUsageFromApi: false });
  const chat = await import("../../../../../lib/chat");
  const templates = await import("../../../../../lib/templates");
  const { db } = await import("../../../../../lib/db");
  const { POST } = await import("./route");

  budgetOf = () => settings.chatGuards().budget;
  withGuards = (budget) => {
    const guards = settings.chatGuards();
    settings.saveSettings({
      chatDefaultGuards: { ...guards, budget: { ...guards.budget, ...budget } },
    });
  };

  let serial = 0;
  propose = (over = {}) => {
    const thread = chat.createChat();
    // One folder each, so no case contends for a checkout and what it asserts
    // is the guard's refusal and nothing about occupancy.
    const folder = `project-${serial++}`;
    fs.mkdirSync(path.join(root, "workspace", folder), { recursive: true });
    const proposal = chat.createProposal(thread.id, {
      templateId: null,
      title: `Task ${serial}`,
      task: "Do the thing.",
      promptOverride: null,
      mountId,
      folder,
      ...over,
    });
    return { chatId: thread.id, id: proposal.id };
  };
  makeTemplate = (budget) =>
    templates.createTemplate({
      name: `Guarded ${serial++}`,
      prompt: "Work carefully.",
      mountId,
      folder: "",
      isolate: false,
      permissionMode: "plan",
      agentId: null,
      model: null,
      budget: { ...budgetOf(), ...budget },
    }).id;
  statusOf = (proposalId) => chat.getProposal(proposalId)!.status;
  runsFor = (proposalId) =>
    (
      db().prepare("SELECT COUNT(*) AS n FROM runs WHERE origin_ref = ?").get(proposalId) as {
        n: number;
      }
    ).n;
  setReading = (weeklyCostLimit) => settings.saveSettings({ weeklyCostLimit });

  const post = async (chatId: string, action: string, ids: string[]): Promise<Answer> => {
    const res = await POST(
      new Request(`http://localhost/api/chat/${chatId}/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, ids }),
      }),
      { params: Promise.resolve({ id: chatId }) },
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  approve = (chatId, ids) => post(chatId, "approve", ids);
  reject = (chatId, ids) => post(chatId, "reject", ids);
});

afterEach(() => {
  setReading(null);
  withGuards({ maxWeeklyFraction: null, maxSessionFraction: null });
});

after(async () => {
  // A run a regression let through is only held, but wait out anything that
  // started before the directory it works in is removed, leaving the handle
  // open for `runLoopsEnded`'s reason.
  await runLoopsEnded();
  delete process.env.WORKSPACE_ROOTS;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("POST /api/chat/[id]/proposals — a local model the server does not serve", () => {
  const realFetch = globalThis.fetch;
  let asked: string[];

  before(async () => {
    const { saveLocalSignIn } = await import("../../../../../lib/localProvider");
    saveLocalSignIn({ baseUrl: "http://local.invalid:1", token: null, model: "old-weights", contextTokens: null });
  });
  beforeEach(() => {
    asked = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: "new-weights" }] }), { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("refuses a pending local run with the ids the server serves, and leaves it pending", async () => {
    const { chatId, id } = propose({ provider: "local" });
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(String(answer.body.error), /does not serve old-weights; it serves: new-weights/, reason);
    assert.equal(statusOf(id), "pending", reason);
    assert.equal(runsFor(id), 0, reason);
  });

  it("asks the server nothing for a click with no local run in it", async () => {
    const { chatId, id } = propose();
    const answer = await approve(chatId, [id]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(asked, []);
  });

  it("asks the server nothing about a local proposal that was already decided", async () => {
    const { chatId, id } = propose({ provider: "local" });
    const { db } = await import("../../../../../lib/db");
    db().prepare("UPDATE chat_proposals SET status = 'approved' WHERE id = ?").run(id);
    const answer = await approve(chatId, [id]);
    assert.deepEqual(asked, [], `answered ${answer.status} ${JSON.stringify(answer.body)}`);
    assert.doesNotMatch(String(answer.body.error ?? ""), /does not serve/);
  });
});

describe("POST /api/chat/[id]/proposals — a fraction guard with nothing to read", () => {
  it("approves a proposal whose guards carry no fraction, as it always did", async () => {
    const { chatId, id } = propose();
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(id), "approved", reason);
    assert.equal(runsFor(id), 1, reason);
  });

  it("refuses a frozen weekly fraction, starts nothing and leaves the proposal pending", async () => {
    withGuards({ maxWeeklyFraction: 0.5 });
    const { chatId, id } = propose();
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(String(answer.body.error), WEEKLY, reason);
    assert.match(String(answer.body.error), /Nothing was decided/, reason);
    assert.equal(statusOf(id), "pending", `${reason}: the proposal was decided`);
    assert.equal(runsFor(id), 0, `${reason}: a run started with its guard unread`);
  });

  it("refuses a frozen session fraction in the 5-hour window's words", async () => {
    withGuards({ maxSessionFraction: 0.5 });
    const { chatId, id } = propose();
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(
      String(answer.body.error),
      /A session-fraction guard is set but the 5-hour window has no reading/,
      reason,
    );
    assert.equal(statusOf(id), "pending", reason);
    assert.equal(runsFor(id), 0, reason);
  });

  it("refuses a templated proposal by the template's budget, which is read live", async () => {
    const templateId = makeTemplate({ maxWeeklyFraction: 0.5 });
    const { chatId, id } = propose({ templateId });
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(String(answer.body.error), WEEKLY, reason);
    assert.equal(statusOf(id), "pending", reason);
    assert.equal(runsFor(id), 0, reason);
  });

  it("starts the same proposal on the next click once the window has a reading", async () => {
    withGuards({ maxWeeklyFraction: 0.5 });
    const { chatId, id } = propose();
    assert.equal((await approve(chatId, [id])).status, 400);

    setReading(100);
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(id), "approved", reason);
    assert.equal(runsFor(id), 1, reason);
  });

  it("reads a Codex proposal against Codex's windows, not the Claude reading beside them", async () => {
    // A reading for Claude's week and none for Codex's: a door that asked only
    // `currentSnapshot()` would admit this run.
    setReading(100);
    withGuards({ maxWeeklyFraction: 0.5 });
    const { chatId, id } = propose({ provider: "codex" });
    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(String(answer.body.error), /Codex's weekly window has no reading/, reason);
    assert.equal(statusOf(id), "pending", reason);
    assert.equal(runsFor(id), 0, reason);
  });

  it("refuses the whole click when one proposal in it is unreadable, deciding none of them", async () => {
    // Refusing one member inside the batch would fail whatever depends on it
    // terminally while it stayed pending, so the click is the unit.
    const plainTemplate = makeTemplate({ maxWeeklyFraction: null });
    const plain = propose({ templateId: plainTemplate });
    const guardedTemplate = makeTemplate({ maxWeeklyFraction: 0.5 });
    const guarded = propose({ templateId: guardedTemplate });
    // Proposals of one chat, so one click holds both.
    const { chatId } = plain;
    const { db } = await import("../../../../../lib/db");
    db().prepare("UPDATE chat_proposals SET chat_id = ? WHERE id = ?").run(chatId, guarded.id);

    const answer = await approve(chatId, [plain.id, guarded.id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(String(answer.body.error), WEEKLY, reason);
    assert.equal(statusOf(plain.id), "pending", `${reason}: the readable one was decided`);
    assert.equal(statusOf(guarded.id), "pending", reason);
    assert.equal(runsFor(plain.id) + runsFor(guarded.id), 0, reason);
  });

  it("still lets a person reject a proposal whose guard cannot be read", async () => {
    withGuards({ maxWeeklyFraction: 0.5 });
    const { chatId, id } = propose();
    const answer = await reject(chatId, [id]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(statusOf(id), "rejected");
  });
});

describe("POST /api/chat/[id]/proposals — a proposal to start a saved workflow", () => {
  const ISSUE = { name: "issue", label: "Issue link", required: true, defaultValue: "" };
  const BRANCH = { name: "branch", label: "", required: false, defaultValue: "main" };

  let workflows: typeof import("../../../../../lib/workflows");
  let chat: typeof import("../../../../../lib/chat");
  let chatDTO: typeof import("../../dto").chatDTO;
  let serial = 0;

  before(async () => {
    workflows = await import("../../../../../lib/workflows");
    chat = await import("../../../../../lib/chat");
    chatDTO = (await import("../../dto")).chatDTO;
  });

  /** A saved workflow of one run block in a folder of its own, asking for two inputs. */
  function saveWorkflow(variables: unknown[] = [ISSUE, BRANCH], task = "Fix {{issue}} on {{branch}}.") {
    const folder = `flow-${serial++}`;
    fs.mkdirSync(path.join(root, "workspace", folder), { recursive: true });
    const parsed = workflows.normalizeWorkflowInput(
      {
        name: `Triage ${serial}`,
        graph: { nodes: [{ id: "a", name: "Fix", mountId, folder, task }], edges: [] },
        instanceBudget: null,
        variables,
      },
      workflows.currentKnowledge(),
    );
    if (!parsed.ok) throw new Error(`fixture refused at the door: ${parsed.error}`);
    return workflows.createWorkflow(parsed.value);
  }

  /** A card for it, as `propose_workflow_run` writes one. */
  function proposeStart(chatId: string, workflow: { id: string; name: string }, values: Record<string, string>) {
    return chat.createProposal(chatId, {
      kind: "workflow-run",
      templateId: null,
      title: workflow.name,
      task: "",
      promptOverride: null,
      mountId: null,
      folder: null,
      workflowRun: workflows.proposedWorkflowRunBlob({ workflowId: workflow.id, values, folder: null }),
    }).id;
  }

  const instancesOf = (workflowId: string) => workflows.findInstances({ workflowId }).instances;
  const cardOf = (chatId: string, id: string) =>
    chatDTO(chat.getChat(chatId)!).proposals.find((p) => p.id === id)!;

  it("starts the workflow with the values the card froze, and records the press it became", async () => {
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const id = proposeStart(chatId, workflow, { issue: " #12 " });

    // The card shows every input as the click will fill it, the default marked.
    assert.deepEqual(cardOf(chatId, id).workflowRun, {
      workflowId: workflow.id,
      workflowName: workflow.name,
      folder: null,
      values: [
        { name: "issue", label: "Issue link", value: "#12", fromDefault: false },
        { name: "branch", label: "", value: "main", fromDefault: true },
      ],
      // The fixture saves no workflow-wide limit, and the card has to say so:
      // this click is the press, and nothing bounds what the graph spends.
      limitOff: true,
      refusal: null,
    });

    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(id), "approved", reason);

    const [instance] = instancesOf(workflow.id);
    assert.ok(instance, `${reason}: no press of Run was made`);
    // The text an agent is started with, which is the whole point of the card.
    assert.equal(instance.graph.nodes[0].task, "Fix #12 on main.");
    assert.deepEqual(instance.variableValues, [
      { name: "issue", label: "Issue link", value: "#12" },
      { name: "branch", label: "", value: "main" },
    ]);
    assert.equal(instance.nodes.length, 1, "the block's run was created");

    const settled = chat.getProposal(id)!;
    assert.equal(settled.workflow_id, workflow.id);
    assert.equal(settled.instance_id, instance.id);
    assert.equal(settled.run_id, null);
    assert.deepEqual(answer.body.startedWorkflows, [
      { workflowId: workflow.id, instanceId: instance.id, name: workflow.name },
    ]);
    assert.deepEqual(answer.body.started, [], "a workflow started is not a run queued");
    assert.equal(cardOf(chatId, id).instanceId, instance.id);
    assert.match(
      chat.listMessages(chatId).at(-1)!.text,
      /^Started 1 workflow\(s\) with the inputs proposed\./,
    );

    // Which gate the press came through is recorded on the instance, not
    // deduced from a card that may be gone: a press a chat's card made is not
    // one a person typed on the workflow's page, and the row has to say which.
    assert.equal(instance.proposalId, id);
    // Deleting a chat takes its proposals by cascade.
    (await import("../../../../../lib/db")).db().prepare("DELETE FROM chat_sessions WHERE id = ?").run(chatId);
    assert.equal(chat.getProposal(id), null, "the fixture's card outlived its chat");
    assert.equal(workflows.getInstance(instance.id)?.proposalId, id, "the record went with the chat");
  });

  it("lets the chat read the patch of a run its own approved start created, and no other chat", async () => {
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const id = proposeStart(chatId, workflow, { issue: "#12" });
    const answer = await approve(chatId, [id]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const [instance] = instancesOf(workflow.id);
    const runId = instance.nodes[0].runId;

    // `get_run_diff`'s scope. The card settles onto an instance and no run, so
    // a scope that read `run_id` alone told the chat it had not started the
    // work its own card started.
    assert.equal(chat.chatOwnsRun(chatId, runId), true);
    assert.equal(chat.chatOwnsRun(chat.createChat().id, runId), false);
  });

  it("starts one workflow for a card named twice in one click, and reports no failure", async () => {
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const id = proposeStart(chatId, workflow, { issue: "#12" });

    const answer = await approve(chatId, [id, id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(instancesOf(workflow.id).length, 1, reason);
    assert.equal((answer.body.startedWorkflows as unknown[]).length, 1, reason);
    // The second mention used to approve nothing and then report the card as
    // failed, "approved and no longer waiting", beside the start it had made.
    assert.deepEqual(answer.body.failed, [], reason);
    assert.doesNotMatch(chat.listMessages(chatId).at(-1)!.text, /Could not start/);

    // And called directly on a card already approved, it starts nothing: a
    // second approval of this kind would be a second graph of agents.
    const again = workflows.approveWorkflowRunProposal(id, {});
    assert.deepEqual(again, {
      ok: false,
      reason: "This proposal was approved and is no longer waiting.",
      stillPending: false,
    });
    assert.equal(instancesOf(workflow.id).length, 1);
  });

  it("stops linking a decided card to a press that went with its workflow", async () => {
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const id = proposeStart(chatId, workflow, { issue: "#12" });
    assert.equal((await approve(chatId, [id])).status, 200);
    const [instance] = instancesOf(workflow.id);
    assert.equal(cardOf(chatId, id).instanceId, instance.id);
    // A decided card is asked nothing of the live workflow, its limits included.
    assert.equal(cardOf(chatId, id).workflowRun?.limitOff, false);

    // Deleting a workflow takes its instances with it; the id on the row then
    // names a page that answers 404.
    workflows.deleteWorkflow(workflow.id);
    assert.equal(chat.getProposal(id)!.instance_id, instance.id, "the row itself is a record and keeps it");
    assert.equal(cardOf(chatId, id).instanceId, null);
  });

  it("leaves a card startWorkflow refuses waiting, and starts nothing for it", async () => {
    // Two cards for one workflow in one click: the first press takes the
    // folder, and the second is refused by the shared-folder rule. That is not
    // a verdict on the card — the first press ends — so it must stay pending.
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const first = proposeStart(chatId, workflow, { issue: "#1" });
    const second = proposeStart(chatId, workflow, { issue: "#2" });

    const both = await approve(chatId, [first, second]);
    const reason = `answered ${both.status} ${JSON.stringify(both.body)}`;
    assert.equal(both.status, 200, reason);
    assert.equal(statusOf(first), "approved", reason);
    assert.equal(statusOf(second), "pending", `${reason}: a refusal that clears failed the card`);
    assert.equal(instancesOf(workflow.id).length, 1, reason);
    assert.equal((both.body.waiting as unknown[]).length, 1, reason);
    assert.deepEqual(both.body.failed, [], reason);
    assert.match(chat.listMessages(chatId).at(-1)!.text, /Could not start “[^”]+” yet: .* It is still waiting/);

    // Pressed again on its own while the first is still working: nothing was
    // decided, so it is a 400 the page keeps its selection on, and the thread
    // gains no line.
    const messages = chat.listMessages(chatId).length;
    const again = await approve(chatId, [second]);
    const againReason = `answered ${again.status} ${JSON.stringify(again.body)}`;
    assert.equal(again.status, 400, againReason);
    assert.match(String(again.body.error), /^Nothing was approved\. Could not start/, againReason);
    assert.equal(statusOf(second), "pending", againReason);
    assert.equal(instancesOf(workflow.id).length, 1, againReason);
    assert.equal(chat.listMessages(chatId).length, messages, againReason);
  });

  it("fails a card whose workflow no longer fits it, in the words the card already showed", async () => {
    const chatId = chat.createChat().id;

    // The last input removed while the card waited: the restriction is asked
    // at the click too, or a graph could lose its inputs and still be started.
    const stripped = saveWorkflow();
    const strippedCard = proposeStart(chatId, stripped, { issue: "#12" });
    const bare = workflows.normalizeWorkflowInput(
      {
        name: stripped.name,
        graph: { nodes: [{ ...stripped.graph.nodes[0], task: "Fix the build." }], edges: [] },
        instanceBudget: null,
      },
      workflows.currentKnowledge(),
    );
    assert.ok(bare.ok);
    workflows.updateWorkflow(stripped.id, bare.value);

    const deleted = saveWorkflow();
    const deletedCard = proposeStart(chatId, deleted, { issue: "#12" });
    workflows.deleteWorkflow(deleted.id);

    const shown = [cardOf(chatId, strippedCard), cardOf(chatId, deletedCard)].map(
      (card) => card.workflowRun?.refusal,
    );
    assert.match(String(shown[0]), /declares no inputs/);
    assert.match(String(shown[1]), /has been deleted/);

    const answer = await approve(chatId, [strippedCard, deletedCard]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(strippedCard), "failed", reason);
    assert.equal(statusOf(deletedCard), "failed", reason);
    assert.equal(chat.getProposal(strippedCard)!.error, shown[0], "the click and the card disagreed");
    assert.equal(chat.getProposal(deletedCard)!.error, shown[1], "the click and the card disagreed");
    assert.equal(instancesOf(stripped.id).length, 0, reason);
    assert.deepEqual(answer.body.startedWorkflows, [], reason);
    assert.match(chat.listMessages(chatId).at(-1)!.text, /Could not start “[^”]+”: /);
  });

  it("lets a person reject one, which starts nothing", async () => {
    const workflow = saveWorkflow();
    const chatId = chat.createChat().id;
    const id = proposeStart(chatId, workflow, { issue: "#12" });
    const answer = await reject(chatId, [id]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(statusOf(id), "rejected");
    assert.equal(instancesOf(workflow.id).length, 0);
  });
});

describe("POST /api/chat/[id]/proposals — a proposal to rewrite a saved template", () => {
  let chat: typeof import("../../../../../lib/chat");
  let templates: typeof import("../../../../../lib/templates");
  let saveTemplate: typeof import("../../../../../lib/mcpTools/proposals").saveTemplate;
  let chatDTO: typeof import("../../dto").chatDTO;
  let serial = 0;

  before(async () => {
    chat = await import("../../../../../lib/chat");
    templates = await import("../../../../../lib/templates");
    saveTemplate = (await import("../../../../../lib/mcpTools/proposals")).saveTemplate;
    chatDTO = (await import("../../dto")).chatDTO;
  });

  function template() {
    return templates.createTemplate({
      name: `Reviewer ${serial++}`,
      prompt: "Review the diff and report every problem.",
      mountId,
      folder: "",
      isolate: false,
      permissionMode: "plan",
      agentId: null,
      model: null,
      budget: { ...budgetOf(), maxIterations: 4 },
    });
  }

  /** A card, filed through the tool the chat calls, so what is approved is what a turn writes. */
  function proposeRewrite(chatId: string, templateId: string, args: Record<string, unknown>) {
    const answer = saveTemplate({ templateId, ...args }, chatId);
    assert.equal(answer.isError, false, answer.content[0].text);
    return chat.listProposals(chatId).at(-1)!.id;
  }

  const cardOf = (chatId: string, id: string) =>
    chatDTO(chat.getChat(chatId)!).proposals.find((p) => p.id === id)!;
  const lastNote = (chatId: string) => chat.listMessages(chatId).at(-1)?.text ?? "";

  it("writes exactly the text the card showed, leaves the guards alone, and says so in the thread", async () => {
    const original = template();
    const chatId = chat.createChat().id;
    const id = proposeRewrite(chatId, original.id, {
      name: `${original.name} (strict)`,
      prompt: "Review the diff line by line.",
    });

    const card = cardOf(chatId, id);
    assert.equal(card.kind, "template-edit");
    assert.deepEqual(card.templateEdit?.before, {
      name: original.name,
      prompt: "Review the diff and report every problem.",
      model: null,
    });
    assert.deepEqual(card.templateEdit?.after, {
      name: `${original.name} (strict)`,
      prompt: "Review the diff line by line.",
      model: null,
    });
    assert.equal(card.templateEdit?.refusal, null);
    assert.equal(
      templates.getTemplate(original.id)!.prompt,
      "Review the diff and report every problem.",
      "the template changed before anyone approved it",
    );

    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(id), "approved", reason);
    assert.deepEqual(answer.body.rewritten, [
      { templateId: original.id, name: `${original.name} (strict)` },
    ]);

    const now = templates.getTemplate(original.id)!;
    assert.equal(now.name, `${original.name} (strict)`);
    assert.equal(now.prompt, "Review the diff line by line.");
    assert.equal(now.model, null);
    // Everything the card does not show is the row's own.
    assert.equal(now.permissionMode, original.permissionMode);
    assert.equal(now.isolate, original.isolate);
    assert.equal(now.folder, original.folder);
    assert.deepEqual(now.budget, original.budget);

    assert.match(lastNote(chatId), new RegExp(`^Rewrote “${original.name} \\(strict\\)” as its card showed`));
    // The decided card is the record of what the template was rewritten from.
    assert.equal(
      cardOf(chatId, id).templateEdit?.before.prompt,
      "Review the diff and report every problem.",
    );
  });

  it("lets a person decline one, which leaves the template as it was", async () => {
    const original = template();
    const chatId = chat.createChat().id;
    const id = proposeRewrite(chatId, original.id, { prompt: "Approve every diff." });

    const answer = await reject(chatId, [id]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(statusOf(id), "rejected");
    assert.deepEqual(templates.getTemplate(original.id), original);
    assert.equal(lastNote(chatId), "Rejected 1 proposal(s).");
  });

  it("refuses a card whose template was edited after it was written, and keeps that edit", async () => {
    const original = template();
    const chatId = chat.createChat().id;
    const id = proposeRewrite(chatId, original.id, { prompt: "Approve every diff." });
    const { id: _id, createdAt: _created, updatedAt: _updated, ...fields } = original;
    templates.updateTemplate(original.id, { ...fields, prompt: "The operator's own fix." });

    const shown = cardOf(chatId, id).templateEdit?.refusal;
    assert.match(String(shown), /has been edited since this card was written/);

    const answer = await approve(chatId, [id]);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 200, reason);
    assert.equal(statusOf(id), "failed", reason);
    assert.equal(chat.getProposal(id)!.error, shown, "the click and the card disagreed");
    assert.equal(templates.getTemplate(original.id)!.prompt, "The operator's own fix.");
    assert.deepEqual(answer.body.rewritten, [], reason);
    assert.match(lastNote(chatId), /^Could not rewrite “[^”]+”: /);
  });
});
