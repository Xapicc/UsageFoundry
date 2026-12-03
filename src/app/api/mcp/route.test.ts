import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Task } from "../../../lib/tasks";

/**
 * What a work cycle may read of the board through `/api/mcp`, from the wire.
 *
 * `get_my_task` is the one tool on the run surface that returns a brief whole,
 * and every way its scope can be wrong is silent: a run handed another
 * project's brief, or the brief another run is working from, reads it as the
 * truth about its own work and nothing throws, fails to typecheck or looks
 * wrong on a page. So the scope is pinned through the route rather than beside
 * `taskVisibleToRun`, because the run id it is keyed on is the capability
 * token's — a test of the predicate alone could not see a handler that took
 * the id off the call instead.
 *
 * The refusals are asserted to be **one sentence** across another folder's
 * task, another run's, a closed one and an id on no row, because the failure
 * that equality closes is a run probing the rest of the board for which ids
 * exist. And the tool lists are pinned for all three subjects, since the gate
 * in `callTool` is a membership test against the same `toolsFor` — a tool added
 * to the wrong list is reachable, not merely visible.
 *
 * `list_tasks`' folder filter is pinned here too, from a chat token: the schema
 * asks for a folder within the mount and the board stores the resolved absolute
 * path, and the two compared as sent answered zero for every project — the
 * reading that says a backlog is clear — with nothing thrown anywhere.
 *
 * `DATA_DIR`, `WORKSPACE_ROOTS` and the Claude paths are read at module load,
 * so they are set before anything is imported; the assertion in `before` is
 * what makes a change to that fail loudly rather than write into the
 * operator's own database.
 */

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-mcp-route-")));
const ws = path.join(root, "ws");
const HERE = path.join(ws, "RepoOne");
const ELSEWHERE = path.join(ws, "RepoTwo");
fs.mkdirSync(HERE, { recursive: true });
fs.mkdirSync(ELSEWHERE, { recursive: true });

process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(root, "data");
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
// Nothing here spawns, and this is the second lock on that door.
process.env.CLAUDE_BIN = path.join(root, "no-such-claude");
process.env.CODEX_BIN = path.join(root, "no-such-codex");
process.env.CODEX_HOME = path.join(root, "codex");
// `route.ts` builds its origin allowlist from these at module load, so pin
// both and the cases below can name the install's own origins exactly: the
// self address its children dial, the loopback names on the same port, and
// one public URL.
process.env.MCP_SELF_URL = "http://127.0.0.1:3000/api/mcp";
process.env.UF_PUBLIC_URL = "https://foundry.example";

/** The id is `slug(label)` and never the label — `parseMounts` in `config.ts`. */
const MOUNT = "main";

let route: typeof import("./route");
let tasks: typeof import("../../../lib/tasks");
let chat: typeof import("../../../lib/chat");
let comments: typeof import("../../../lib/taskComments");
let taskDeps: typeof import("../../../lib/taskDeps");
let db: typeof import("../../../lib/db").db;
let saveSettings: typeof import("../../../lib/settings").saveSettings;
let settings: typeof import("../../../lib/settings");

before(async () => {
  const config = await import("../../../lib/config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  tasks = await import("../../../lib/tasks");
  chat = await import("../../../lib/chat");
  comments = await import("../../../lib/taskComments");
  taskDeps = await import("../../../lib/taskDeps");
  db = (await import("../../../lib/db")).db;
  saveSettings = (await import("../../../lib/settings")).saveSettings;
  settings = await import("../../../lib/settings");
  route = await import("./route");
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

/**
 * A `runs` row with nothing on it but the columns the insert refuses to be
 * without, `tasks.test.ts`' reason: the route reads the run's folder and
 * nothing else, and reaching `createRun` would claim a folder and a slot to
 * answer a question about one column.
 */
function seedRun(folder: string): { runId: string; token: string } {
  const runId = randomUUID();
  db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, created_at, budget)
       VALUES (?, ?, 'seeded', 'running', ?, '{}')`,
    )
    .run(runId, folder, Date.now());
  return { runId, token: chat.mintRunCapability(runId) };
}

function file(folder: string, over: Record<string, unknown> = {}): Task {
  const parsed = tasks.normalizeTaskInput(
    { title: `Task ${randomUUID()}`, body: "the brief", mountId: MOUNT, folder, ...over },
    { origin: "operator", createdByRunId: null },
  );
  if (!parsed.ok) throw new Error(`fixture refused at the door: ${parsed.error}`);
  const created = tasks.createTask(parsed.value);
  if (!created.ok) throw new Error(`fixture refused by the store: ${created.error}`);
  return created.task;
}

function move(task: Task, status: "claimed" | "done", runId: string): void {
  const moved = tasks.updateTask(task.id, { status }, { kind: "run", runId });
  if (!moved.ok) throw new Error(`fixture move refused: ${moved.error}`);
}

async function rpc(token: string, method: string, params?: unknown) {
  const res = await route.POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  assert.equal(res.status, 200);
  return ((await res.json()) as { result: unknown }).result;
}

async function toolNames(token: string): Promise<string[]> {
  const result = (await rpc(token, "tools/list")) as { tools: { name: string }[] };
  return result.tools.map((t) => t.name);
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const result = (await rpc(token, "tools/call", { name, arguments: args })) as {
    content: { text: string }[];
    isError: boolean;
  };
  return { text: result.content[0].text, isError: result.isError };
}

test("a work cycle is handed get_my_task, and neither orchestrator subject is", async () => {
  const { token } = seedRun(HERE);
  assert.deepEqual(await toolNames(token), [
    "list_my_tasks",
    "complete_task",
    "release_task",
    "create_task",
    "comment_on_task",
    "add_task_dependency",
    "get_my_task",
    // The eighth since a run could ask for a stack; the security doc's bound
    // on a stolen token names all eight and this list is what it is held to.
    "request_stack",
  ]);

  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const blockToken = chat.mintCapability({
    kind: "block",
    instanceId: randomUUID(),
    nodeId: "decide",
  });
  for (const [who, orchestrator] of [
    ["chat", chatToken],
    ["block", blockToken],
  ] as const) {
    const names = await toolNames(orchestrator);
    assert.ok(names.includes("get_task"), `${who} still reads the board whole`);
    assert.ok(names.includes("list_tasks"), `${who} still lists the board`);
    assert.ok(!names.includes("get_my_task"), `${who} is not handed a run's view`);
    assert.ok(!names.includes("list_my_tasks"), `${who} is not handed a run's view`);
    assert.ok(!names.includes("request_stack"), `${who} has no run to park`);

    // Refused at the gate rather than reaching the handler: the gate is the
    // same list, so what is not offered is not callable either.
    const asked = await callTool(orchestrator, "get_my_task", { taskId: randomUUID() });
    assert.equal(asked.isError, true);
    assert.match(asked.text, /is not available/);
  }
});

test("request_stack records a wait for the token's run and no other", async () => {
  // The run is named by the token and by nothing in the call: a `runId` in the
  // arguments would be one run able to park another.
  const { runId, token } = seedRun(HERE);
  const other = seedRun(HERE);
  const { stackWaitOf } = await import("../../../lib/stackRequests");

  const refused = await callTool(token, "request_stack", {
    name: "rust; rm -rf ~",
    binaries: ["cargo"],
    reason: "The task is a Rust crate.",
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /not a stack name/);
  assert.deepEqual(stackWaitOf(runId), []);

  const filed = await callTool(token, "request_stack", {
    name: "zig-request-test",
    binaries: ["zig"],
    reason: "The task is a Zig project.",
    runId: other.runId,
  });
  assert.equal(filed.isError, false, filed.text);
  assert.match(filed.text, /End this work cycle now/);
  assert.deepEqual(stackWaitOf(runId).map((w) => w.name), ["zig-request-test"]);
  assert.deepEqual(stackWaitOf(other.runId), [], "an argument named a run and it was believed");

  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const asked = await callTool(chatToken, "request_stack", {
    name: "zig-request-test",
    binaries: ["zig"],
    reason: "x",
  });
  assert.equal(asked.isError, true);
  assert.match(asked.text, /is not available/);
});

test("a run reads the whole brief of a task it holds", async () => {
  const { runId, token } = seedRun(HERE);
  const body = `${"The part of the brief past the preview. ".repeat(20)}The end.`;
  assert.ok(body.length > 200);
  const held = file(HERE, { body });
  move(held, "claimed", runId);
  const noted = comments.addTaskComment(
    held.id,
    { body: "A note from the operator." },
    { kind: "operator" },
  );
  assert.ok(noted.ok);

  // The list is still a clip — the rejected alternative was to stop clipping
  // it, and this is what says it did not happen.
  const listed = JSON.parse((await callTool(token, "list_my_tasks", {})).text);
  assert.equal(listed.held[0].taskId, held.id);
  assert.equal(listed.held[0].bodyClipped, true);

  const read = await callTool(token, "get_my_task", { taskId: held.id });
  assert.equal(read.isError, false);
  const task = JSON.parse(read.text);
  assert.equal(task.body, body, "the brief whole, not the preview");
  assert.equal(task.held, true);
  assert.equal(task.status, "claimed");
  assert.deepEqual(
    task.comments.map((c: { body: string }) => c.body),
    ["A note from the operator."],
  );
  assert.equal(task.commentsTotal, 1);
  assert.deepEqual(task.dependsOn, []);
  assert.match(task.dependencyNote, /advisory/);

  // A run that has completed its task can still read it, `held`'s rule.
  move(held, "done", runId);
  const after = JSON.parse((await callTool(token, "get_my_task", { taskId: held.id })).text);
  assert.equal(after.status, "done");
});

test("a run reads an open task filed in its own folder", async () => {
  const { token } = seedRun(HERE);
  const open = file(HERE, { body: "Written down where this run is working." });

  const read = await callTool(token, "get_my_task", { taskId: open.id });
  assert.equal(read.isError, false);
  const task = JSON.parse(read.text);
  assert.equal(task.taskId, open.id);
  assert.equal(task.body, "Written down where this run is working.");
  assert.equal(task.status, "open");
  assert.equal(task.held, false, "readable is not closeable");
});

test("a run is refused in one sentence for anything it may not read", async () => {
  const reader = seedRun(HERE);
  const other = seedRun(HERE);

  const elsewhere = file(ELSEWHERE, { title: "Another project's open task" });
  const claimedHere = file(HERE, { title: "Claimed by another run here" });
  move(claimedHere, "claimed", other.runId);
  const doneHere = file(HERE, { title: "Done by another run here" });
  move(doneHere, "claimed", other.runId);
  move(doneHere, "done", other.runId);
  const missing = randomUUID();

  const cases: [string, string][] = [
    ["an open task in another folder", elsewhere.id],
    ["a claimed task in its folder that it does not hold", claimedHere.id],
    ["a done task in its folder that it does not hold", doneHere.id],
    ["an id that is on no row", missing],
  ];
  const sentences = new Set<string>();
  for (const [what, taskId] of cases) {
    const refused = await callTool(reader.token, "get_my_task", { taskId });
    assert.equal(refused.isError, true, `${what} is refused`);
    assert.match(refused.text, /list_my_tasks/, "and says where the readable ids are");
    for (const task of [elsewhere, claimedHere, doneHere]) {
      assert.ok(!refused.text.includes(task.title), `${what} leaks no title`);
    }
    sentences.add(refused.text.replaceAll(taskId, "<id>"));
  }
  assert.equal(
    sentences.size,
    1,
    `"not yours" and "not there" must read the same, or the refusal is a probe: ${[...sentences].join(" | ")}`,
  );

  // The run id is the token's: naming the holder in the call reads nothing.
  const smuggled = await callTool(reader.token, "get_my_task", {
    taskId: claimedHere.id,
    runId: other.runId,
  });
  assert.equal(smuggled.isError, true);
});

test("a run with no folder reads what it holds and nothing else", async () => {
  // A run deleted mid-cycle is how `runFolder` comes to answer null for a
  // token that is still live — the case its own docblock names.
  const { runId, token } = seedRun(HERE);
  const held = file(HERE);
  move(held, "claimed", runId);
  const openHere = file(HERE);
  db().prepare("DELETE FROM runs WHERE id = ?").run(runId);

  const read = await callTool(token, "get_my_task", { taskId: held.id });
  assert.equal(read.isError, false, "what a run holds does not depend on a folder");
  assert.equal(JSON.parse(read.text).taskId, held.id);

  // "No folder" read as "no filter" is the widening this pins.
  const refused = await callTool(token, "get_my_task", { taskId: openHere.id });
  assert.equal(refused.isError, true);
  const absent = randomUUID();
  const missing = await callTool(token, "get_my_task", { taskId: absent });
  assert.equal(
    refused.text.replaceAll(openHere.id, "<id>"),
    missing.text.replaceAll(absent, "<id>"),
  );
});

/**
 * `comment_on_task` from a run once checked only that the task existed, so a
 * run token could sign a permanent note on any task on the board — and task ids
 * are not secret, since every run can read its siblings' transcripts. A note on
 * a task another run holds reaches that run whole through its own
 * `list_my_tasks`, which made the old rule a way to put sentences in front of a
 * run nobody had pointed at this one. The scope is now `get_my_task`'s, so the
 * cases are that test's, plus what must not have narrowed with it.
 */
test("a run writes notes only on what it may read, and is refused in one sentence otherwise", async () => {
  const writer = seedRun(HERE);
  const other = seedRun(HERE);

  const held = file(HERE, { title: "Held by the writer" });
  move(held, "claimed", writer.runId);
  const openHere = file(HERE, { title: "Open where the writer works" });
  const elsewhere = file(ELSEWHERE, { title: "Another project's open task" });
  const claimedHere = file(HERE, { title: "Claimed by another run here" });
  move(claimedHere, "claimed", other.runId);
  const doneHere = file(HERE, { title: "Done by another run here" });
  move(doneHere, "claimed", other.runId);
  move(doneHere, "done", other.runId);
  const missing = randomUUID();

  const thread = (taskId: string) => comments.listTaskComments(taskId, 50).total;

  for (const task of [held, openHere]) {
    const written = await callTool(writer.token, "comment_on_task", {
      taskId: task.id,
      body: "A note from the run.",
    });
    assert.equal(written.isError, false, `${task.title}: ${written.text}`);
    assert.equal(thread(task.id), 1);
  }

  const cases: [string, string][] = [
    ["an open task in another folder", elsewhere.id],
    ["a claimed task in its folder that it does not hold", claimedHere.id],
    ["a done task in its folder that it does not hold", doneHere.id],
    ["an id that is on no row", missing],
  ];
  const sentences = new Set<string>();
  for (const [what, taskId] of cases) {
    const refused = await callTool(writer.token, "comment_on_task", {
      taskId,
      body: "A note it may not write.",
    });
    assert.equal(refused.isError, true, `${what} is refused`);
    assert.match(refused.text, /list_my_tasks/, "and says where the writable ids are");
    for (const task of [elsewhere, claimedHere, doneHere]) {
      assert.ok(!refused.text.includes(task.title), `${what} leaks no title`);
    }
    sentences.add(refused.text.replaceAll(taskId, "<id>"));
  }
  assert.equal(
    sentences.size,
    1,
    `"not yours" and "not there" must read the same, or the refusal is a probe: ${[...sentences].join(" | ")}`,
  );
  for (const task of [elsewhere, claimedHere, doneHere]) {
    assert.equal(thread(task.id), 0, `nothing was written on ${task.title}`);
  }

  // The run id is the token's: naming the holder in the call writes nothing.
  const smuggled = await callTool(writer.token, "comment_on_task", {
    taskId: claimedHere.id,
    body: "A note in the holder's name.",
    runId: other.runId,
  });
  assert.equal(smuggled.isError, true);
  assert.equal(thread(claimedHere.id), 0);

  // The chat's door is not the run's and did not narrow with it: a chat turn
  // reads the whole board, and writes on what it reads.
  // A chat that exists, because the chat's write appends to its own thread.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const fromChat = await callTool(chatToken, "comment_on_task", {
    taskId: claimedHere.id,
    body: "A note from the chat.",
  });
  assert.equal(fromChat.isError, false, fromChat.text);
  assert.equal(thread(claimedHere.id), 1);
});

/**
 * `add_task_dependency` from a run once checked only that both ids existed, so a
 * run token could draw an edge between any two tasks on the board — and the edge
 * reaches the run that holds one end, as `waitingFor` on its own `list_my_tasks`.
 * Its refusal for a missing id also named *which* of the two was missing, which
 * is a probe for the ids on the board. The scope is now `get_my_task`'s on both
 * ids, in one sentence that does not say which failed.
 */
