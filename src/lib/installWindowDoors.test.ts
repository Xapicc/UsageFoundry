import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import type Database from "better-sqlite3";
import type { UsageSnapshot } from "./windows";
import type { WorkflowGraph, WorkflowNode } from "./workflowGraph";
import { runLoopsEnded } from "./runLoopsEnded";

/**
 * Covers the two creation doors the install's window limit was wired into — a
 * press of Run and a chat approval — which no pure test can.
 *
 * `installWindowDoorRefusal` is unit-tested in `budget.test.ts` and answers
 * correctly about any provider, policy and reading it is handed. What that cannot
 * say is that the two doors ask it **per block or per proposal**, off the
 * provider that thing was built with, and that a refusal there leaves nothing
 * behind: a door that read the provider off the graph rather than the block, or
 * that asked once for the whole press, would stop a `local` block that spends
 * none of a Claude subscription; one that asked after the first `createRun` would
 * record a half-built instance instead of refusing the click; and a chat door
 * that marked the card `failed` would destroy a proposal over a condition that
 * clears by itself. All silent — the press starts, or the click fails with a
 * graph in the record, or a card is gone — and the only evidence is what the
 * operator was told.
 *
 * Its own file with `DATA_DIR`/`CLAUDE_HOME` set before the first import, for
 * `runOrigin.test.ts`'s reason: `config.ts` reads both at module load, and a file
 * that imported `orchestrator.ts` at the top would already be bound to the
 * repository's own `.data` directory.
 *
 * **The readings are fabricated rather than scanned.** The figure this limit
 * compares is a percentage of a window, and the state worth testing — over a
 * limit the operator typed — cannot be arranged from transcripts a test owns.
 * Both doors take the reading as an argument for exactly that reason
 * (`startWorkflow` is synchronous from its first `createRun` to its last), so a
 * case hands one over a real snapshot with a `guardFraction` on it.
 */

let root: string;
let workspace: string;
let orch: typeof import("./orchestrator");
let workflows: typeof import("./workflows");
let chat: typeof import("./chat");
let settings: typeof import("./settings");
let local: typeof import("./localProvider");
let dbMod: typeof import("./db");

const LIMIT = 0.6;
/** What the fabricated snapshot reads, over `LIMIT`. */
const OVER = 0.9;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-install-window-doors-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "project"), { recursive: true });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = workspace;
  process.env.WORKSPACE_ROOTS = `Scratch=${workspace}`;
  // Nothing here should reach a spawn, and the admitted cases below create real
  // runs: a `claude` that does not exist is what makes a regression that gets
  // that far a failed test rather than a billed one.
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );

  orch = await import("./orchestrator");
  workflows = await import("./workflows");
  chat = await import("./chat");
  settings = await import("./settings");
  local = await import("./localProvider");
  dbMod = await import("./db");

  // The snapshot every creation path reads asks the provider for its own
  // utilisation, and there is no network here — see the same line in
  // `src/app/api/status/route.test.ts`.
  settings.saveSettings({ planUsageFromApi: false });
});

after(async () => {
  // The admitted cases create real runs, and `createRun` ends in `promoteQueued`,
  // which starts one in the background — waited out rather than given a fixed
  // tick, for `runOrigin.test.ts`'s reason. The handle is left open, there too.
  await runLoopsEnded();
  const open = (globalThis as { __ufDb?: Database.Database }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const table of [
    "workflow_instance_blocks",
    "workflow_instance_runs",
    "workflow_instances",
    "workflows",
    "chat_proposals",
    "chat_messages",
    "chat_sessions",
    "run_deps",
    "runs",
  ]) {
    dbMod.db().prepare(`DELETE FROM ${table}`).run();
  }
  settings.saveSettings({
    installSessionFractionLimit: LIMIT,
    installWeeklyFractionLimit: null,
  });
  // The local sign-in is planted rather than driven: `approveProposal` reads it
  // and asks the server nothing, and a port nobody listens on is the honest
  // version of "signed in, not reachable from here".
  local.saveLocalSignIn({
    baseUrl: "http://127.0.0.1:9",
    token: null,
    model: "pi-test",
    contextTokens: null,
  });
});