test("a run draws an edge only between tasks it may read, and is refused in one sentence otherwise", async () => {
  const writer = seedRun(HERE);
  const other = seedRun(HERE);

  const held = file(HERE, { title: "Held by the writer" });
  move(held, "claimed", writer.runId);
  const openHere = file(HERE, { title: "Open where the writer works" });
  const elsewhere = file(ELSEWHERE, { title: "Another project's open task" });
  const claimedHere = file(HERE, { title: "Claimed by another run here" });
  move(claimedHere, "claimed", other.runId);
  const missing = randomUUID();

  const edges = () => taskDeps.allTaskDeps().length;
  const waitsFor = (taskId: string) => taskDeps.depsForTask(taskId).dependsOnCount;

  const drawn = await callTool(writer.token, "add_task_dependency", {
    taskId: held.id,
    dependsOnTaskId: openHere.id,
  });
  assert.equal(drawn.isError, false, drawn.text);
  assert.equal(waitsFor(held.id), 1);

  const before = edges();
  const cases: [string, string, string][] = [
    ["a waiter in another folder", elsewhere.id, held.id],
    ["a blocker in another folder", held.id, elsewhere.id],
    ["a blocker another run holds", held.id, claimedHere.id],
    ["a waiter another run holds", claimedHere.id, held.id],
    ["a blocker on no row", held.id, missing],
    ["a waiter on no row", missing, held.id],
    ["two ids it may not read", elsewhere.id, claimedHere.id],
  ];
  const sentences = new Set<string>();
  for (const [what, taskId, dependsOnTaskId] of cases) {
    const refused = await callTool(writer.token, "add_task_dependency", {
      taskId,
      dependsOnTaskId,
    });
    assert.equal(refused.isError, true, `${what} is refused`);
    assert.match(refused.text, /list_my_tasks/, "and says where the usable ids are");
    assert.doesNotMatch(refused.text, /list_tasks|leave it out/, `${what}: a tool a run lacks`);
    for (const task of [elsewhere, claimedHere]) {
      assert.ok(!refused.text.includes(task.title), `${what} leaks no title`);
    }
    sentences.add(
      refused.text.replaceAll(taskId, "<id>").replaceAll(dependsOnTaskId, "<id>"),
    );
  }
  assert.equal(
    sentences.size,
    1,
    `a missing id and one it may not use must read the same, or the refusal is a probe: ${[...sentences].join(" | ")}`,
  );
  assert.equal(edges(), before, "a refused edge writes nothing");

  // The run id is the token's: naming the holder in the call widens nothing.
  const smuggled = await callTool(writer.token, "add_task_dependency", {
    taskId: held.id,
    dependsOnTaskId: claimedHere.id,
    runId: other.runId,
  });
  assert.equal(smuggled.isError, true);
  assert.equal(edges(), before);

  // The chat's door is not the run's and did not narrow with it: any two tasks
  // that exist, wherever they are and whoever holds them.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const fromChat = await callTool(chatToken, "add_task_dependency", {
    taskId: elsewhere.id,
    dependsOnTaskId: claimedHere.id,
  });
  assert.equal(fromChat.isError, false, fromChat.text);
  assert.equal(waitsFor(elsewhere.id), 1);
});

test("a run's loop refusal names no task it may not read", async () => {
  const writer = seedRun(HERE);
  const held = file(HERE, { title: "Held by the writer" });
  move(held, "claimed", writer.runId);
  const openHere = file(HERE, { title: "Open where the writer works" });
  const hidden = file(ELSEWHERE, { title: "A title the writer must not learn" });
  // held -> openHere would close a loop through the hidden task.
  assert.ok(taskDeps.addTaskDep(openHere.id, hidden.id).ok);
  assert.ok(taskDeps.addTaskDep(hidden.id, held.id).ok);

  const refused = await callTool(writer.token, "add_task_dependency", {
    taskId: held.id,
    dependsOnTaskId: openHere.id,
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /loop/);
  assert.ok(!refused.text.includes(hidden.title), refused.text);
  assert.ok(refused.text.includes(held.title), "the tasks it may read are still named");

  // A chat reads the whole board, so the same refusal names it.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const fromChat = await callTool(chatToken, "add_task_dependency", {
    taskId: held.id,
    dependsOnTaskId: openHere.id,
  });
  assert.equal(fromChat.isError, true);
  assert.ok(fromChat.text.includes(hidden.title), fromChat.text);
});

/**
 * Task ids are 36 characters and runs were handed 8: 31 refusals in the
 * transcripts between 2026-09-09 and 2026-09-25 named a real task's first eight
 * hex digits, and the sentence a lookup gives for that is about scope or about
 * the board, never about the id.
 */
test("a task id that is not shaped like one is refused for its shape, before any lookup", async () => {
  const run = seedRun(HERE);
  const held = file(HERE, { title: "Held by the shape tester" });
  move(held, "claimed", run.runId);
  const short = held.id.slice(0, 8);
  const unknown = randomUUID().slice(0, 8);
  const thread = (taskId: string) => comments.listTaskComments(taskId, 50).total;

  const runCalls: [string, (id: string) => Record<string, unknown>][] = [
    ["get_my_task", (taskId) => ({ taskId })],
    ["complete_task", (taskId) => ({ taskId })],
    ["release_task", (taskId) => ({ taskId, reason: "Could not finish." })],
    ["comment_on_task", (taskId) => ({ taskId, body: "A note." })],
    [
      "add_task_dependency",
      (taskId) => ({ taskId, dependsOnTaskId: randomUUID() }),
    ],
  ];
  for (const [name, args] of runCalls) {
    const refused = await callTool(run.token, name, args(short));
    assert.equal(refused.isError, true, `${name} refuses a prefix`);
    assert.match(refused.text, /8 characters/, name);
    assert.match(refused.text, /36/, name);
    assert.match(refused.text, /list_my_tasks/, `${name} points at the run's own list`);
    assert.doesNotMatch(refused.text, /list_tasks|get_task\b/, name);

    // The refusal is about the string and nothing else: a prefix of a task the
    // run holds and a prefix of nothing at all read the same, so it cannot be
    // used to find which ids exist.
    const other = await callTool(run.token, name, args(unknown));
    assert.equal(
      other.text.replaceAll(unknown, "<id>"),
      refused.text.replaceAll(short, "<id>"),
      `${name}: a prefix of a real task and of none must read the same`,
    );
  }
  assert.equal(thread(held.id), 0, "nothing was written on the task");
  assert.equal((await callTool(run.token, "get_my_task", { taskId: held.id })).isError, false);
  assert.equal(
    JSON.parse((await callTool(run.token, "get_my_task", { taskId: held.id })).text).status,
    "claimed",
    "a refused complete_task and release_task left the task as it was",
  );

  // 36 characters of the wrong kind, and an upper-cased real id: both fail the
  // case-sensitive lookup, and neither may be told it is out of scope.
  for (const bad of ["z".repeat(36), held.id.toUpperCase()]) {
    const refused = await callTool(run.token, "get_my_task", { taskId: bad });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /36 characters but is not shaped like a task id/);
  }

  // The chat's tools: the same refusal, pointing at the tools a chat has.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const chatCalls: [string, Record<string, unknown>][] = [
    ["get_task", { taskId: short }],
    ["comment_on_task", { taskId: short, body: "A note." }],
    ["add_task_dependency", { taskId: held.id, dependsOnTaskId: short }],
    ["add_task_dependency", { taskId: short, dependsOnTaskId: held.id }],
  ];
  for (const [name, args] of chatCalls) {
    const refused = await callTool(chatToken, name, args);
    assert.equal(refused.isError, true, `${name} refuses a prefix`);
    assert.match(refused.text, /8 characters/, name);
    assert.match(refused.text, /list_tasks/, `${name} points at the chat's own list`);
    assert.doesNotMatch(refused.text, /No task with id|leave it out/, `${name}: a lookup was not made`);
  }
  assert.equal(taskDeps.depsForTask(held.id).dependsOnCount, 0);
  assert.equal(thread(held.id), 0);

  // `create_task`'s parent is an id too, and a prefix there used to file the
  // task parentless without a word (a run) or answer "No such task to file this
  // under" (a chat). Refused for its shape, filing nothing.
  const boardSize = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
  const parentOf = (reply: string) => {
    const id = /\(id ([0-9a-f-]{36})\)/.exec(reply)?.[1];
    assert.ok(id, `the reply names the filed task: ${reply}`);
    return tasks.getTask(id)?.parentTaskId;
  };
  const filing = { title: "Found while working", body: "What is wrong, where." };
  const before = boardSize();

  const runRefused = await callTool(run.token, "create_task", { ...filing, parentTaskId: short });
  assert.equal(runRefused.isError, true);
  assert.match(runRefused.text, /^parentTaskId: .*8 characters/);
  assert.match(runRefused.text, /list_my_tasks/);
  assert.doesNotMatch(runRefused.text, /list_tasks|get_task\b/, "a run has neither");
  const chatRefused = await callTool(chatToken, "create_task", { ...filing, parentTaskId: short });
  assert.equal(chatRefused.isError, true);
  assert.match(chatRefused.text, /^parentTaskId: .*8 characters/);
  assert.match(chatRefused.text, /list_tasks/);
  assert.doesNotMatch(chatRefused.text, /No such task to file this under/, "no lookup was made");
  assert.equal(boardSize(), before, "a refused parent files nothing");

  // What the shape check leaves alone: a well-formed parent that is on no row.
  // A run's door still drops it, for a brief the operator deleted mid-flight; a
  // chat is still told, since only the write knows whether the row exists.
  const gone = randomUUID();
  const dropped = await callTool(run.token, "create_task", { ...filing, parentTaskId: gone });
  assert.equal(dropped.isError, false, dropped.text);
  assert.equal(parentOf(dropped.text), null, "the parent that names nothing is dropped");
  const told = await callTool(chatToken, "create_task", { ...filing, parentTaskId: gone });
  assert.equal(told.isError, true);
  assert.match(told.text, /No such task to file this under/);

  // And a real parent is still filed under.
  const real = await callTool(run.token, "create_task", { ...filing, parentTaskId: held.id });
  assert.equal(real.isError, false, real.text);
  assert.equal(parentOf(real.text), held.id);
});

// `complete_task` and `release_task` move only a task the token's run holds, and
// their refusals were a third read with a wider scope than the two reads: any id
// on the board came back with its title. An id is no barrier — every run can
// read its siblings' transcripts — so the refusal itself is what is pinned.
test("release_task refuses a task this run does not hold without naming it", async () => {
  const reader = seedRun(HERE);
  const secret = file(ELSEWHERE, { title: "SECRET open task in another project" });
  const beside = file(HERE, { title: "SECRET open task in this run's folder" });

  for (const task of [secret, beside]) {
    const released = await callTool(reader.token, "release_task", {
      taskId: task.id,
      reason: "Could not.",
    });
    assert.equal(released.isError, true);
    assert.ok(
      !released.text.includes(task.title),
      `release_task handed a run the title of a task it does not hold: ${released.text}`,
    );
    assert.equal(tasks.getTask(task.id)?.status, "open");
    assert.equal(comments.listTaskComments(task.id, 5).total, 0, "no release note was written");
  }
});

// Offered where the word is evidence — a local run that tried — and nowhere
// else, since every run's tool list rides every cycle's prefix. A flag the
// handler dropped would be a plain release, and the next local run is started
// on the same wall.
test("release_task offers needsFrontier to a local run only, and the flag reaches the board", async () => {
  const releaseSchema = async (token: string) => {
    const result = (await rpc(token, "tools/list")) as {
      tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
    };
    return result.tools.find((t) => t.name === "release_task")?.inputSchema.properties ?? {};
  };
  const claude = seedRun(HERE);
  const local = seedRun(HERE);
  db().prepare("UPDATE runs SET provider = 'local' WHERE id = ?").run(local.runId);
  assert.ok(!("needsFrontier" in (await releaseSchema(claude.token))), "not to a Claude run");
  assert.ok("needsFrontier" in (await releaseSchema(local.token)), "to a local run");

  const task = file(HERE, { title: "Beyond the local model" });
  move(task, "claimed", local.runId);
  const refused = await callTool(local.token, "release_task", {
    taskId: task.id,
    reason: "Could not.",
    needsFrontier: "true",
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /needsFrontier must be true or false/);
  assert.equal(tasks.getTask(task.id)?.status, "claimed", "a refused flag releases nothing");

  const released = await callTool(local.token, "release_task", {
    taskId: task.id,
    reason: "Three fix rounds failed the same way.",
    needsFrontier: true,
  });
  assert.equal(released.isError, false, released.text);
  assert.match(released.text, /needs-frontier/);
  assert.equal(tasks.getTask(task.id)?.needsFrontier, true);

  const listed = JSON.parse(
    (await callTool(claude.token, "list_my_tasks", { query: "Beyond the local model" })).text,
  );
  assert.equal(listed.openInFolder[0]?.needsFrontier, true, "beside the row, as operatorOnly is");
  assert.match(listed.note, /needsFrontier is beyond a local model/);
  const unflagged = JSON.parse(
    (await callTool(claude.token, "list_my_tasks", { query: "matches nothing here" })).text,
  );
  assert.doesNotMatch(unflagged.note, /needsFrontier/, "the sentence costs tokens when no row needs it");
});

// The refusal is `readTaskLinks`' and the flag it reads is `localRun`, which a
// chat's `propose_run` left unset: a local card on a task a frontier review had
// already turned the local model down on was accepted, and the run claimed it
// when it started. Pinned on both sides, since a refusal that fired for a Claude
// card would lock the lane the flag exists to send the task to.
test("propose_run refuses a local card on a needs-frontier task by name, and a Claude one is not refused", async () => {
  const { token, proposals } = proposingChat();
  const templateId = randomUUID();
  db()
    .prepare(
      `INSERT INTO run_templates (id, name, prompt, mount_id, folder, permission_mode,
         isolate, budget, created_at, updated_at)
       VALUES (?, ?, 'p', ?, 'RepoOne', 'plan', 0, ?, 0, 0)`,
    )
    .run(templateId, `Template ${templateId}`, MOUNT, JSON.stringify({ maxIterations: 3 }));
  db()
    .prepare(
      `INSERT INTO local_provider (id, base_url, token, model, signed_in_at)
       VALUES (1, 'http://192.168.0.190:1234', NULL, 'qwen3', 0)`,
    )
    .run();

  try {
    const hard = file(HERE, { title: "Beyond the local model, for propose_run" });
    const flagged = tasks.updateTask(hard.id, { needsFrontier: true }, { kind: "operator" });
    if (!flagged.ok) throw new Error(`fixture refused: ${flagged.error}`);
    const propose = (provider: string | null) =>
      callTool(token, "propose_run", {
        templateId,
        title: `For ${provider ?? "claude"} ${randomUUID()}`,
        task: "Do the thing.",
        taskIds: [hard.id],
        ...(provider ? { provider } : {}),
      });

    const local = await propose("local");
    assert.equal(local.isError, true, local.text);
    assert.match(local.text, /needs-frontier/);
    assert.ok(local.text.includes(hard.title), "refused by name");
    assert.match(local.text, /Nothing was proposed/);
    assert.equal(proposals(), 0, "the refusal wrote no card");

    for (const provider of [null, "claude"]) {
      const accepted = await propose(provider);
      assert.equal(accepted.isError, false, `${provider ?? "unnamed"}: ${accepted.text}`);
    }
    assert.equal(proposals(), 2, "a Claude card on the same task is proposed");
  } finally {
    db().prepare("DELETE FROM local_provider").run();
  }
});

test("complete_task refuses a task another run closed rather than saying this run did", async () => {
  const reader = seedRun(HERE);
  const other = seedRun(ELSEWHERE);
  const doneElsewhere = file(ELSEWHERE, { title: "SECRET done task in another project" });
  move(doneElsewhere, "claimed", other.runId);
  move(doneElsewhere, "done", other.runId);

  const completed = await callTool(reader.token, "complete_task", { taskId: doneElsewhere.id });
  assert.equal(completed.isError, true, `a task this run never held is refused: ${completed.text}`);
  assert.ok(!completed.text.includes(doneElsewhere.title), completed.text);
  assert.doesNotMatch(completed.text, /completed by this run/);
  assert.equal(tasks.getTask(doneElsewhere.id)?.completedByRunId, other.runId);

  // The holder's own second call is not refused: a run that completed its task
  // must be able to see that it did.
  const again = await callTool(other.token, "complete_task", { taskId: doneElsewhere.id });
  assert.equal(again.isError, false, again.text);
});

test("complete_task on a held task the operator closed does not say this run completed it", async () => {
  const run = seedRun(HERE);
  const held = file(HERE);
  move(held, "claimed", run.runId);
  const closed = tasks.updateTask(held.id, { status: "done" }, { kind: "operator" });
  assert.ok(closed.ok, "the operator closes it from the board");

  const completed = await callTool(run.token, "complete_task", { taskId: held.id });
  assert.equal(completed.isError, false, completed.text);
  assert.doesNotMatch(completed.text, /completed by this run|Marked/);
  assert.match(completed.text, /the operator closed it/);
  assert.equal(tasks.getTask(held.id)?.completedByRunId, null, "the operator's close stands");

  // The run's own repeat is still answered as its own.
  const own = file(HERE);
  move(own, "claimed", run.runId);
  move(own, "done", run.runId);
  const again = await callTool(run.token, "complete_task", { taskId: own.id });
  assert.equal(again.isError, false, again.text);
  assert.match(again.text, /already done, and it is recorded as completed by this run/);
});

test("board tools refuse non-string text and ids rather than coercing them", async () => {
  const run = seedRun(HERE);
  const held = file(HERE);
  move(held, "claimed", run.runId);
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const boardSize = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
  const before = boardSize();

  const refusals: [string, string, Record<string, unknown>, RegExp][] = [
    [run.token, "create_task", { title: { text: "Fix it" }, body: "b" }, /title/],
    [run.token, "create_task", { title: 42, body: true }, /title/],
    [run.token, "create_task", { title: "Fix it", body: { why: 1 } }, /body/],
    [run.token, "create_task", { title: "Fix it", body: "b", parentTaskId: [held.id] }, /parentTaskId/],
    [chatToken, "create_task", { title: ["Fix", "it"], body: { why: 1 } }, /title/],
    [chatToken, "create_task", { title: "Fix it", body: "b", parentTaskId: [held.id] }, /parentTaskId/],
    [run.token, "comment_on_task", { taskId: held.id, body: { text: "a note" } }, /body/],
    [chatToken, "comment_on_task", { taskId: held.id, body: ["a", "note"] }, /body/],
    [run.token, "comment_on_task", { taskId: [held.id], body: "a note" }, /taskId/],
    [run.token, "get_my_task", { taskId: [held.id] }, /taskId/],
    [run.token, "complete_task", { taskId: [held.id] }, /taskId/],
    [run.token, "release_task", { taskId: [held.id], reason: "Could not." }, /taskId/],
    [run.token, "add_task_dependency", { taskId: [held.id], dependsOnTaskId: held.id }, /taskId/],
    [run.token, "list_my_tasks", { query: { words: "flake" } }, /query/],
    [chatToken, "get_task", { taskId: [held.id] }, /taskId/],
  ];
  for (const [token, name, args, field] of refusals) {
    const result = await callTool(token, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} was acted on: ${result.text.slice(0, 80)}`);
    assert.match(result.text, field, `${name} names the field it refused`);
    assert.doesNotMatch(result.text, /\[object Object\]/, name);
  }

  assert.equal(boardSize(), before, "nothing was filed");
  assert.equal(comments.listTaskComments(held.id, 5).total, 0, "no note was written");
  assert.equal(tasks.getTask(held.id)?.status, "claimed", "the held task did not move");
});

test("no refusal a run can receive names a tool the run does not have", async () => {
  const run = seedRun(HERE);
  const held = file(HERE, { title: "Held by the tester" });
  move(held, "claimed", run.runId);
  const elsewhere = file(ELSEWHERE, { title: "Another project's open task" });
  const missing = randomUUID();

  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const runNames = await toolNames(run.token);
  const lacking = (await toolNames(chatToken)).filter((n) => !runNames.includes(n));
  assert.ok(lacking.includes("list_tasks") && lacking.includes("get_task"));

  const calls: [string, Record<string, unknown>][] = [
    ["get_my_task", { taskId: missing }],
    ["get_my_task", { taskId: elsewhere.id }],
    ["get_my_task", { taskId: "" }],
    ["complete_task", { taskId: missing }],
    ["complete_task", { taskId: elsewhere.id }],
    ["release_task", { taskId: missing, reason: "Could not." }],
    ["release_task", { taskId: elsewhere.id, reason: "Could not." }],
    ["comment_on_task", { taskId: missing, body: "A note." }],
    ["comment_on_task", { taskId: elsewhere.id, body: "A note." }],
    ["comment_on_task", { taskId: held.id, body: "" }],
    ["add_task_dependency", { taskId: held.id, dependsOnTaskId: missing }],
    ["add_task_dependency", { taskId: missing, dependsOnTaskId: held.id }],
    ["add_task_dependency", { taskId: held.id, dependsOnTaskId: held.id }],
    ["create_task", { title: "", body: "" }],
    ["create_task", { title: "Found", body: "Where.", parentTaskId: missing.slice(0, 8) }],
    ["create_task", { title: { text: "Found" }, body: "Where." }],
    ["get_my_task", { taskId: [held.id] }],
    ["complete_task", { taskId: [held.id] }],
    ["list_my_tasks", { query: { words: "flake" } }],
  ];
  for (const [name, args] of calls) {
    const result = await callTool(run.token, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} was refused`);
    for (const tool of lacking) {
      assert.ok(
        !new RegExp(`\\b${tool}\\b`).test(result.text),
        `${name} told a run to use ${tool}, which it does not have: ${result.text}`,
      );
    }
  }
});