/** The real reading with a window on it, over the limit every case sets. */
async function readingOverTheLimit(): Promise<UsageSnapshot> {
  const real = await orch.currentSnapshot();
  // `fraction` as well as `guardFraction`, because `readWindowGuard` reads the
  // first to decide whether there is a reading at all and compares the second:
  // an empty `CLAUDE_HOME` has neither, and a snapshot with only the guard figure
  // on it is `no_ceiling` rather than over the limit.
  return {
    ...real,
    session: {
      ...real.session,
      fraction: OVER,
      guardFraction: OVER,
      endsAt: Date.now() + 3_600_000,
    },
  };
}

/** Every field a saved graph carries, so a fixture states only what it means. */
function block(
  id: string,
  kind: WorkflowNode["kind"],
  over: Partial<WorkflowNode> = {},
): WorkflowNode {
  return {
    id,
    name: `Do ${id}`,
    kind,
    templateId: null,
    mountId: "scratch",
    folder: "project",
    task: "do the thing",
    promptOverride: null,
    agentId: null,
    fanOut: null,
    mergeStrategy: null,
    mergeAutoResolve: false,
    maxPasses: null,
    maxLoopCostUSD: null,
    stopWhenTasks: null,
    bodyNodeIds: [],
    provider: null,
    fixRounds: null,
    ...over,
  };
}

const noInstanceBudget = {
  maxInstanceCostUSD: null,
  maxSessionFraction: null,
  maxWeeklyFraction: null,
};