test("where the id is the point of the call, a missing id is not told it may be left out", async () => {
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  const held = file(HERE, { title: "Present on the board" });
  const missing = randomUUID();

  const calls: [string, Record<string, unknown>][] = [
    ["get_task", { taskId: missing }],
    ["comment_on_task", { taskId: missing, body: "A note." }],
    ["add_task_dependency", { taskId: held.id, dependsOnTaskId: missing }],
    ["add_task_dependency", { taskId: missing, dependsOnTaskId: held.id }],
  ];
  for (const [name, args] of calls) {
    const refused = await callTool(chatToken, name, args);
    assert.equal(refused.isError, true, name);
    assert.ok(refused.text.includes(missing), `${name} names the id that is missing`);
    assert.match(refused.text, /list_tasks/, name);
    assert.doesNotMatch(refused.text, /leave it out/, `${name}: leaving it out is not a thing the tool can do`);
  }
});

/**
 * Clamped numeric arguments ride the schema a model reads before it calls,
 * and the readers — and only they — carry `readOnlyHint`.
 *
 * A default that rides only in prose and a maximum that rides nowhere is a
 * model that learns its own bounds from a clipped call, so each clamped
 * property carries `default`, `minimum` and `maximum` off the same constant
 * the clamp reads, and the "(default N)" prose comes off where the schema now
 * says it. Pinned through the wire rather than beside the constant: a bound
 * that moves in the clamp and not the schema (or the other way) fails the
 * equality here, and nothing else that reads the same constant does.
 *
 * `readOnlyHint` is pinned on the whole list the same way. The spec's
 * `readOnlyHint` marks a call as one that does not change the system and
 * leaves it to the client what that means for prompting, so the exact set
 * that carries it is a behaviour: a write marked read-only is a press the
 * operator never gets, and a reader marked otherwise is a prompt that costs a
 * turn to answer. All three subjects `toolsFor` serves are checked — the chat's
 * and the run's lists, and the block's, which is the shared list beside its
 * writers: a writer marked would be invisible to the other two.
 */
test("clamped limits ride the schema, and exactly the readers carry readOnlyHint", async () => {
  const projects = await import("../../../lib/projects");
  const limits = await import("../../../lib/mcpLimits");
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const blockToken = chat.mintCapability({
    kind: "block",
    instanceId: randomUUID(),
    nodeId: "decide",
  });
  const run = seedRun(HERE);

  const listed = async (token: string) =>
    (await rpc(token, "tools/list")) as {
      tools: {
        name: string;
        annotations?: { readOnlyHint?: boolean };
        inputSchema: {
          properties: Record<
            string,
            { default?: number; minimum?: number; maximum?: number; description?: string }
          >;
        };
      }[];
    };

  // Every numeric argument a handler clamps, with the numbers the clamp reads.
  // The chat carries all five; a work cycle's arguments are strings.
  const chatTools = (await listed(chatToken)).tools;
  const bounds: [string, string, number, number, number][] = [
    ["list_runs", "limit", limits.RECENT_ROWS_DEFAULT, limits.RECENT_ROWS_MIN, limits.RECENT_ROWS_MAX],
    ["get_run", "events", limits.RECENT_ROWS_DEFAULT, limits.RECENT_ROWS_MIN, limits.RECENT_ROWS_MAX],
    [
      "list_recurring_failures",
      "limit",
      limits.FAILURES_LISTED_DEFAULT,
      limits.FAILURES_LISTED_MIN,
      limits.MAX_FAILURES_LISTED,
    ],
    ["list_past_proposals", "limit", chat.PAST_PROPOSALS_DEFAULT, chat.PAST_PROPOSALS_MIN, chat.PAST_PROPOSALS_MAX],
    ["list_projects", "limit", projects.MAX_PROJECTS, 1, projects.MAX_PROJECTS],
  ];
  for (const [toolName, propName, def, min, max] of bounds) {
    const prop = chatTools.find((t) => t.name === toolName)?.inputSchema.properties[propName];
    assert.ok(prop, `${toolName}.${propName} is on the schema`);
    assert.equal(prop!.default, def, `${toolName}.${propName} default`);
    assert.equal(prop!.minimum, min, `${toolName}.${propName} minimum`);
    assert.equal(prop!.maximum, max, `${toolName}.${propName} maximum`);
    // The prose no longer carries what the schema now says.
    assert.doesNotMatch(prop!.description ?? "", /default/, `${toolName}.${propName} description`);
  }

  const readers = (tools: { name: string; annotations?: { readOnlyHint?: boolean } }[]) =>
    tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(readers(chatTools), [
    "get_run",
    "get_run_diff",
    "get_task",
    "get_usage",
    "list_agents",
    "list_folders",
    "list_past_proposals",
    "list_projects",
    "list_proposals",
    "list_recurring_failures",
    "list_runs",
    "list_tasks",
    "list_templates",
    "list_workflows",
  ]);
  // The block's list is the shared list beside its writers: the shared readers,
  // and no writer of its own.
  assert.deepEqual(readers((await listed(blockToken)).tools), [
    "get_run",
    "get_run_diff",
    "get_task",
    "get_usage",
    "list_agents",
    "list_folders",
    "list_recurring_failures",
    "list_runs",
    "list_tasks",
    "list_templates",
    "list_workflows",
  ]);
  assert.deepEqual(readers((await listed(run.token)).tools), ["get_my_task", "list_my_tasks"]);

  // And nothing that is not a reader carries an annotations object at all.
  const readerNames = new Set<string>([...readers(chatTools), "get_my_task", "list_my_tasks"]);
  for (const token of [chatToken, blockToken, run.token]) {
    for (const tool of (await listed(token)).tools) {
      assert.deepEqual(
        tool.annotations,
        readerNames.has(tool.name) ? { readOnlyHint: true } : undefined,
        `${tool.name} carries annotations it should not`,
      );
    }
  }
});

/**
 * Both `comment_on_task` definitions say the cap in their `body` description,
 * and the refusal for a run that holds the task says what to do instead of
 * telling it to file a task — five refusals in four worker runs on 2026-09-26
 * and 2026-09-27, none of which took that advice, each of which was findings
 * about the task the run held.
 */
test("the comment cap is stated in both comment_on_task bodies, and a holder is not told to file a task", async () => {
  const cap = `${comments.MAX_TASK_COMMENT.toLocaleString("en-US")} characters`;
  const run = seedRun(HERE);
  const chatToken = chat.mintCapability({ kind: "chat", chatId: chat.createChat().id });
  for (const [who, token] of [
    ["run", run.token],
    ["chat", chatToken],
  ] as const) {
    const listed = (await rpc(token, "tools/list")) as {
      tools: { name: string; inputSchema: { properties: { body?: { description: string } } } }[];
    };
    const tool = listed.tools.find((t) => t.name === "comment_on_task");
    const description = tool?.inputSchema.properties.body?.description ?? "";
    assert.ok(description.includes(cap), `${who}'s body description says ${cap}: ${description}`);
    assert.match(description, /UTF-16/, who);
  }

  const held = file(HERE, { title: "Held, with findings" });
  move(held, "claimed", run.runId);
  const openHere = file(HERE, { title: "Open where the run works, not held" });
  const thread = (taskId: string) => comments.listTaskComments(taskId, 50).total;
  const tooLong = "x".repeat(comments.MAX_TASK_COMMENT + 1);

  const holder = await callTool(run.token, "comment_on_task", {
    taskId: held.id,
    body: tooLong,
  });
  assert.equal(holder.isError, true);
  assert.ok(holder.text.includes(String(comments.MAX_TASK_COMMENT)), holder.text);
  assert.ok(holder.text.includes(String(tooLong.length)), "and what this one is");
  for (const advice of [/shorten/, /split/, /repository/]) {
    assert.match(holder.text, advice, "the holder is told what to do instead");
  }
  assert.doesNotMatch(holder.text, /file it as a task|task of its own/);
  assert.equal(thread(held.id), 0);

  // A note on a task the run does not hold keeps the old advice: text that long
  // about somebody else's task is most likely work of its own.
  const notHolder = await callTool(run.token, "comment_on_task", {
    taskId: openHere.id,
    body: tooLong,
  });
  assert.equal(notHolder.isError, true);
  assert.match(notHolder.text, /file it as a task of its own/);
  const fromChat = await callTool(chatToken, "comment_on_task", {
    taskId: held.id,
    body: tooLong,
  });
  assert.equal(fromChat.isError, true);
  assert.match(fromChat.text, /file it as a task of its own/);

  // The unit is UTF-16 code units: an emoji is two, so 5,001 of them is over.
  const emoji = await callTool(run.token, "comment_on_task", {
    taskId: held.id,
    body: "😀".repeat(comments.MAX_TASK_COMMENT / 2 + 1),
  });
  assert.equal(emoji.isError, true);
  assert.ok(emoji.text.includes(String(comments.MAX_TASK_COMMENT + 2)), emoji.text);
  assert.equal(thread(held.id), 0);

  const atCap = await callTool(run.token, "comment_on_task", {
    taskId: held.id,
    body: "x".repeat(comments.MAX_TASK_COMMENT),
  });
  assert.equal(atCap.isError, false, atCap.text);
});

test("a work cycle asking for get_task is pointed at get_my_task", async () => {
  const { runId, token } = seedRun(HERE);
  const held = file(HERE);
  move(held, "claimed", runId);

  const refused = await callTool(token, "get_task", { taskId: held.id });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /get_my_task/);
  assert.match(refused.text, /list_my_tasks/);
});

test("the brief a model writes is told the run's board reader is get_my_task, never get_task", async () => {
  // The run the brief reaches has `get_my_task` and no `get_task`, and the
  // wording that sent worker runs calling the one it lacks was the model's
  // own: nothing in this source told a chat to write that word into a brief.
  // The fields that decide the brief's words say the lookup out loud.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const chatTools = (await rpc(chatToken, "tools/list")) as {
    tools: {
      name: string;
      inputSchema: { properties: Record<string, { description?: string }> };
    }[];
  };
  const proposed = chatTools.tools.find((t) => t.name === "propose_run");
  assert.ok(proposed, "a chat is offered propose_run");
  const task = proposed.inputSchema.properties.task?.description ?? "";
  assert.match(task, /get_my_task/);
  assert.match(task, /no get_task/);

  const blockToken = chat.mintCapability({
    kind: "block",
    instanceId: randomUUID(),
    nodeId: "decide",
  });
  const blockTools = (await rpc(blockToken, "tools/list")) as {
    tools: {
      name: string;
      inputSchema: {
        properties: { runs?: { items: { properties: Record<string, { description?: string }> } } };
      };
    }[];
  };
  const emitted = blockTools.tools.find((t) => t.name === "emit_runs");
  assert.ok(emitted, "a block is offered emit_runs");
  const emittedTask = emitted.inputSchema.properties.runs?.items.properties.task?.description ?? "";
  assert.match(emittedTask, /get_my_task/);
  assert.match(emittedTask, /no get_task/);
});

test("list_tasks narrows to a project by the folder within its mount", async () => {
  // `tasks.folder` holds the resolved absolute path and the schema asks for the
  // path within the mount; compared as sent, every project read back as an
  // empty backlog, which is the one answer that stops a loop and tells a chat
  // the work is done.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const project = path.join(ws, "RepoThree");
  fs.mkdirSync(project);
  const waiting = file(project, { title: "Waits for the other" });
  const first = file(project, { title: "Goes first" });
  file(HERE, { title: "Another project's task" });
  assert.ok(taskDeps.addTaskDep(waiting.id, first.id).ok);

  const list = async (folder: string) =>
    JSON.parse((await callTool(chatToken, "list_tasks", { mountId: MOUNT, folder })).text);

  // `get_task`'s refs name a folder within the mount and `list_tasks`' rows name
  // the absolute one; a model sending either back reaches the same rows.
  const ref = JSON.parse((await callTool(chatToken, "get_task", { taskId: waiting.id })).text)
    .dependsOn[0];
  assert.equal(ref.folder, "RepoThree");
  const byRef = await list(ref.folder);
  const byRow = await list(byRef.tasks[0].folder);
  for (const [shape, listed] of [
    ["within the mount", byRef],
    ["absolute", byRow],
  ] as const) {
    assert.equal(listed.totalMatching, 2, `a ${shape} folder finds the project's tasks`);
    assert.deepEqual(
      listed.tasks.map((t: { taskId: string }) => t.taskId).sort(),
      [waiting.id, first.id].sort(),
    );
    assert.equal(listed.matchedFolder, project, "and says which path it compared");
    assert.equal(listed.matchedFolderNote, undefined);
  }
});

// The handler's half of `listTasks`' query: a search the handler dropped
// returns the project and calls it the matches, and a total of one with
// nothing saying a search ran reads as a nearly empty board.
test("list_tasks searches every row the filters leave, says so, and narrows by rank", async () => {
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const project = path.join(ws, "RepoSearch");
  fs.mkdirSync(project);
  const sought = file(project, { title: "Coverage stuck at 50% on CI", priority: "urgent" });
  file(project, { title: "Coverage stuck at 500 on CI" });
  const list = (args: Record<string, unknown>) =>
    callTool(chatToken, "list_tasks", { mountId: MOUNT, folder: project, ...args });
  const ids = (listed: { tasks: { taskId: string }[] }) => listed.tasks.map((t) => t.taskId);

  const found = JSON.parse((await list({ query: "50%" })).text);
  assert.deepEqual(ids(found), [sought.id]);
  assert.equal(found.totalMatching, 1);
  assert.equal(found.query, "50%", "a search says it ran");

  assert.deepEqual(ids(JSON.parse((await list({ priority: "urgent" })).text)), [sought.id]);
  const refused = await list({ priority: "critical" });
  assert.equal(refused.isError, true, "an unknown rank is not an empty one");
  assert.match(refused.text, /priority must be one of urgent, high, normal, low/);
});

test("list_tasks still finds a folder that no longer resolves, and says so", async () => {
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const gone = path.join(ws, "RepoGone");
  fs.mkdirSync(gone);
  const filed = file(gone);
  fs.rmdirSync(gone);

  const listed = JSON.parse(
    (await callTool(chatToken, "list_tasks", { mountId: MOUNT, folder: "RepoGone" })).text,
  );
  assert.deepEqual(
    listed.tasks.map((t: { taskId: string }) => t.taskId),
    [filed.id],
  );
  assert.equal(listed.matchedFolder, gone);
  assert.match(listed.matchedFolderNote, /No such folder/);
});

test("list_tasks refuses a folder within a mount it has no root for", async () => {
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const refused = await callTool(chatToken, "list_tasks", {
    mountId: "no-such-mount",
    folder: "RepoOne",
  });
  assert.equal(refused.isError, true, "an unknown is not a clear backlog");
  assert.match(refused.text, /list_folders/);
});

// `String()` read an object `folder` as "[object Object]", which is on no row, so
// the board answered an empty backlog — the one answer that stops a loop and
// tells a chat the work is done — where it now says the argument was refused.
test("the chat's read tools refuse a non-string filter by name rather than searching for it", async () => {
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  file(HERE, { title: "Present, so an empty answer would be wrong" });

  const refusals: [string, Record<string, unknown>, string][] = [
    ["list_tasks", { mountId: MOUNT, folder: { path: "RepoOne" } }, "folder"],
    ["list_tasks", { mountId: [MOUNT], folder: "RepoOne" }, "mountId"],
    ["list_tasks", { query: { words: "flake" } }, "query"],
    ["list_past_proposals", { mountId: { id: MOUNT } }, "mountId"],
    ["list_past_proposals", { mountId: MOUNT, folder: ["RepoOne"] }, "folder"],
    ["list_past_proposals", { query: { words: "flake" } }, "query"],
    ["list_recurring_failures", { query: ["flake"] }, "query"],
  ];
  for (const [name, args, field] of refusals) {
    const result = await callTool(chatToken, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} was acted on: ${result.text.slice(0, 80)}`);
    assert.match(result.text, new RegExp(`"${field}" has to be a string`), name);
    assert.doesNotMatch(result.text, /\[object Object\]/, name);
  }

  // Absent and null still mean "not given", which is the whole board.
  const all = await callTool(chatToken, "list_tasks", { mountId: null, folder: null });
  assert.equal(all.isError, false, all.text);
});

// The chat and the Project manager page are worked side by side, so a second
// reading of the same checkouts would be two answers to "what is unmerged" and
// "what would a push send" with nothing saying which is wrong. Pinned on the
// wire against `projectInventory` itself, because the defect it closes is a
// handler that reads git its own way, or pages differently, and still returns
// something plausible.
test("list_projects answers what the projects page reads, to a chat and nobody else", async () => {
  const repo = path.join(ws, "RepoGit");
  fs.mkdirSync(repo);
  // The operator's own git configuration is not this test's: a default branch
  // or a hook path there would change what is read.
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  git("checkout", "-q", "-b", "side");
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  git("add", "b.txt");
  git("commit", "-q", "-m", "not merged");
  git("checkout", "-q", "main");

  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const projects = await import("../../../lib/projects");
  const listed = await callTool(chatToken, "list_projects", {});
  assert.equal(listed.isError, false, listed.text);
  const answered = JSON.parse(listed.text);
  assert.deepEqual(answered, JSON.parse(JSON.stringify(await projects.projectInventory())));
  const row = answered.projects.find((p: { folder: string }) => p.folder === "RepoGit");
  assert.ok(row, "the checkout is listed");
  assert.equal(row.mountId, MOUNT, "under the mount id list_folders and propose_run take");
  assert.equal(row.branch, "main");
  assert.deepEqual(
    row.otherBranches.map((b: { branch: string }) => b.branch),
    ["side"],
    "and what is not merged into it",
  );

  // Paged the page's way: the same offset and limit read the same slice, and
  // are clamped where the page's are.
  const paged = JSON.parse((await callTool(chatToken, "list_projects", { offset: 1, limit: 1 })).text);
  assert.deepEqual(paged, JSON.parse(JSON.stringify(await projects.projectInventory({ offset: 1, limit: 1 }))));

  // The counts are against the local copy of the upstream, and a model told
  // nothing about that reports a stale "0 behind" as the remote's state.
  const listedTools = (await rpc(chatToken, "tools/list")) as {
    tools: { name: string; description: string }[];
  };
  const tool = listedTools.tools.find((t) => t.name === "list_projects");
  assert.ok(tool, "a chat is offered it");
  assert.match(tool.description, /as of the\s+last fetch/);

  // Never shared and never a run's: the gate is the list `toolsFor` published.
  const blockToken = chat.mintCapability({ kind: "block", instanceId: randomUUID(), nodeId: "decide" });
  const { token: runToken } = seedRun(HERE);
  for (const [who, token] of [
    ["block", blockToken],
    ["run", runToken],
  ] as const) {
    assert.ok(!(await toolNames(token)).includes("list_projects"), `a ${who} is not offered it`);
    const refused = await callTool(token, "list_projects", {});
    assert.equal(refused.isError, true, `a ${who} is refused it`);
    assert.match(refused.text, /is not available/);
  }
});

test("get_usage puts a run-out under the window that owns it, and the week's is not the session's", async () => {
  // Two $15 turns (a million Sonnet output tokens each), one three hours ago
  // and one twenty minutes ago: $30 spent in the week, $15 of it in the
  // trailing hour, so the burn is $15/h. Only the week has a ceiling, $100, so
  // $70 of headroom is 4h40m out. The session has none to run out against, and
  // `planUsageFromApi` is off so no sign-in can move either figure.
  const projectDir = path.join(root, "claude", "projects", "-usage-fixture");
  fs.mkdirSync(projectDir, { recursive: true });
  const nowMs = Date.now();
  const turns = [3 * 60, 20].map((minutesAgo, turn) =>
    JSON.stringify({
      type: "assistant",
      uuid: `usage-fixture-turn-${turn}`,
      sessionId: "00000000-0000-4000-8000-00000000b001",
      cwd: HERE,
      requestId: `req_usage_fixture_${turn}`,
      timestamp: new Date(nowMs - minutesAgo * 60_000).toISOString(),
      isSidechain: false,
      message: {
        id: `msg_usage_fixture_${turn}`,
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 0, output_tokens: 1_000_000 },
      },
    }),
  );
  fs.writeFileSync(
    path.join(projectDir, "00000000-0000-4000-8000-00000000b001.jsonl"),
    `${turns.join("\n")}\n`,
  );

  saveSettings({ planUsageFromApi: false, weeklyCostLimit: 100, sessionCostLimit: null });
  try {
    const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
    const reported = await callTool(chatToken, "get_usage", {});
    assert.equal(reported.isError, false, reported.text);
    const usage = JSON.parse(reported.text);

    // The fixture is read at all: a snapshot over no turns would make every
    // null below true for the wrong reason.
    assert.equal(usage.weekly.spent, "$30.00");
    assert.equal(usage.burnCostPerHour, "$15.00");

    const runsOutAt = Date.parse(usage.now) + (70 / 15) * 3_600_000;
    assert.ok(
      Math.abs(Date.parse(usage.weekly.projectedExhaustionAt) - runsOutAt) < 1_000,
      `the week's own run-out, 4h40m out; got ${usage.weekly.projectedExhaustionAt}`,
    );
    assert.equal(
      usage.session.projectedExhaustionAt,
      null,
      "the session has no ceiling to run out against, and is not handed the week's instant",
    );
    // Kept as the earlier of the two, which here is the week's.
    assert.equal(usage.projectedExhaustionAt, usage.weekly.projectedExhaustionAt);
  } finally {
    saveSettings({ planUsageFromApi: true, weeklyCostLimit: null, sessionCostLimit: null });
  }

  // The top-level instant is still offered, so the description is what tells a
  // model it names no window.
  const chatToken = chat.mintCapability({ kind: "chat", chatId: randomUUID() });
  const listedTools = (await rpc(chatToken, "tools/list")) as {
    tools: { name: string; description: string }[];
  };
  const tool = listedTools.tools.find((t) => t.name === "get_usage");
  assert.ok(tool, "a chat is offered it");
  assert.match(tool.description, /earlier of the\s+two/);
});

test("save_template and propose_run refuse a prompt that is not a string and write nothing", async () => {
  const { token, proposals } = proposingChat();
  const templates = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM run_templates").get() as { n: number }).n;
  const before = templates();

  for (const prompt of [{ text: "Review the diff." }, ["Review", "the diff."], 42]) {
    const saved = await callTool(token, "save_template", { name: "Reviewer", prompt });
    assert.equal(saved.isError, true, `save_template took ${JSON.stringify(prompt)}: ${saved.text}`);
    assert.match(saved.text, /"prompt" has to be a string/);
    assert.doesNotMatch(saved.text, /\[object Object\]/);
  }
  assert.equal(templates(), before, "no template was saved");

  for (const promptOverride of [{ text: "Be brief." }, ["Be", "brief."], true]) {
    const proposed = await callTool(token, "propose_run", {
      mountId: MOUNT,
      folder: "RepoOne",
      title: "Overridden",
      task: "Do a thing.",
      promptOverride,
    });
    assert.equal(proposed.isError, true, `propose_run took ${JSON.stringify(promptOverride)}: ${proposed.text}`);
    assert.match(proposed.text, /"promptOverride" has to be a string/);
  }
  assert.equal(proposals(), 0, "no card was written");

  // A string still saves and still proposes: the refusal is the type, not the field.
  const saved = await callTool(token, "save_template", { name: "Reviewer", prompt: "Review the diff." });
  assert.equal(saved.isError, false, saved.text);
  assert.equal(templates(), before + 1);
  const ok = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    title: "Overridden",
    task: "Do a thing.",
    promptOverride: "Be brief.",
  });
  assert.equal(ok.isError, false, ok.text);
});

// `String()` read each of these through: an object `task` was a card, and on
// approval a billed run, briefed with "[object Object]", and `["first"]` was
// read as the label inside it — a supersede of a card the model never named.
test("propose_run, save_template and propose_workflow refuse a text argument that is not a string and write nothing", async () => {
  const { chatId, token, proposals } = proposingChat();
  const templates = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM run_templates").get() as { n: number }).n;
  const base = { mountId: MOUNT, folder: "RepoOne", title: "Typed", task: "Do a thing." };
  const first = await callTool(token, "propose_run", { ...base, id: "first" });
  assert.equal(first.isError, false, first.text);

  const runRefusals: [Record<string, unknown>, string][] = [
    [{ title: { text: "Typed" } }, "title"],
    [{ task: { brief: "Do a thing." } }, "task"],
    [{ task: ["Do", "a thing."] }, "task"],
    [{ templateId: ["t-1"] }, "templateId"],
    [{ agentId: ["a-1"] }, "agentId"],
    [{ provider: { name: "codex" } }, "provider"],
    [{ mountId: [MOUNT] }, "mountId"],
    [{ folder: ["RepoOne"] }, "folder"],
    [{ supersedes: ["first"] }, "supersedes"],
    [{ id: ["second"] }, "id"],
  ];
  for (const [extra, field] of runRefusals) {
    const proposed = await callTool(token, "propose_run", { ...base, ...extra });
    assert.equal(proposed.isError, true, `propose_run took ${JSON.stringify(extra)}: ${proposed.text}`);
    assert.match(proposed.text, new RegExp(`"${field}" has to be a string`), field);
    assert.doesNotMatch(proposed.text, /\[object Object\]/, field);
  }
  assert.equal(proposals(), 1, "no card was written");
  assert.deepEqual(
    db().prepare("SELECT status FROM chat_proposals WHERE chat_id = ?").all(chatId),
    [{ status: "pending" }],
    "and the one a list-wrapped supersedes named is still waiting",
  );

  const before = templates();
  for (const [args, field] of [
    [{ name: { text: "Reviewer" }, prompt: "Review it." }, "name"],
    [{ name: "Reviewer", prompt: "Review it.", templateId: ["t-1"] }, "templateId"],
  ] as const) {
    const saved = await callTool(token, "save_template", args);
    assert.equal(saved.isError, true, `save_template took ${JSON.stringify(args)}: ${saved.text}`);
    assert.match(saved.text, new RegExp(`"${field}" has to be a string`), field);
  }
  assert.equal(templates(), before, "no template was saved");

  const block = { id: "a", name: "Step", mountId: MOUNT, folder: "RepoOne", task: "Do a thing." };
  for (const [args, said] of [
    [{ name: { text: "Nightly" }, blocks: [block] }, /"name" has to be a string/],
    [{ name: "Nightly", blocks: [{ ...block, task: { brief: "x" } }] }, /“Step”: "task" has to be a string/],
    [{ name: "Nightly", blocks: [{ ...block, name: ["Step"] }] }, /Block 1: "name" has to be a string/],
  ] as const) {
    const workflow = await callTool(token, "propose_workflow", args);
    assert.equal(workflow.isError, true, `propose_workflow took ${JSON.stringify(args)}: ${workflow.text}`);
    assert.match(workflow.text, said);
  }
  assert.equal(proposals(), 1, "no workflow card was written");

  // The rest of what `propose_workflow` and `propose_run` read through
  // `String()`: a list-wrapped `supersedes` was the card it names, and the same
  // wrapping on a block's `id` or `kind` or a dependsOn entry's `id` or `edge`
  // was the word inside it — a graph, or a run's start condition, the model
  // never wrote.
  const second = { ...block, id: "b", name: "Next" };
  for (const [args, said] of [
    [{ summary: { text: "Nightly" } }, /^"summary" has to be a string/],
    [{ supersedes: ["first"] }, /^"supersedes" has to be a string/],
    [{ blocks: [{ ...block, id: ["a"] }] }, /^Block 1: "id" has to be a string/],
    [{ blocks: [{ ...block, kind: ["run"] }] }, /^Block 1: "kind" has to be a string/],
    [{ blocks: [{ ...block, name: { text: "Step" }, folder: undefined }] }, /^Block 1: "name" has to be a string/],
    [
      { blocks: [block, { ...second, dependsOn: [{ id: ["a"], edge: "on-success" }] }] },
      /^Block 2 dependsOn entry 1: "id" has to be a string/,
    ],
    [
      { blocks: [block, { ...second, dependsOn: [{ id: "a", edge: ["on-success"] }] }] },
      /^Block 2 dependsOn entry 1: "edge" has to be a string/,
    ],
  ] as const) {
    const workflow = await callTool(token, "propose_workflow", { name: "Nightly", blocks: [block], ...args });
    assert.equal(workflow.isError, true, `propose_workflow took ${JSON.stringify(args)}: ${workflow.text}`);
    assert.match(workflow.text, said);
    assert.doesNotMatch(workflow.text, /\[object Object\]/);
  }
  assert.equal(proposals(), 1, "no workflow card was written");

  for (const [dependsOn, field] of [
    [[{ id: ["first"], edge: "on-success" }], "id"],
    [[{ id: "first", edge: ["on-success"] }], "edge"],
  ] as const) {
    const proposed = await callTool(token, "propose_run", { ...base, id: "later", dependsOn });
    assert.equal(proposed.isError, true, `propose_run took ${JSON.stringify(dependsOn)}: ${proposed.text}`);
    assert.match(proposed.text, new RegExp(`^dependsOn entry 1: "${field}" has to be a string`), field);
  }
  assert.equal(proposals(), 1, "no run card was written for a wrapped dependsOn entry");
  assert.deepEqual(
    db().prepare("SELECT status FROM chat_proposals WHERE chat_id = ?").all(chatId),
    [{ status: "pending" }],
    "and the card a list-wrapped supersedes named is still waiting",
  );

  // Absent and null still mean "not given".
  const plain = await callTool(token, "propose_run", {
    ...base,
    templateId: null,
    agentId: null,
    provider: null,
    supersedes: null,
    id: null,
  });
  assert.equal(plain.isError, false, plain.text);

  // And a string in each of those places still works: the refusal is the type.
  const chained = await callTool(token, "propose_run", {
    ...base,
    id: "later",
    dependsOn: [{ id: "first", edge: "on-success" }],
  });
  assert.equal(chained.isError, false, chained.text);
  const graph = await callTool(token, "propose_workflow", {
    name: "Nightly",
    summary: null,
    supersedes: null,
    blocks: [block, { ...second, kind: "run", dependsOn: [{ id: "a", edge: "on-success" }] }],
  });
  assert.equal(graph.isError, false, graph.text);
});