const count = (table: string): number =>
  (dbMod.db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function statusOf(proposalId: string): string {
  return (
    dbMod
      .db()
      .prepare("SELECT status FROM chat_proposals WHERE id = ?")
      .get(proposalId) as { status: string }
  ).status;
}

function workflowOf(name: string, nodes: WorkflowNode[]): string {
  return workflows.createWorkflow({
    name,
    graph: { nodes, edges: [] },
    instanceBudget: noInstanceBudget,
  }).id;
}

describe("a press of Run under the install's window limit", () => {
  it("is refused with the block named, and creates nothing", async () => {
    const id = workflowOf("Claude, over the limit", [block("A", "run")]);

    const outcome = workflows.startWorkflow(id, await readingOverTheLimit());
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /“Do A”/);
    assert.match(reason, /5-hour window is at 90\.0%/);
    assert.match(reason, /this install's 60\.0% limit/);
    // No instance either: a refusal arriving after the first `createRun` would
    // record a graph `failed` with runs nobody asked for, where this is one
    // sentence beside the button.
    assert.equal(count("runs"), 0);
    assert.equal(count("workflow_instances"), 0);
  });

  it("admits a local block that sits beside a Claude one it refuses", async () => {
    // The whole of the Claude-only rule, at the door. One graph, one reading —
    // Claude's whichever block is being planned — so the only thing that can tell
    // the two apart is the provider on the block, and a limit over Claude's
    // windows has nothing to say about a run that writes no Claude transcript.
    const id = workflowOf("Local beside Claude", [
      block("L", "run", { provider: "local" }),
      block("C", "run"),
    ]);

    const refused = workflows.startWorkflow(id, await readingOverTheLimit());
    assert.equal(refused.ok, false);
    const reason = refused.ok ? "" : refused.reason;
    assert.match(reason, /“Do C”/, "the Claude block is the one named");
    assert.doesNotMatch(reason, /“Do L”/, "the local block is not the one refused");
    assert.equal(count("runs"), 0, "and the click is still refused whole");

    // On its own, the same local block starts on the same reading.
    const alone = workflowOf("Local alone", [block("L", "run", { provider: "local" })]);
    const started = workflows.startWorkflow(alone, await readingOverTheLimit());
    assert.ok(started.ok, `start refused: ${!started.ok && started.reason}`);
    assert.equal(count("runs"), 1);
  });

  it("refuses a local orchestrator block, whose deciding turn is Claude's", async () => {
    // The provider on an orchestrator block names where the runs it *emits* go,
    // not what decides them: the deciding turn is a `CLAUDE_BIN` child for every
    // provider, and `startBlockTurn` refuses it on this limit regardless. Admitting
    // it here would buy an instance row and a block settled `failed` an hour later,
    // which is the outcome this door exists to prevent — and a schedule repeats it
    // on every fire with nobody there to read it. The `local` *run* block above is
    // the control: same provider, admitted, because it spawns no Claude child.
    const id = workflowOf("Local orchestrator", [
      block("O", "orchestrator", { provider: "local", fanOut: 2 }),
    ]);

    const refused = workflows.startWorkflow(id, await readingOverTheLimit());
    assert.equal(refused.ok, false);
    const reason = refused.ok ? "" : refused.reason;
    // The window's sentence and not another refusal of the block's: a fan-out the
    // fixture got wrong would name the same block.
    assert.match(reason, /“Do O”/);
    assert.match(reason, /5-hour window is at 90\.0%/);
    assert.equal(count("runs"), 0);
    assert.equal(count("workflow_instances"), 0);
  });

  it("admits a Claude press the moment the limit is off, on the same reading", async () => {
    // The other direction, because a limit that cannot be lifted looks exactly
    // like a limit that is working.
    settings.saveSettings({
      installSessionFractionLimit: null,
      installWeeklyFractionLimit: null,
    });
    const id = workflowOf("Claude, limit off", [block("A", "run")]);
    const started = workflows.startWorkflow(id, await readingOverTheLimit());
    assert.ok(started.ok, `start refused: ${!started.ok && started.reason}`);
    assert.equal(count("runs"), 1);
  });
});

describe("a chat approval under the install's window limit", () => {
  it("refuses the click and leaves the card pending, and lets a local one through", async () => {
    const session = chat.createChat();
    const claude = chat.createProposal(session.id, {
      templateId: null,
      title: "Claude run",
      task: "do the thing",
      promptOverride: null,
      mountId: "scratch",
      folder: "project",
    });
    const localProposal = chat.createProposal(session.id, {
      templateId: null,
      title: "Local run",
      task: "do the thing",
      promptOverride: null,
      mountId: "scratch",
      folder: "project",
      provider: "local",
    });

    // A batch of both. The refusal is of the **click**, not of a member: failing
    // the local card over a limit that says nothing about it would be the
    // provider gate missed, and failing the Claude one terminally would destroy a
    // card over a condition that clears on its own.
    const refused = chat.approveRunBatch(session.id, [claude.id, localProposal.id], {
      claude: await readingOverTheLimit(),
    });
    assert.equal(refused.started.length, 0);
    assert.equal(refused.failed.length, 0);
    assert.match(refused.refused ?? "", /5-hour window is at 90\.0%/);
    assert.equal(count("runs"), 0);
    assert.equal(statusOf(claude.id), "pending", "the card is still waiting");
    assert.equal(statusOf(localProposal.id), "pending");

    // A click of only the local proposal is not a Claude approval, so the limit
    // has nothing to say about it and the card becomes a run as it always did.
    const started = chat.approveRunBatch(session.id, [localProposal.id], {
      claude: await readingOverTheLimit(),
    });
    assert.equal(started.failed.length, 0);
    assert.equal(started.refused, undefined);
    assert.equal(started.started.length, 1);
    assert.equal(statusOf(localProposal.id), "approved");
  });

  it("refuses a click that fetched no Claude reading, rather than passing it", async () => {
    // `approvalGuardWindows` is what names that reading, and the route is the only
    // caller that asks it — so this pins the other half: a caller that hands the
    // door no readings is refused for want of one instead of being let through on
    // the strength of none. `runOrigin.test.ts` calls this same function directly
    // and passes, because an install that never set a limit is not asked.
    const session = chat.createChat();
    const claude = chat.createProposal(session.id, {
      templateId: null,
      title: "Claude run",
      task: "do the thing",
      promptOverride: null,
      mountId: "scratch",
      folder: "project",
    });

    const outcome = chat.approveProposal(claude.id);
    assert.equal(outcome.ok, false);
    assert.match(!outcome.ok && outcome.reason ? outcome.reason : "", /not taken for this click/);
    assert.equal(count("runs"), 0);
    assert.equal(statusOf(claude.id), "pending", "and the card is not spent on it");
  });
});