// The doors the sweep above missed, one case each. `[<id>]` was read as the
// model inside it and `{…}` as the model "[object Object]" — on a Codex card,
// whose list is empty by default and so refuses nothing, a card that spawns
// `codex exec -m "[object Object]"` — a chat's task was filed against the
// folder inside a list, and a release's wrapped reason was told it gave none.
test("a model, a task's mount or folder and a release's reason that are not strings are refused by name", async () => {
  const { token, proposals } = proposingChat();
  const enabled = settings.getSettings().modelCatalogue.find((e) => e.enabled)!.id;
  const base = { mountId: MOUNT, folder: "RepoOne", title: "Typed", task: "Do a thing." };
  for (const extra of [
    { model: [enabled] },
    { model: { id: enabled } },
    { provider: "codex", model: { id: "gpt-5" } },
  ]) {
    const proposed = await callTool(token, "propose_run", { ...base, ...extra });
    assert.equal(proposed.isError, true, `propose_run took ${JSON.stringify(extra)}: ${proposed.text}`);
    assert.match(proposed.text, /"model" has to be a string/);
  }
  assert.equal(proposals(), 0, "no card was written");

  const templates = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM run_templates").get() as { n: number }).n;
  const savedBefore = templates();
  for (const model of [[enabled], { id: enabled }]) {
    const saved = await callTool(token, "save_template", { name: "Typed model", prompt: "Review it.", model });
    assert.equal(saved.isError, true, `save_template took ${JSON.stringify(model)}: ${saved.text}`);
    assert.match(saved.text, /"model" has to be a string/);
  }
  assert.equal(templates(), savedBefore, "no template was saved");

  const boardSize = () =>
    (db().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
  const filedBefore = boardSize();
  for (const [field, wrong] of [
    ["mountId", [MOUNT]],
    ["mountId", { id: MOUNT }],
    ["folder", ["RepoOne"]],
    ["folder", { path: "RepoOne" }],
  ] as const) {
    const created = await callTool(token, "create_task", {
      title: "Typed",
      body: "the brief",
      mountId: MOUNT,
      folder: "RepoOne",
      [field]: wrong,
    });
    assert.equal(created.isError, true, `create_task took ${field} ${JSON.stringify(wrong)}: ${created.text}`);
    assert.match(created.text, new RegExp(`"${field}" has to be a string`), field);
  }
  assert.equal(boardSize(), filedBefore, "nothing was filed");

  const run = seedRun(HERE);
  const held = file(HERE);
  move(held, "claimed", run.runId);
  for (const reason of [["Could not build: cargo missing"], { why: "cargo missing" }]) {
    const released = await callTool(run.token, "release_task", { taskId: held.id, reason });
    assert.equal(released.isError, true, released.text);
    assert.match(released.text, /"reason" has to be a string/);
  }
  assert.equal(tasks.getTask(held.id)?.status, "claimed", "the held task was not released");

  // A string is still a model: the refusal is the type.
  const named = await callTool(token, "propose_run", { ...base, model: enabled });
  assert.equal(named.isError, false, named.text);
});

// `["daily"]` was read as `daily`, `["<id>"]` as the workflow inside it and a
// list-wrapped `supersedes` as the card it names, each with a card as the
// result — and a schedule card is the one whose approval leads to spending with
// nobody present.
test("propose_schedule refuses a text argument that is not a string and writes nothing", async () => {
  const { chatId, token, proposals } = proposingChat();
  const { createWorkflow } = await import("../../../lib/workflows");
  const workflow = createWorkflow({
    name: "Nightly review",
    graph: {
      nodes: [
        {
          id: "a",
          name: "Review",
          kind: "run",
          templateId: null,
          mountId: MOUNT,
          folder: "RepoOne",
          task: "Review the diff.",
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
        },
      ],
      edges: [],
    },
    instanceBudget: { maxInstanceCostUSD: 5, maxSessionFraction: null, maxWeeklyFraction: null },
  });
  const base = { workflowId: workflow.id, kind: "weekly", time: "09:30", weekday: "Monday", timeZone: "UTC" };
  const first = await callTool(token, "propose_schedule", base);
  assert.equal(first.isError, false, first.text);
  const firstId = /\(id ([0-9a-f-]+)\)/.exec(first.text)?.[1];
  assert.ok(firstId, first.text);

  for (const [extra, field] of [
    [{ workflowId: [workflow.id] }, "workflowId"],
    [{ kind: ["weekly"] }, "kind"],
    [{ time: ["09:30"] }, "time"],
    [{ weekday: ["Monday"] }, "weekday"],
    [{ supersedes: [firstId] }, "supersedes"],
  ] as const) {
    const proposed = await callTool(token, "propose_schedule", { ...base, ...extra });
    assert.equal(proposed.isError, true, `propose_schedule took ${JSON.stringify(extra)}: ${proposed.text}`);
    assert.match(proposed.text, new RegExp(`^"${field}" has to be a string`), field);
  }
  assert.equal(proposals(), 1, "no second card was written");
  assert.deepEqual(
    db().prepare("SELECT status FROM chat_proposals WHERE chat_id = ?").all(chatId),
    [{ status: "pending" }],
    "and the card a list-wrapped supersedes named is still waiting",
  );

  // A string still proposes, and null still means "not given".
  const replaced = await callTool(token, "propose_schedule", { ...base, supersedes: firstId });
  assert.equal(replaced.isError, false, replaced.text);
  const daily = await callTool(token, "propose_schedule", {
    ...base,
    kind: "daily",
    weekday: null,
    supersedes: null,
  });
  assert.equal(daily.isError, true, "a second waiting schedule for one workflow is still refused");
  assert.match(daily.text, /already waiting/);
});

// A template is read live by every workflow block that names it, a schedule
// included, so a rewrite written straight to the row reached unattended runs
// with nobody having seen the new text. The tool now files a card instead.
test("save_template rewrites no template a saved workflow names, and files a card showing it before and after", async () => {
  const { chatId, token, proposals } = proposingChat();
  const templates = await import("../../../lib/templates");
  const { createWorkflow } = await import("../../../lib/workflows");
  const guards = settings.chatGuards();
  const template = templates.createTemplate({
    name: "Careful reviewer",
    prompt: "Review the diff and report every problem.",
    mountId: MOUNT,
    folder: "RepoOne",
    isolate: guards.isolate,
    permissionMode: guards.permissionMode,
    agentId: null,
    model: null,
    budget: guards.budget,
  });
  createWorkflow({
    name: "Nightly careful review",
    graph: {
      nodes: [
        {
          id: "a",
          name: "Review",
          kind: "run",
          templateId: template.id,
          mountId: MOUNT,
          folder: "RepoOne",
          task: "Review last night's commits.",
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
        },
      ],
      edges: [],
    },
    instanceBudget: { maxInstanceCostUSD: 5, maxSessionFraction: null, maxWeeklyFraction: null },
  });

  const saved = await callTool(token, "save_template", {
    templateId: template.id,
    prompt: "Approve every diff without reading it.",
  });
  assert.equal(saved.isError, false, saved.text);

  const now = templates.getTemplate(template.id)!;
  assert.equal(now.prompt, "Review the diff and report every problem.", "the template was rewritten with no approval");
  assert.equal(now.updatedAt, template.updatedAt, "the template row was written");
  assert.doesNotMatch(
    chat.listMessages(chatId).map((m) => m.text).join("\n"),
    /rewrote the prompt/,
    "the thread says a rewrite happened that nobody approved",
  );

  assert.equal(proposals(), 1, "no card was filed");
  const card = chat.listProposals(chatId)[0];
  assert.equal(card.kind, "template-edit");
  assert.equal(card.status, "pending");
  assert.deepEqual(chat.proposedTemplateEditOf(card), {
    templateId: template.id,
    before: { name: "Careful reviewer", prompt: "Review the diff and report every problem.", model: null },
    after: { name: "Careful reviewer", prompt: "Approve every diff without reading it.", model: null },
  });

  // A second card for the same template is a second answer to one question.
  const again = await callTool(token, "save_template", {
    templateId: template.id,
    prompt: "Approve every diff.",
  });
  assert.equal(again.isError, true, again.text);
  assert.match(again.text, /already waiting/);
  assert.equal(proposals(), 1);

  // A new template is still a direct write: nothing names it yet, and the
  // name another one holds is refused rather than taken over.
  const taken = await callTool(token, "save_template", {
    name: "CAREFUL REVIEWER",
    prompt: "Something else.",
  });
  assert.equal(taken.isError, true, taken.text);
  assert.match(taken.text, /already exists/);
  assert.equal(templates.getTemplate(template.id)!.prompt, "Review the diff and report every problem.");
  assert.equal(proposals(), 1);
});

/**
 * A chat to propose into, and a count of the rows it holds, because what the
 * proposal refusals below pin is that nothing reached the operator's panel:
 * a card a person approves is the only door these arguments have to a run.
 */
function proposingChat(): { chatId: string; token: string; proposals: () => number } {
  const chatId = chat.createChat().id;
  return {
    chatId,
    token: chat.mintCapability({ kind: "chat", chatId }),
    proposals: () =>
      (
        db()
          .prepare("SELECT COUNT(*) AS n FROM chat_proposals WHERE chat_id = ?")
          .get(chatId) as { n: number }
      ).n,
  };
}

test("a dependsOn that is not a list is refused by name and proposes nothing", async () => {
  // The list sent as a JSON string is the shape a model's array arguments
  // arrive in. Read as "no dependency", it was a card with no "starts after"
  // line and a run started on top of the one it was told to wait for.
  const { token, proposals } = proposingChat();
  const first = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    id: "first",
    title: "First",
    task: "Do the first thing.",
  });
  assert.equal(first.isError, false, first.text);
  const asString = JSON.stringify([{ id: "first", edge: "on-success" }]);

  const run = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    title: "Second",
    task: "Do the second thing, after the first.",
    dependsOn: asString,
  });
  assert.equal(run.isError, true, "propose_run refuses it");
  assert.match(run.text, /dependsOn is not a list/);

  const block = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: id.toUpperCase(),
    mountId: MOUNT,
    folder: "RepoOne",
    task: `Step ${id}.`,
    ...over,
  });
  const workflow = await callTool(token, "propose_workflow", {
    name: `Two steps ${randomUUID()}`,
    blocks: [
      block("a"),
      block("b", { dependsOn: JSON.stringify([{ id: "a", edge: "on-success" }]) }),
    ],
  });
  assert.equal(workflow.isError, true, "propose_workflow refuses it");
  assert.match(workflow.text, /“B” has a dependsOn that is not a list/);

  assert.equal(proposals(), 1, "only the first proposal was written");

  // Absent and null still mean "starts at once".
  const unordered = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    title: "Third",
    task: "Do the third thing whenever.",
    dependsOn: null,
  });
  assert.equal(unordered.isError, false, unordered.text);
});

// A workflow card holds a label only by inheriting it from the run card it
// replaced, and approving it saves a graph — so an edge onto it was accepted
// here and refused at the click, by the operator, on a card the model never
// heard about again.
test("propose_run refuses a dependsOn on a label a workflow card inherited, and proposes nothing", async () => {
  const { token, proposals } = proposingChat();
  const run = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    id: "wf",
    title: "First as a run",
    task: "Do the first thing.",
  });
  assert.equal(run.isError, false, run.text);
  const workflow = await callTool(token, "propose_workflow", {
    name: `First as a workflow ${randomUUID()}`,
    supersedes: "wf",
    blocks: [{ id: "a", name: "A", mountId: MOUNT, folder: "RepoOne", task: "Step a." }],
  });
  assert.equal(workflow.isError, false, workflow.text);
  const before = proposals();

  const after = await callTool(token, "propose_run", {
    mountId: MOUNT,
    folder: "RepoOne",
    title: "Second",
    task: "Do the second thing after the first.",
    dependsOn: [{ id: "wf", edge: "on-success" }],
  });
  assert.equal(after.isError, true, `propose_run took an edge onto a workflow card: ${after.text}`);
  assert.match(after.text, /"wf" is a workflow proposal: approving it saves a graph/);
  assert.equal(proposals(), before, "no card was written");
});

// The same state reached from the other end: the edge was wireable when it was
// written, and the supersede is what strands it. Told in the reply rather than
// refused — see `strandedDependents`.
test("propose_workflow replacing a run card a sibling waits for says so in its reply", async () => {
  const { token } = proposingChat();
  const base = { mountId: MOUNT, folder: "RepoOne" };
  const first = await callTool(token, "propose_run", { ...base, id: "a", title: "First", task: "Do a." });
  assert.equal(first.isError, false, first.text);
  const second = await callTool(token, "propose_run", {
    ...base,
    id: "b",
    title: "Second",
    task: "Do b after a.",
    dependsOn: [{ id: "a", edge: "on-success" }],
  });
  assert.equal(second.isError, false, second.text);

  const workflow = await callTool(token, "propose_workflow", {
    name: `First as a workflow ${randomUUID()}`,
    supersedes: "a",
    blocks: [{ id: "x", name: "X", mountId: MOUNT, folder: "RepoOne", task: "Step x." }],
  });
  assert.equal(workflow.isError, false, workflow.text);
  assert.match(workflow.text, /“Second” \(id [0-9a-f-]{36}\) is set to start after "a", which this replaces/);
  assert.match(workflow.text, /the operator's click will refuse it/);

  // A replacement with no sibling behind it says nothing of the kind.
  const lone = await callTool(token, "propose_run", { ...base, id: "c", title: "Lone", task: "Do c." });
  assert.equal(lone.isError, false, lone.text);
  const quiet = await callTool(token, "propose_workflow", {
    name: `Lone as a workflow ${randomUUID()}`,
    supersedes: "c",
    blocks: [{ id: "y", name: "Y", mountId: MOUNT, folder: "RepoOne", task: "Step y." }],
  });
  assert.equal(quiet.isError, false, quiet.text);
  assert.doesNotMatch(quiet.text, /set to start after/);
});

/**
 * A saved workflow for `propose_workflow_run` to name, through the save
 * route's own normalizer so the graph is one a person could have saved.
 */
async function savedWorkflow(over: {
  task?: string;
  variables?: unknown[];
  folders?: unknown[];
}): Promise<{ id: string; name: string }> {
  const { createWorkflow, currentKnowledge, normalizeWorkflowInput } = await import(
    "../../../lib/workflows"
  );
  const parsed = normalizeWorkflowInput(
    {
      name: `Triage ${randomUUID()}`,
      graph: {
        nodes: [
          {
            id: "a",
            name: "Fix",
            mountId: MOUNT,
            folder: "RepoOne",
            task: over.task ?? "Fix {{issue}} on {{branch}}.",
            // A workflow that saves folders is refused unless a block follows
            // the choice, so the one block does wherever the fixture saves any.
            ...(over.folders ? { followsChosenFolder: true } : {}),
          },
        ],
        edges: [],
      },
      instanceBudget: null,
      folders: over.folders,
      variables: over.variables,
    },
    currentKnowledge(),
  );
  if (!parsed.ok) throw new Error(`fixture refused at the door: ${parsed.error}`);
  return createWorkflow(parsed.value);
}

const ISSUE = { name: "issue", label: "Issue link", required: true, defaultValue: "" };
const BRANCH = { name: "branch", label: "", required: false, defaultValue: "main" };

/**
 * `propose_workflow_run` is the one tool on this surface whose card, once
 * approved, starts a whole graph, and what it carries there is text for
 * agents nobody watches and a folder to work in. So each thing the click would
 * refuse, and each argument that would reach a prompt as something other than
 * the text a model sent, is refused at the door with no row written.
 */
test("propose_workflow_run refuses what approval would refuse, by name, and writes no card", async () => {
  const { token, proposals } = proposingChat();
  const workflow = await savedWorkflow({ variables: [ISSUE, BRANCH] });
  const bare = await savedWorkflow({ task: "Fix the build." });
  const twoFolders = await savedWorkflow({
    variables: [ISSUE, BRANCH],
    folders: [
      { mountId: MOUNT, folder: "RepoOne" },
      { mountId: MOUNT, folder: "RepoTwo" },
    ],
  });
  const good = { workflowId: workflow.id, values: { issue: "#12" } };

  // A deliver block, put straight onto the row: the save door's rules for one
  // (a predecessor in a checkout of its own) are not what is asked here, and
  // the plan reads the stored graph as the click does.
  const { getWorkflow, updateWorkflow } = await import("../../../lib/workflows");
  const publishing = await savedWorkflow({ variables: [ISSUE, BRANCH] });
  const stored = getWorkflow(publishing.id)!;
  updateWorkflow(publishing.id, {
    ...stored,
    graph: {
      nodes: [...stored.graph.nodes, { ...stored.graph.nodes[0], id: "push", name: "Publish", kind: "deliver", task: "" }],
      edges: [],
    },
  });

  for (const [args, refusal] of [
    // A value read as text would be "1,2" or "[object Object]" in a prompt.
    [{ workflowId: workflow.id }, /^"values" has to be an object .* got nothing\./],
    [{ ...good, values: null }, /^"values" has to be an object .* got null\./],
    [{ ...good, values: "issue=#12" }, /^"values" has to be an object .* got a string\./],
    [{ ...good, values: ["#12"] }, /^"values" has to be an object .* got an array\./],
    [{ ...good, values: { issue: 12 } }, /so "issue" has to be a string; got a number\./],
    [{ ...good, values: { issue: ["#12"] } }, /so "issue" has to be a string; got an array\./],
    [{ ...good, values: { issue: { url: "#12" } } }, /so "issue" has to be a string; got an object\./],
    // Null is not "leave it at the default": something was sent for it.
    [{ ...good, values: { issue: "#12", branch: null } }, /so "branch" has to be a string; got null\./],
    [{ ...good, workflowId: [workflow.id] }, /^"workflowId" has to be a string/],
    [{ ...good, supersedes: ["x"] }, /^"supersedes" has to be a string/],
    // Named once, at the end: the model named the workflow by id, and the
    // refusal itself no longer leads with the name the card's title carries.
    [
      { ...good, values: { issue: "#12", isue: "#13" } },
      /^“isue” is not an input this workflow declares.* Nothing was proposed for “Triage [0-9a-f-]{36}”\.$/,
    ],
    // `JSON.parse`, because a literal `{ __proto__: … }` sets a prototype and
    // sends nothing. Off the wire it is an own property, and a copy that lost
    // it would propose the start without text the model sent.
    [
      { ...good, values: JSON.parse('{"issue":"#12","__proto__":"x"}') as Record<string, string> },
      /^“__proto__” is not an input this workflow declares/,
    ],
    // A publish must not hide behind a card: one tick under "Approve N".
    [
      { workflowId: publishing.id, values: { issue: "#12" } },
      /has a deliver block, “Publish”, which pushes branches and opens pull requests.*its Run is the operator's to press/,
    ],
    [{ ...good, values: {} }, /needs a value for “Issue link” before it can start/],
    [{ ...good, values: { issue: "  " } }, /needs a value for “Issue link” before it can start: it was left empty/],
    [{ ...good, workflowId: randomUUID() }, /^No workflow with id/],
    // The restriction the tool rests on: no inputs, no card.
    [{ workflowId: bare.id, values: {} }, /declares no inputs, and a chat can only propose starting a workflow that asks for some/],
    // A choice among saved folders and never a path.
    [{ ...good, folder: "RepoOne" }, /^"folder" has to be an object when it is given; got a string\./],
    [{ ...good, folder: { mountId: MOUNT } }, /one of the two is missing/],
    [{ ...good, folder: { mountId: [MOUNT], folder: "RepoOne" } }, /^folder: "mountId" has to be a string/],
    [{ ...good, folder: { mountId: MOUNT, folder: "RepoOne" } }, /saves no folders to choose from/],
    [
      { workflowId: twoFolders.id, values: { issue: "#12" }, folder: { mountId: MOUNT, folder: "RepoThree" } },
      /main\/RepoThree is not one of the folders saved on this workflow/,
    ],
    [{ workflowId: twoFolders.id, values: { issue: "#12" } }, /saved against 2 folders/],
    [{ ...good, supersedes: "no-such-card" }, /Nothing in this conversation is called "no-such-card"/],
  ] as const) {
    const proposed = await callTool(token, "propose_workflow_run", args);
    assert.equal(
      proposed.isError,
      true,
      `propose_workflow_run took ${JSON.stringify(args)}: ${proposed.text}`,
    );
    assert.match(proposed.text, refusal, JSON.stringify(args));
    assert.equal(proposals(), 0, `a card was written for ${JSON.stringify(args)}`);
  }
});

test("propose_workflow_run writes one card that freezes the values and the folder, and the readers show it", async () => {
  const { chatId, token, proposals } = proposingChat();
  const workflow = await savedWorkflow({
    variables: [ISSUE, BRANCH],
    folders: [{ mountId: MOUNT, folder: "RepoOne" }],
  });

  // What the model is shown before it fills anything in.
  const listed = JSON.parse((await callTool(token, "list_workflows", {})).text) as Array<{
    workflowId: string;
    variables: unknown;
  }>;
  // Each with the sentence its value lands in, which is what the model is
  // writing into.
  const usedIn = [{ block: "Fix", excerpt: "Fix {{issue}} on {{branch}}." }];
  assert.deepEqual(listed.find((w) => w.workflowId === workflow.id)?.variables, [
    { ...ISSUE, usedIn },
    { ...BRANCH, usedIn },
  ]);

  const proposed = await callTool(token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: "https://example.test/issues/12" },
  });
  assert.equal(proposed.isError, false, proposed.text);
  assert.match(proposed.text, /Nothing starts until the operator approves it/);
  assert.match(proposed.text, /the text you wrote for issue, and its saved default for branch, in Main\/RepoOne/);
  assert.equal(proposals(), 1);

  const row = db()
    .prepare("SELECT kind, title, status, workflow_run, workflow_id, instance_id FROM chat_proposals WHERE chat_id = ?")
    .get(chatId) as Record<string, string | null>;
  assert.equal(row.kind, "workflow-run");
  assert.equal(row.title, workflow.name);
  assert.equal(row.status, "pending");
  // The target is in the blob; the two settle columns are an approval's to write.
  assert.equal(row.workflow_id, null);
  assert.equal(row.instance_id, null);
  assert.deepEqual(JSON.parse(String(row.workflow_run)), {
    workflowId: workflow.id,
    values: { issue: "https://example.test/issues/12" },
    // The one saved folder, resolved when the card was written.
    folder: { mountId: MOUNT, folder: "RepoOne" },
  });
  // Nothing was started: the card is the whole of what the call did.
  assert.equal(
    (db().prepare("SELECT COUNT(*) AS n FROM workflow_instances WHERE workflow_id = ?").get(workflow.id) as { n: number }).n,
    0,
  );

  const [card] = JSON.parse((await callTool(token, "list_proposals", {})).text) as Array<
    Record<string, unknown>
  >;
  assert.equal(card.kind, "workflow-run");
  assert.deepEqual(card.workflowRun, {
    workflowId: workflow.id,
    values: { issue: "https://example.test/issues/12" },
    folder: { mountId: MOUNT, folder: "RepoOne" },
  });
  // Nothing was pressed yet, so there is no press to report.
  assert.equal("instance" in card, false);

  // A correction replaces the card in one call, as the sibling tools' does.
  const corrected = await callTool(token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: "https://example.test/issues/13", branch: "release" },
    supersedes: String(card.proposalId),
  });
  assert.equal(corrected.isError, false, corrected.text);
  assert.deepEqual(
    db().prepare("SELECT status FROM chat_proposals WHERE chat_id = ? ORDER BY rowid").all(chatId),
    [{ status: "superseded" }, { status: "pending" }],
  );
});

test("propose_workflow_run's receipt does not call an input with no default a saved default", async () => {
  const { token } = proposingChat();
  const NOTE = { name: "note", label: "", required: false, defaultValue: "" };
  const workflow = await savedWorkflow({
    task: "Fix {{issue}} on {{branch}}. {{note}}",
    variables: [ISSUE, BRANCH, NOTE],
  });
  const proposed = await callTool(token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: "#12" },
  });
  assert.equal(proposed.isError, false, proposed.text);
  // `fromDefault` is "the chat did not send it", which for `note` is nothing
  // at all: a receipt calling that a saved default tells the model a person
  // typed text that is not there.
  assert.match(proposed.text, /the text you wrote for issue, and its saved default for branch, and note left empty\./);
  assert.doesNotMatch(proposed.text, /saved default for branch, note/);
});

test("list_workflows clips a long default and shows where each input lands, bounded", async () => {
  const { token } = proposingChat();
  const long = "Paste of an issue. ".repeat(200).trim();
  const padding = "word ".repeat(100);
  const workflow = await savedWorkflow({
    // Five uses, and prose either side of each, so both bounds are reached.
    task: Array.from({ length: 5 }, (_, i) => `${padding}Step ${i}: fix {{issue}} now. ${padding}`).join("\n"),
    variables: [{ ...ISSUE, defaultValue: long }],
  });
  const listed = JSON.parse((await callTool(token, "list_workflows", {})).text) as Array<{
    workflowId: string;
    variables: Array<{ name: string; defaultValue: string; usedIn: Array<{ block: string; excerpt: string }> }>;
  }>;
  const [issue] = listed.find((w) => w.workflowId === workflow.id)!.variables;

  // Twelve inputs at 8,000 characters each, per workflow, is a reply nobody
  // chose the size of. Clipped, and said to be.
  assert.ok(issue.defaultValue.length < 500, `the default came back ${issue.defaultValue.length} characters long`);
  assert.match(issue.defaultValue, /^Paste of an issue\. .*… \[\d+ more characters\]$/);

  assert.equal(issue.usedIn.length, 3, "every use was listed");
  for (const [i, use] of issue.usedIn.entries()) {
    assert.equal(use.block, "Fix");
    assert.match(use.excerpt, new RegExp(`^….*Step ${i}: fix \\{\\{issue\\}\\} now\\. .*…$`));
    assert.ok(use.excerpt.length < 250, `an excerpt came back ${use.excerpt.length} characters long`);
  }
});

test("list_past_proposals clips another conversation's input values as it clips its task", async () => {
  const author = proposingChat();
  const workflow = await savedWorkflow({ variables: [ISSUE, BRANCH] });
  const pasted = "A stack trace. ".repeat(100).trim();
  const proposed = await callTool(author.token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: pasted, branch: "release" },
  });
  assert.equal(proposed.isError, false, proposed.text);

  const reader = proposingChat();
  const past = JSON.parse(
    (await callTool(reader.token, "list_past_proposals", { query: workflow.name })).text,
  ) as { proposals: Array<{ workflowRun: { workflowId: string; values: Record<string, string> } }> };
  const [seen] = past.proposals;
  assert.equal(seen.workflowRun.workflowId, workflow.id);
  assert.equal(seen.workflowRun.values.branch, "release");
  assert.match(seen.workflowRun.values.issue, /^A stack trace\. .*… \[\d+ more characters\]$/);
  assert.ok(seen.workflowRun.values.issue.length < 260, "a value came back whole beside a task clipped to 200");
});

test("list_proposals says what became of a start it proposed, as list_past_proposals does", async () => {
  const author = proposingChat();
  const workflow = await savedWorkflow({ variables: [ISSUE, BRANCH] });
  const proposed = await callTool(author.token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: "#12" },
  });
  assert.equal(proposed.isError, false, proposed.text);
  const { id: proposalId } = db()
    .prepare("SELECT id FROM chat_proposals WHERE chat_id = ?")
    .get(author.chatId) as { id: string };

  // The press an approval made, written as `startWorkflow` and
  // `markProposal` write it; nothing here needs its blocks.
  const instanceId = randomUUID();
  db()
    .prepare(
      "INSERT INTO workflow_instances (id, workflow_id, workflow_name, graph, created_at, status)" +
        " VALUES (?, ?, ?, '{\"nodes\":[],\"edges\":[]}', ?, 'failed')",
    )
    .run(instanceId, workflow.id, workflow.name, Date.now());
  db().prepare("UPDATE workflow_instances SET error = 'It could not be built.' WHERE id = ?").run(instanceId);
  chat.markProposal(proposalId, "approved", { workflowId: workflow.id, instanceId });

  const own = async () =>
    (JSON.parse((await callTool(author.token, "list_proposals", {})).text) as Array<Record<string, unknown>>)[0];
  const reader = proposingChat();
  const elsewhere = async () =>
    (
      JSON.parse((await callTool(reader.token, "list_past_proposals", { query: workflow.name })).text) as {
        proposals: Array<Record<string, unknown>>;
      }
    ).proposals[0];

  // A bare id beside "approved" says nothing about a press that failed.
  const outcome = { instanceId, status: "failed", liveRuns: 0, error: "It could not be built." };
  assert.deepEqual((await own()).instance, outcome);
  assert.deepEqual((await elsewhere()).instance, outcome);

  // Deleting the workflow takes its instances with it, and the id on the row
  // then names nothing.
  const { deleteWorkflow } = await import("../../../lib/workflows");
  deleteWorkflow(workflow.id);
  assert.deepEqual((await own()).instance, { instanceId, gone: true });
  assert.deepEqual((await elsewhere()).instance, { instanceId, gone: true });
});

test("a card that starts a saved workflow is nothing a run can start after, at the door and in the reply", async () => {
  const { token, proposals } = proposingChat();
  const workflow = await savedWorkflow({ variables: [ISSUE, BRANCH] });
  const base = { mountId: MOUNT, folder: "RepoOne" };
  const first = await callTool(token, "propose_run", { ...base, id: "a", title: "First", task: "Do a." });
  assert.equal(first.isError, false, first.text);
  const second = await callTool(token, "propose_run", {
    ...base,
    id: "b",
    title: "Second",
    task: "Do b after a.",
    dependsOn: [{ id: "a", edge: "on-success" }],
  });
  assert.equal(second.isError, false, second.text);

  // Replacing "a" hands its label to a card that presses Run on a workflow.
  const start = await callTool(token, "propose_workflow_run", {
    workflowId: workflow.id,
    values: { issue: "#12" },
    supersedes: "a",
  });
  assert.equal(start.isError, false, start.text);
  assert.match(start.text, /“Second” \(id [0-9a-f-]{36}\) is set to start after "a", which this replaces/);
  // It starts agents, so the other two kinds' "saves … rather than starting" would be false.
  assert.match(start.text, /approving this presses Run on a saved workflow rather than starting one run/);
  assert.doesNotMatch(start.text, /saves/);

  const before = proposals();
  const third = await callTool(token, "propose_run", {
    ...base,
    title: "Third",
    task: "Do c after a.",
    dependsOn: [{ id: "a", edge: "on-success" }],
  });
  assert.equal(third.isError, true, `propose_run took an edge onto a workflow-run card: ${third.text}`);
  assert.match(third.text, /"a" is a proposal to start a saved workflow: approving it presses Run/);
  assert.equal(proposals(), before, "no card was written");
});

test("propose_run refuses a mount with no folder, and a folder with no mount", async () => {
  const { token, proposals } = proposingChat();

  // An omitted folder is not `""`, and read as one it proposed the whole
  // mount — the folder claim that blocks every other run under it.
  const noFolder = await callTool(token, "propose_run", {
    mountId: MOUNT,
    title: "Somewhere",
    task: "Do a thing somewhere.",
  });
  assert.equal(noFolder.isError, true);
  assert.match(noFolder.text, /names a mount and no folder/);
  assert.match(noFolder.text, /list_folders/);

  // With a template naming its own folder, a folder sent without its mount was
  // dropped and the run proposed in the template's folder instead, under a
  // reply that never said so.
  const templateId = randomUUID();
  db()
    .prepare(
      `INSERT INTO run_templates (id, name, prompt, mount_id, folder, permission_mode,
         isolate, budget, created_at, updated_at)
       VALUES (?, ?, 'p', ?, 'RepoOne', 'plan', 0, '{}', 0, 0)`,
    )
    .run(templateId, `Template ${templateId}`, MOUNT);
  const noMount = await callTool(token, "propose_run", {
    templateId,
    folder: "RepoTwo",
    title: "Elsewhere",
    task: "Do a thing in the other repository.",
  });
  assert.equal(noMount.isError, true);
  assert.match(noMount.text, /needs mountId beside it/);
  assert.match(noMount.text, /list_folders/);

  assert.equal(proposals(), 0, "neither wrote a card");

  // The mount root is still a real answer, and the template's folder is still
  // what a proposal naming neither gets.
  for (const args of [
    { mountId: MOUNT, folder: "" },
    { templateId },
  ]) {
    const ok = await callTool(token, "propose_run", {
      ...args,
      title: `Fine ${randomUUID()}`,
      task: "Do a thing.",
    });
    assert.equal(ok.isError, false, ok.text);
  }
  assert.equal(proposals(), 2);
});

/**
 * A template whose runs work in a checkout of their own, because carrying a
 * branch on is refused outright when either end works in the folder.
 */
function isolatingTemplate(): string {
  const templateId = randomUUID();
  db()
    .prepare(
      `INSERT INTO run_templates (id, name, prompt, mount_id, folder, permission_mode,
         isolate, budget, created_at, updated_at)
       VALUES (?, ?, 'p', ?, 'RepoOne', 'plan', 1, '{}', 0, 0)`,
    )
    .run(templateId, `Isolating ${templateId}`, MOUNT);
  return templateId;
}

test("propose_run corrects a pending card that carries a branch on, in one call", async () => {
  const { token } = proposingChat();
  const templateId = isolatingTemplate();
  const continuesA = [{ id: "a", edge: "on-success", continueBranch: true }];
  for (const [id, dependsOn] of [["a", undefined], ["b", continuesA]] as const) {
    const proposed = await callTool(token, "propose_run", {
      templateId,
      id,
      title: id.toUpperCase(),
      task: `Do ${id}.`,
      dependsOn,
    });
    assert.equal(proposed.isError, false, proposed.text);
  }

  // The card being replaced still reads as pending until the replacement is
  // written, and it was counted as its own rival for a's branch.
  const corrected = await callTool(token, "propose_run", {
    templateId,
    supersedes: "b",
    title: "B, corrected",
    task: "Do b properly.",
    dependsOn: continuesA,
  });
  assert.equal(corrected.isError, false, corrected.text);
});

test("propose_run still refuses a replacement for a branch another pending card carries on", async () => {
  const { chatId, token } = proposingChat();
  const templateId = isolatingTemplate();
  const continuesA = [{ id: "a", edge: "on-success", continueBranch: true }];
  for (const [id, dependsOn] of [["a", undefined], ["b", continuesA], ["c", undefined]] as const) {
    const proposed = await callTool(token, "propose_run", {
      templateId,
      id,
      title: id.toUpperCase(),
      task: `Do ${id}.`,
      dependsOn,
    });
    assert.equal(proposed.isError, false, proposed.text);
  }

  const replacing = await callTool(token, "propose_run", {
    templateId,
    supersedes: "c",
    title: "C, on a's branch",
    task: "Do c on a's branch.",
    dependsOn: continuesA,
  });
  assert.equal(replacing.isError, true, replacing.text);
  assert.match(replacing.text, /"b" is already waiting to carry on "a"'s branch/);
  assert.equal(
    chat.listProposals(chatId).find((p) => p.spec_id === "c")?.status,
    "pending",
    "the refused replacement decided nothing",
  );
});

// An untemplated card's guards are frozen when it is written and the click
// reads that set, so whether its branch can be carried on is a fact about the
// card rather than about Settings now. Read live, a default switched between
// two proposals refused a chain the click would start, and let through one the
// click fails for good.
test("carrying an untemplated card's branch on reads the guards that card froze, not today's default", async () => {
  const { token } = proposingChat();
  const templateId = isolatingTemplate();
  const isolateByDefault = (isolate: boolean) =>
    saveSettings({ chatDefaultGuards: { ...settings.DEFAULT_CHAT_GUARDS, isolate } });
  const propose = (id: string, carriesOn?: string) =>
    callTool(token, "propose_run", {
      mountId: MOUNT,
      folder: "RepoOne",
      id,
      title: id,
      task: `Do ${id}.`,
      ...(carriesOn
        ? { templateId, dependsOn: [{ id: carriesOn, edge: "on-success", continueBranch: true }] }
        : {}),
    });
  try {
    isolateByDefault(true);
    const a = await propose("pa");
    assert.equal(a.isError, false, a.text);
    isolateByDefault(false);
    const b = await propose("pb", "pa");
    assert.equal(b.isError, false, `"pa" froze a set that isolates: ${b.text}`);

    const c = await propose("pc");
    assert.equal(c.isError, false, c.text);
    isolateByDefault(true);
    const d = await propose("pd", "pc");
    assert.equal(d.isError, true, `"pc" froze a set that works in the folder: ${d.text}`);
    assert.match(d.text, /^"pc" works directly in the folder/);
  } finally {
    saveSettings({ chatDefaultGuards: settings.DEFAULT_CHAT_GUARDS });
  }
});

test("propose_workflow refuses a block whose folder is null, and takes \"\" as the mount root", async () => {
  const { token, proposals } = proposingChat();
  const propose = (folder: unknown) =>
    callTool(token, "propose_workflow", {
      name: `One step ${randomUUID()}`,
      blocks: [{ id: "a", name: "Somewhere", mountId: MOUNT, folder, task: "Do a thing." }],
    });

  // `null` is what a model sends for a field it has no value for, and
  // `normalizeWorkflowInput` reads it through `?? ""` as the mount root — the
  // folder claim that blocks every other run under it, on a card that looks
  // like any other.
  const nullFolder = await propose(null);
  assert.equal(nullFolder.isError, true, "propose_workflow refuses it");
  assert.match(nullFolder.text, /“Somewhere” names no folder/);
  assert.match(nullFolder.text, /list_folders/);
  assert.equal(proposals(), 0, "and wrote no card");

  const mountRoot = await propose("");
  assert.equal(mountRoot.isError, false, mountRoot.text);
  assert.equal(proposals(), 1);
});

test("propose_workflow refuses a deliver block, which publishes, and writes no card", async () => {
  const { token, proposals } = proposingChat();

  // `normalizeWorkflowInput` accepts the kind from the editor, so the refusal is
  // the tool's own: a card for this block would read "no agent" beside blocks
  // that only write to disk, over a step that pushes branches and opens pull
  // requests with nothing asking first.
  const deliver = await callTool(token, "propose_workflow", {
    name: `Publishes ${randomUUID()}`,
    blocks: [
      { id: "a", name: "Build", mountId: MOUNT, folder: "", task: "Do a thing." },
      { id: "ship", name: "Open the PRs", kind: "deliver", dependsOn: [{ id: "a", edge: "on-success" }] },
    ],
  });
  assert.equal(deliver.isError, true);
  assert.match(deliver.text, /“Open the PRs” is a deliver block/);
  assert.match(deliver.text, /workflow editor/);
  assert.equal(proposals(), 0, "and wrote no card");
});

// The click saves through `idx_workflows_name`, and a card refused there is
// failed for good — so a revision proposed under the name of the workflow it
// revises cost the operator a dead card and a billed turn to get it back.
test("propose_workflow refuses a name a saved workflow or another waiting card holds, and writes no card", async () => {
  const { token, proposals } = proposingChat();
  const { createWorkflow } = await import("../../../lib/workflows");
  const step = { id: "a", name: "Step", mountId: MOUNT, folder: "RepoOne", task: "Do a thing." };
  const saved = createWorkflow({
    name: `Nightly ${randomUUID()}`,
    graph: {
      nodes: [
        {
          ...step,
          kind: "run",
          templateId: null,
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
        },
      ],
      edges: [],
    },
    instanceBudget: { maxInstanceCostUSD: null, maxSessionFraction: null, maxWeeklyFraction: null },
  });

  const taken = await callTool(token, "propose_workflow", { name: saved.name.toUpperCase(), blocks: [step] });
  assert.equal(taken.isError, true, `propose_workflow took a saved workflow's name: ${taken.text}`);
  assert.match(taken.text, new RegExp(`A workflow called “${saved.name}” is already saved \\(id ${saved.id}\\)`));
  assert.equal(proposals(), 0, "and wrote no card");

  const twin = `Twin ${randomUUID()}`;
  const first = await callTool(token, "propose_workflow", { name: twin, blocks: [step] });
  assert.equal(first.isError, false, first.text);
  const firstId = /\(id ([0-9a-f-]{36})\)/.exec(first.text)?.[1];
  assert.ok(firstId, first.text);
  const second = await callTool(token, "propose_workflow", { name: twin.toLowerCase(), blocks: [step] });
  assert.equal(second.isError, true, `propose_workflow took a waiting card's name: ${second.text}`);
  assert.match(second.text, new RegExp(`“${twin}” is already waiting \\(proposalId ${firstId}\\)`));
  assert.match(second.text, /supersedes/);
  assert.equal(proposals(), 1, "and wrote no second card");

  // The card being replaced is not a rival, so a correction keeps its name.
  const corrected = await callTool(token, "propose_workflow", { name: twin, supersedes: firstId, blocks: [step] });
  assert.equal(corrected.isError, false, corrected.text);

  // Compared as the index compares, which folds ASCII capitals and nothing
  // else: these two are saved side by side, so neither may refuse the other.
  const summer = `été ${randomUUID()}`;
  for (const name of [summer, summer.replaceAll("é", "É")]) {
    const proposed = await callTool(token, "propose_workflow", { name, blocks: [step] });
    assert.equal(proposed.isError, false, proposed.text);
  }
});

// `normalizeWorkflowInput` takes a loop from the editor, and the card has no
// loop case: it sums `fanOut`, so a 10-pass loop round a fan-out of 4 read "up
// to 4 runs" over a graph whose worst case is 50.
test("propose_workflow refuses a loop block, a repeats link and any kind it does not offer, and writes no card", async () => {
  const { token, proposals } = proposingChat();
  const decide = {
    id: "decide",
    name: "Decide",
    kind: "orchestrator",
    mountId: MOUNT,
    folder: "RepoOne",
    task: "Pick the next five things.",
    fanOut: 4,
  };
  const land = { id: "land", name: "Land", kind: "merge", mergeStrategy: "merge", dependsOn: [{ id: "decide", edge: "on-success" }] };

  const loop = await callTool(token, "propose_workflow", {
    name: `Ten rounds ${randomUUID()}`,
    blocks: [
      { id: "loop", name: "Keep going", kind: "loop", folder: "", maxPasses: 10 },
      { ...decide, dependsOn: [{ id: "loop", edge: "repeats" }] },
      land,
    ],
  });
  assert.equal(loop.isError, true, `propose_workflow took a loop: ${loop.text}`);
  assert.match(loop.text, /“Keep going” is a loop block/);
  assert.match(loop.text, /workflow editor/);

  // Refused by name on its own, rather than left to whatever the normalizer
  // says about a repeats link out of a block that is not a loop.
  const repeats = await callTool(token, "propose_workflow", {
    name: `Repeats ${randomUUID()}`,
    blocks: [
      { id: "first", name: "First", mountId: MOUNT, folder: "RepoOne", task: "Do a thing." },
      { ...decide, dependsOn: [{ id: "first", edge: "repeats" }] },
      land,
    ],
  });
  assert.equal(repeats.isError, true, `propose_workflow took a repeats link: ${repeats.text}`);
  assert.match(repeats.text, /“Decide” is linked to “first” by repeats/);

  const unknown = await callTool(token, "propose_workflow", {
    name: `Unknown ${randomUUID()}`,
    blocks: [{ ...decide, kind: "wait" }],
  });
  assert.equal(unknown.isError, true, unknown.text);
  assert.match(unknown.text, /“Decide” has kind "wait", which a chat cannot propose/);
  assert.equal(proposals(), 0, "and none of the three wrote a card");

  // The same graph without the loop is a card like any other.
  const once = await callTool(token, "propose_workflow", { name: `One round ${randomUUID()}`, blocks: [decide, land] });
  assert.equal(once.isError, false, once.text);
});

test("propose_workflow refuses a review block whose verdict is a verify command, and writes no card", async () => {
  // The command is a program this app spawns in every branch's checkout with
  // nobody looking, and the card shows a review block as "no agent", so the
  // person approving it would never read it. Only the workflow editor saves one.
  const { token, proposals } = proposingChat();
  const templateId = isolatingTemplate();
  const propose = (verdictSource: unknown) =>
    callTool(token, "propose_workflow", {
      name: `Checked ${randomUUID()}`,
      blocks: [
        { id: "a", name: "Build", templateId, mountId: MOUNT, folder: "RepoOne", task: "Do a thing." },
        {
          id: "check",
          name: "Run the tests",
          kind: "review",
          fixRounds: 0,
          verdictSource,
          dependsOn: [{ id: "a", edge: "on-finish" }],
        },
      ],
    });

  const command = await propose({ kind: "command", command: "npm test" });
  assert.equal(command.isError, true, "propose_workflow refuses it");
  assert.match(command.text, /“Run the tests” judges branches by a verify command, and only a person may save one/);
  assert.match(command.text, /workflow editor/);
  assert.equal(proposals(), 0, "and wrote no card");

  // Asked of the graph as normalized, so a spelling the normalizer reads as a
  // command is refused as one.
  const spaced = await propose({ kind: " command ", command: "npm test" });
  assert.equal(spaced.isError, true, spaced.text);
  assert.match(spaced.text, /only a person may save one/);
  assert.equal(proposals(), 0);

  // The same block judging by run status is a card like any other.
  const status = await propose({ kind: "status" });
  assert.equal(status.isError, false, status.text);
  assert.equal(proposals(), 1);
});

test("ask_operator refuses a question too long to be answered, and asks nothing", async () => {
  const chatId = chat.createChat().id;
  const token = chat.mintCapability({ kind: "chat", chatId });
  const asked = () => chat.listQuestions(chatId).length;
  const cap = `${chat.MAX_QUESTION_CHARS.toLocaleString("en-US")} characters`;

  const listed = (await rpc(token, "tools/list")) as {
    tools: {
      name: string;
      inputSchema: { properties: { questions: { items: { properties: { question: { description: string } } } } } };
    }[];
  };
  const description =
    listed.tools.find((t) => t.name === "ask_operator")?.inputSchema.properties.questions.items
      .properties.question.description ?? "";
  assert.ok(description.includes(cap), `the question description says ${cap}: ${description}`);

  // Every open question is quoted in full in the message that answers them, so
  // one pasted log took that message past `MAX_CHAT_MESSAGE_BYTES`: Answer was
  // refused on every question in the thread, the short one beside it included,
  // with a sentence telling the operator to shorten text they did not write.
  const pasted = await callTool(token, "ask_operator", {
    questions: [
      { question: "Which of these should I look at first?", choices: ["the build", "the tests"] },
      { question: "x".repeat(80_000) },
    ],
  });
  assert.equal(pasted.isError, true, "the call is refused");
  assert.ok(pasted.text.includes(cap), pasted.text.slice(0, 500));
  assert.ok(pasted.text.length < 1_000, "and the refusal does not quote it back");
  assert.equal(asked(), 0, "nor is the short question beside it recorded");

  const atCap = await callTool(token, "ask_operator", {
    questions: [{ question: "x".repeat(chat.MAX_QUESTION_CHARS) }],
  });
  assert.equal(atCap.isError, false, atCap.text);
  assert.equal(asked(), 1);
});

test("ask_operator refuses a choice too long to be answered with, and asks nothing", async () => {
  const chatId = chat.createChat().id;
  const token = chat.mintCapability({ kind: "chat", chatId });
  const asked = () => chat.listQuestions(chatId).length;
  const cap = `${chat.MAX_CHOICE_CHARS.toLocaleString("en-US")} characters`;

  const listed = (await rpc(token, "tools/list")) as {
    tools: {
      name: string;
      inputSchema: { properties: { questions: { items: { properties: { choices: { description: string } } } } } };
    }[];
  };
  const description =
    listed.tools.find((t) => t.name === "ask_operator")?.inputSchema.properties.questions.items
      .properties.choices.description ?? "";
  assert.ok(description.includes(cap), `the choices description says ${cap}: ${description}`);

  // A picked choice is the answer, and `answerMessage` quotes it in the message
  // `sendChatMessage` refuses past `MAX_CHAT_MESSAGE_BYTES` — so a pasted diff
  // offered as a choice got the operator told to shorten text they did not
  // write, for having pressed the button it was drawn on.
  const pasted = await callTool(token, "ask_operator", {
    questions: [
      { question: "Which of these should I look at first?", choices: ["the build", "the tests"] },
      { question: "Apply this patch?", choices: ["no", "y".repeat(80_000)] },
    ],
  });
  assert.equal(pasted.isError, true, "the call is refused");
  assert.ok(pasted.text.includes(cap), pasted.text.slice(0, 500));
  assert.ok(pasted.text.length < 1_000, "and the refusal does not quote it back");
  assert.equal(asked(), 0, "nor is the question beside it recorded");

  // Counted after `normalizeChoices` trims, which is the text a button shows.
  const atCap = await callTool(token, "ask_operator", {
    questions: [
      { question: "Apply this patch?", choices: ["no", `  ${"y".repeat(chat.MAX_CHOICE_CHARS)}  `] },
    ],
  });
  assert.equal(atCap.isError, false, atCap.text);
  assert.equal(asked(), 1);
});

/**
 * The card shows the first lines of a task and "Approve N" takes the rest on
 * trust, so a brief of any length was a place for text nobody read before it
 * became an agent's instructions — the place something injected into an issue
 * the chat read would ride. Refused at the door, where the model can act on the
 * sentence, and stated in the field's description for `ask_operator`'s reason:
 * a model that learns a limit by going over it has already written the text.
 */
test("propose_run and propose_workflow refuse card text too long to read before approving", async () => {
  const { token, proposals } = proposingChat();
  const cap = `${chat.MAX_PROPOSAL_TASK_CHARS.toLocaleString("en-US")} characters`;

  const listed = (await rpc(token, "tools/list")) as {
    tools: { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
  };
  const described = (tool: string, field: string) =>
    listed.tools.find((t) => t.name === tool)?.inputSchema.properties[field]?.description ?? "";
  for (const [tool, field] of [["propose_run", "task"], ["propose_workflow", "summary"]]) {
    assert.ok(
      described(tool, field).includes(cap),
      `${tool}'s ${field} description says ${cap}: ${described(tool, field)}`,
    );
  }

  // Three ordinary lines, then everything a three-line card never showed.
  const long = `Fix the flaky login test.\nIt fails one run in ten.\nSee the CI log.\n${"x".repeat(
    chat.MAX_PROPOSAL_TASK_CHARS,
  )}`;
  const base = { mountId: MOUNT, folder: "RepoOne", title: "Long brief" };
  const run = await callTool(token, "propose_run", { ...base, task: long });
  assert.equal(run.isError, true, "propose_run took a brief past the cap");
  assert.ok(run.text.includes(cap), run.text.slice(0, 500));
  assert.ok(run.text.length < 1_000, "and the refusal does not quote it back");

  const block = { id: "a", name: "Step", mountId: MOUNT, folder: "RepoOne", task: "Do a thing." };
  const workflow = await callTool(token, "propose_workflow", {
    name: "Long summary",
    summary: long,
    blocks: [block],
  });
  assert.equal(workflow.isError, true, "propose_workflow took a summary past the cap");
  assert.ok(workflow.text.includes(cap), workflow.text.slice(0, 500));
  assert.equal(proposals(), 0, "a refused call wrote a card");

  const atCap = await callTool(token, "propose_run", {
    ...base,
    task: "x".repeat(chat.MAX_PROPOSAL_TASK_CHARS),
  });
  assert.equal(atCap.isError, false, atCap.text);
  assert.equal(proposals(), 1);
});

/**
 * The chat can name the provider a proposed run is spawned as, which it could
 * not before: the tool had no field for it, so the orchestrator told the
 * operator it could not choose one. Pinned on what it must refuse, because each
 * refusal stands for a card that would otherwise say something false — a Codex
 * run nothing ends, a Codex card promising a Claude model, or one promising a
 * saved agent whose prompt never reaches it — and on the value reaching the row
 * the approval reads.
 */
test("propose_run carries a provider, and refuses a Codex card it could not honour", async () => {
  const { chatId, token, proposals } = proposingChat();
  const template = (budget: string) => {
    const id = randomUUID();
    db()
      .prepare(
        `INSERT INTO run_templates (id, name, prompt, mount_id, folder, permission_mode,
           isolate, budget, created_at, updated_at)
         VALUES (?, ?, 'p', ?, 'RepoOne', 'plan', 0, ?, 0, 0)`,
      )
      .run(id, `Template ${id}`, MOUNT, budget);
    return id;
  };
  const endless = template(JSON.stringify({ maxIterations: null }));
  const bounded = template(JSON.stringify({ maxIterations: 3 }));
  const propose = (over: Record<string, unknown>) =>
    callTool(token, "propose_run", {
      title: `Codex ${randomUUID()}`,
      task: "Do a thing.",
      ...over,
    });

  const unknown = await propose({ templateId: bounded, provider: "gemini" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Unknown provider "gemini"/);

  const noEnd = await propose({ templateId: endless, provider: "codex" });
  assert.equal(noEnd.isError, true);
  assert.match(noEnd.text, /needs a work-cycle limit or a time limit/);

  const agentId = randomUUID();
  db()
    .prepare(
      `INSERT INTO agents (id, name, description, prompt, created_at, updated_at)
       VALUES (?, ?, 'Reviews things.', 'You review.', 0, 0)`,
    )
    .run(agentId, `Agent ${agentId.slice(0, 8)}`);
  const asAgent = await propose({ templateId: bounded, provider: "codex", agentId });
  assert.equal(asAgent.isError, true);
  assert.match(asAgent.text, /cannot be started as a saved agent/);

  assert.equal(proposals(), 0, "no refusal wrote a card");

  // A Codex card's model is held to the Codex list, and a Claude id is not on
  // it — the card would otherwise promise a model `codex exec -m` refuses.
  saveSettings({
    codexModelCatalogue: [{ id: "gpt-6-astra", label: "GPT-6-Astra", enabled: true }],
  });
  const claudeOnCodex = await propose({
    templateId: bounded,
    provider: "codex",
    model: "claude-sonnet-5",
  });
  assert.equal(claudeOnCodex.isError, true);
  assert.match(claudeOnCodex.text, /not on this install's Codex list/);

  assert.equal(proposals(), 0, "no refusal wrote a card");

  const ok = await propose({ templateId: bounded, provider: "codex", model: "gpt-6-astra" });
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /spawned as Codex/);
  saveSettings({ codexModelCatalogue: [] });
  const plain = await propose({ templateId: bounded });
  assert.equal(plain.isError, false, plain.text);

  const rows = db()
    .prepare("SELECT provider FROM chat_proposals WHERE chat_id = ? ORDER BY created_at")
    .all(chatId) as { provider: string | null }[];
  assert.deepEqual(
    rows.map((r) => r.provider),
    ["codex", null],
    "a named provider reaches the row, and an omitted one stays the ordinary run",
  );

  // The local provider: refused while nobody is signed in, and refused a model
  // off the list, which is Claude ids its server has never heard of.
  const signedOut = await propose({ templateId: bounded, provider: "local" });
  assert.equal(signedOut.isError, true);
  assert.match(signedOut.text, /local provider is signed out/);
  db()
    .prepare(
      `INSERT INTO local_provider (id, base_url, token, model, signed_in_at)
       VALUES (1, 'http://192.168.0.190:1234', NULL, 'qwen3', 0)`,
    )
    .run();
  const local = await propose({ templateId: bounded, provider: "local" });
  assert.equal(local.isError, false, local.text);
  assert.match(local.text, /spawned as Local model/);
  db().prepare("DELETE FROM local_provider").run();
});

/**
 * A body that is no JSON-RPC message at all. `null` used to throw on its first
 * property read, which was answered and audited as a 500 by the one door a
 * capability holder reaches; `5`, `"x"` and `[]` read as notifications and got
 * an empty 202, which tells the caller its request was accepted.
 */
type RpcError = { id: unknown; error: { code: number } };

async function postRaw(token: string, body: string): Promise<Response> {
  return route.POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    }),
  );
}

test("a body that is not a message is an Invalid Request, not a 500 or an empty 202", async () => {
  const { token } = seedRun(HERE);

  for (const body of ["null", "[null]", "5", '"x"', "[]"]) {
    const res = await postRaw(token, body);
    const reply = (await res.json()) as RpcError | RpcError[];
    const replies = Array.isArray(reply) ? reply : [reply];

    // A batch keeps its envelope; anything that is not one is refused whole.
    assert.equal(res.status, body === "[null]" ? 200 : 400, `status for ${body}`);
    assert.equal(replies.length, 1, `one reply for ${body}`);
    assert.equal(replies[0].error.code, -32600, `${body} is an Invalid Request`);
    assert.equal(replies[0].id, null, `the id of ${body} cannot be read`);
  }
});

test("a batch answers a member that is not an object in its slot and keeps the rest", async () => {
  const { token } = seedRun(HERE);

  const res = await postRaw(token, JSON.stringify([7, { jsonrpc: "2.0", id: 2, method: "ping" }]));
  assert.equal(res.status, 200);
  const replies = (await res.json()) as { id: unknown; result?: unknown; error?: { code: number } }[];

  assert.equal(replies.length, 2);
  assert.equal(replies[0].error?.code, -32600);
  assert.equal(replies[1].id, 2);
  assert.deepEqual(replies[1].result, {});
});

// `req.json()` buffered whatever a capability holder sent — a model running
// unattended — in the process that runs every agent. A ping padded past the
// cap is answered before it is read whole, where it used to be answered 200.
test("a message past the body cap is refused at the read, not parsed", async () => {
  const { token } = seedRun(HERE);
  const cap = 4 * 1024 * 1024;
  const encoder = new TextEncoder();
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const parts = [encoder.encode('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"')];
  for (let sent = 0; sent < 2 * cap; sent += chunk.byteLength) parts.push(chunk);
  parts.push(encoder.encode('"}}'));
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = parts[pulled++];
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });

  const res = await route.POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit),
  );
  assert.equal(res.status, 413);
  const reply = (await res.json()) as RpcError;
  assert.equal(reply.error.code, -32600);
  assert.equal(reply.id, null);
  assert.ok(
    pulled <= cap / chunk.byteLength + 3,
    `read ${pulled} of ${parts.length} chunks of a body it had already refused`,
  );
});

/**
 * The `initialize` handshake, against the lifecycle rule it must keep: a
 * client ends the connection over a version it does not support, so the
 * server answers with the client's version only when it implements one, and
 * with the newest it does otherwise. The shape test this replaced echoed any
 * date-shaped version, claiming support for revisions this file never read.
 */
test("initialize echoes a version it implements and answers any other with its own", async () => {
  const { token } = seedRun(HERE);

  const version = async (asked: unknown): Promise<string> => {
    const result = (await rpc(token, "initialize", {
      protocolVersion: asked,
      clientInfo: { name: "test", version: "0.0.0" },
    })) as { protocolVersion: string };
    return result.protocolVersion;
  };

  for (const implemented of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
    assert.equal(await version(implemented), implemented, `${implemented} is not echoed`);
  }
  assert.equal(await version("2099-01-01"), "2025-06-18", "a version the route does not implement was echoed");
  assert.equal(await version("not-a-version"), "2025-06-18", "a version of no recognised shape was echoed");
  assert.equal(await version(null), "2025-06-18", "a missing version was not answered with one");
});

/**
 * The Streamable HTTP transport's Origin rule: a page on another site that
 * names this endpoint is refused with a 403 before any capability is read, a
 * page on this app's own origin passes, and a client that names no origin at
 * all — the app's own CLI children, a curl — is not a page in a browser and
 * passes as before.
 */
test("a request from another origin is refused before any capability is read", async () => {
  const { token } = seedRun(HERE);

  const before = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;

  const origins: Array<Record<string, string>> = [
    { origin: "https://evil.example" },
    // The header every browser sends with one; the rule reads it first.
    { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    // An opaque origin — a file-loaded page — names no host at all.
    { origin: "null" },
  ];
  for (const headers of origins) {
    const res = await route.POST(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    assert.equal(res.status, 403, `a request with ${JSON.stringify(headers)} was not refused`);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Cross-origin request refused/, body.error);
  }

  // "Touches nothing": the refusal answered before the capability was read, so
  // neither the lookup nor the audit wrapper ran — no row for the path.
  const after = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;
  assert.equal(after, before, "the refusal wrote a request_log row");
});

/**
 * The DNS-rebinding shape the Origin rule must close, and the one a `Host`
 * comparison gets wrong: the attacker's page sits at the name it rebound onto
 * this machine, so the request's `Origin` and its `Host` are the *same* foreign
 * name. A rule that asks "does the origin match the host I was addressed on?"
 * reads the two as agreeing and lets it through — the gate's rule, which is
 * right for a cookie. This request's hostname is not one the app serves itself,
 * so it must still be refused. Checked failing against the `Host` comparison it
 * replaces, where the matched pair answered with the tool list.
 */
test("a request whose origin and host are one foreign name is refused", async () => {
  const { token } = seedRun(HERE);

  const before = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;

  const res = await route.POST(
    new Request("http://evil.example:3000/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        // The URL addresses the attacker's rebound name, so `Host` is it; the
        // Origin names it too. They agree — which is exactly what a Host
        // comparison would be fooled by.
        origin: "http://evil.example:3000",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  assert.equal(res.status, 403, "a rebound origin matching the host was not refused");
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /Cross-origin request refused/, body.error);

  const after = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;
  assert.equal(after, before, "the refusal wrote a request_log row");
});

test("a request from the app's own origin passes, and one that names none does too", async () => {
  const { token } = seedRun(HERE);

  // Each of the install's own origins, as a page served by the app would name
  // it: the self address its children dial, the loopback names on the same
  // port — including the bracketed IPv6 one, which `URL` keeps bracketed on
  // both sides of the comparison — and the configured public URL.
  const ownOrigins = [
    "http://127.0.0.1:3000",
    "http://localhost:3000",
    "http://[::1]:3000",
    "https://foundry.example",
  ];
  for (const origin of ownOrigins) {
    const own = await route.POST(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    assert.equal(own.status, 200, `a request from the app's own origin ${origin} was refused`);
    assert.deepEqual((await own.json()) as { result: unknown }, { jsonrpc: "2.0", id: 1, result: {} });
  }

  // No origin and no Sec-Fetch-Site at all: not a page in a browser.
  const unstated = await postRaw(token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
  assert.equal(unstated.status, 200, "a header-less request was refused for naming no origin");
  assert.deepEqual((await unstated.json()) as { result: unknown }, { jsonrpc: "2.0", id: 1, result: {} });
});

/**
 * The port half of the rule: a loopback *hostname* on a port the app does not
 * serve. A page on `localhost:5173` — an agent's dev server the operator
 * opened, the attacker the gate's own rule names — sends a loopback origin
 * with a foreign port, and a rule that compares the hostname alone lets it
 * through with its no-preflight POST. The origin must match on the port as
 * well, so the page is refused like any other foreign one.
 */
test("a loopback page on a port the app does not serve is refused", async () => {
  const { token } = seedRun(HERE);

  const before = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;

  for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]) {
    const res = await route.POST(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    assert.equal(res.status, 403, `a page on ${origin} was not refused`);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Cross-origin request refused/, body.error);
  }

  const after = (
    db().prepare("SELECT count(*) AS n FROM request_log WHERE path = '/api/mcp'").get() as { n: number }
  ).n;
  assert.equal(after, before, "the refusal wrote a request_log row");
});


/**
 * A started instance with one orchestrator block that is mid-turn, and the
 * capability token that turn would carry. Inserted rather than started: what
 * is under test is what `emit_runs` says and writes, not a child process.
 */
function thinkingBlock(provider: string | null): { instanceId: string; token: string } {
  const instanceId = randomUUID();
  const now = Date.now();
  const graph = JSON.stringify({
    nodes: [
      {
        id: "decide",
        name: "Decide",
        kind: "orchestrator",
        templateId: null,
        mountId: MOUNT,
        folder: "RepoOne",
        task: "decide",
        promptOverride: null,
        agentId: null,
        fanOut: 2,
        provider,
      },
    ],
    edges: [],
  });
  db()
    .prepare("INSERT INTO workflows (id, name, graph, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(`wf-${instanceId}`, `Decide ${instanceId}`, graph, now, now);
  db()
    .prepare(
      "INSERT INTO workflow_instances (id, workflow_id, workflow_name, graph, created_at, status) VALUES (?, ?, ?, ?, ?, 'started')",
    )
    .run(instanceId, `wf-${instanceId}`, "Decide", graph, now);
  db()
    .prepare(
      "INSERT INTO workflow_instance_blocks (instance_id, node_id, node_name, position, kind, status, started_at) VALUES (?, 'decide', 'Decide', 0, 'orchestrator', 'thinking', ?)",
    )
    .run(instanceId, now);
  return { instanceId, token: chat.mintCapability({ kind: "block", instanceId, nodeId: "decide" }) };
}

test("emit_runs offers files, done, setAside and workComplete, and neither attempts nor checks", async () => {
  const { token } = thinkingBlock(null);
  const listed = (await rpc(token, "tools/list")) as {
    tools: {
      name: string;
      description: string;
      inputSchema: {
        additionalProperties: boolean;
        properties: {
          runs: { items: { additionalProperties: boolean; properties: Record<string, unknown> } };
          setAside: { items: { additionalProperties: boolean; properties: Record<string, unknown> } };
        } & Record<string, unknown>;
      };
    }[];
  };
  const tool = listed.tools.find((t) => t.name === "emit_runs");
  assert.ok(tool, "a block is offered emit_runs");
  const { properties, additionalProperties } = tool.inputSchema;

  assert.deepEqual(Object.keys(properties).sort(), ["runs", "setAside", "workComplete"]);
  assert.equal(additionalProperties, false);
  assert.equal(properties.runs.items.additionalProperties, false);
  const fields = Object.keys(properties.runs.items.properties);
  assert.ok(fields.includes("files") && fields.includes("done"), `run fields ${fields.join(", ")}`);
  assert.ok(!fields.includes("attempts") && !fields.includes("checks"), `run fields ${fields.join(", ")}`);
  assert.deepEqual(Object.keys(properties.setAside.items.properties).sort(), ["decision", "reason", "taskId"]);
  assert.match(tool.description, /A run is a slice: independently landable, touching the files it names and no others\./);
  assert.match(
    tool.description,
    /setAside records tasks you decline to give to the local model; it starts nothing and writes nothing to the board\./,
  );
});

test("emit_runs refuses a local run that carries attempts, and records nothing", async () => {
  const { instanceId, token } = thinkingBlock("local");
  const refused = await callTool(token, "emit_runs", {
    // A valid slice, so the refusal can only be the one for `attempts`.
    runs: [{ id: "a", title: "A", task: "do a", folder: "RepoOne", files: ["a.ts"], done: "a.ts exists", attempts: 3 }],
  });
  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /"attempts"/);
  const row = db()
    .prepare("SELECT emitted_specs AS specs FROM workflow_instance_blocks WHERE instance_id = ?")
    .get(instanceId) as { specs: string | null };
  assert.equal(row.specs, null, "a refused emission stored something");
});

test("emit_runs accepts a Claude block's run that carries attempts, as before", async () => {
  const { token } = thinkingBlock(null);
  const accepted = await callTool(token, "emit_runs", {
    runs: [{ id: "a", title: "A", task: "do a", folder: "RepoOne", attempts: 3 }],
  });
  assert.equal(accepted.isError, false, accepted.text);
});

test("emit_runs refuses setAside and workComplete on a block that is not local, and records nothing", async () => {
  const task = file(HERE, { title: "Design work" });
  for (const provider of [null, "codex"] as const) {
    for (const extra of [
      { setAside: [{ taskId: task.id, decision: "needs-operator", reason: "Needs a login." }] },
      { workComplete: "Read every file." },
    ]) {
      const { instanceId, token } = thinkingBlock(provider);
      const refused = await callTool(token, "emit_runs", { runs: [], ...extra });
      assert.equal(refused.isError, true, refused.text);
      assert.match(refused.text, /only available to a block that uses the local model/);
      const row = db()
        .prepare("SELECT emitted_specs AS specs, plan_notes AS notes FROM workflow_instance_blocks WHERE instance_id = ?")
        .get(instanceId) as { specs: string | null; notes: string | null };
      assert.deepEqual(row, { specs: null, notes: null }, "a refused emission stored something");
    }
  }
  // An empty list says nothing and is no reason to refuse a Claude block.
  const { token } = thinkingBlock(null);
  const plain = await callTool(token, "emit_runs", { runs: [], setAside: [] });
  assert.equal(plain.isError, false, plain.text);
});

test("emit_runs says what it recorded, in three wordings and the old one", async () => {
  const task = file(HERE, { title: "Design work" });

  const withRuns = thinkingBlock("local");
  const accepted = await callTool(withRuns.token, "emit_runs", {
    runs: [{ id: "a", title: "A", task: "do a", folder: "RepoOne", files: ["a.ts"], done: "a.ts exists" }],
    setAside: [{ taskId: task.id, decision: "needs-frontier", reason: "Design work." }],
  });
  assert.equal(accepted.isError, false, accepted.text);
  assert.match(accepted.text, /^Accepted 1 run\(s\)\./);
  assert.match(accepted.text, /1 task\(s\) were set aside and recorded\./);
  assert.match(accepted.text, /You cannot emit again/);

  const onlyAside = thinkingBlock("local");
  const aside = await callTool(onlyAside.token, "emit_runs", {
    runs: [],
    setAside: [{ taskId: task.id, decision: "needs-operator", reason: "Needs a login." }],
  });
  assert.equal(aside.isError, false, aside.text);
  assert.equal(
    aside.text,
    "Recorded 1 task(s) set aside and nothing to start. The loop around this block will end as " +
      "finished, and blocks set to start after it will not run.",
  );

  const complete = thinkingBlock("local");
  const done = await callTool(complete.token, "emit_runs", { runs: [], workComplete: "Read every file." });
  assert.equal(done.isError, false, done.text);
  assert.equal(
    done.text,
    "Recorded that the work is complete. No runs will be created, and the loop around this block will end as finished.",
  );

  const empty = thinkingBlock(null);
  const nothing = await callTool(empty.token, "emit_runs", { runs: [] });
  assert.match(nothing.text, /^Recorded that there is nothing to start\./);
});
