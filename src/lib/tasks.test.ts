import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
// Type-only, so it is erased rather than hoisted above the environment setup
// below — `orchestrator.test.ts`'s reason, and the same reason the values come
// through `require`.
import type { Task, TaskActor, TaskFacts, TaskStatus } from "./tasks";

/**
 * The taskboard's authority model, its door, and the three writes no pure
 * function reaches.
 *
 * A wrong edge in `taskTransitionRefusal` does not throw, does not fail a
 * typecheck and leaves a board that looks exactly right — it just closes work
 * nobody did, or refuses a move the operator is entitled to make and leaves
 * them with no way to say the work is finished. The two directions are not
 * symmetrical and both are here: an edge admitted that should not be is a task
 * marked done by something that did not do it, and an edge refused that should
 * not be is a backlog nobody can clear.
 *
 * The matrix below is the whole rule rather than a sample of it, deliberately.
 * It is one function over four statuses and four actor kinds, so 64 assertions
 * is the entire behaviour, and an edit that *adds* an edge fails here rather
 * than shipping. The cases after it are the ones a matrix cannot state, because
 * they are about identity rather than about the pair.
 *
 * The last section reaches the database, on the grounds the parked sweeper's
 * own writes earned: the status *effects* are not in the pure function and no
 * pure function can reach them, and each is silent in the same way — an
 * operator's completion that recorded a run id would put one on work no run
 * did, and a re-open that left `completed_by_run_id` standing is a row
 * contradicting its own status on every surface that draws it.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-tasks-")));
const ws = path.join(tmp, "ws");
fs.mkdirSync(path.join(ws, "RepoOne", "sub"), { recursive: true });
fs.mkdirSync(path.join(tmp, "outside"), { recursive: true });

// A symlink inside the mount pointing out of it: the case the *second*
// containment check exists for, and the one a lexical check alone would admit.
fs.symlinkSync(path.join(tmp, "outside"), path.join(ws, "escape"));

process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// Pinned rather than left to fall back to CLAUDE_HOME, `orchestrator.test.ts`'
// reason: an ambient CLAUDE_CONFIG_DIR holding an OAuth token would make a unit
// test talk to Anthropic on the operator's own credential.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
// Nothing here spawns, and this is the second lock on that door: a regression
// that got as far as a spawn is a failed test rather than a billed one.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");
process.env.CODEX_BIN = path.join(tmp, "no-such-codex");
process.env.CODEX_HOME = path.join(tmp, "codex");

// `require`, not `import`: imports are hoisted above the environment setup
// above, and `orchestrator.ts` — which `tasks.ts` takes its folder resolution
// from — reads WORKSPACE_ROOTS once at load.
const {
  TASK_PRIORITIES,
  TASK_STATUSES,
  clampTaskOffset,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  normalizeTaskInput,
  normalizeTaskListQuery,
  normalizeTaskPatch,
  needsFrontierRefusal,
  operatorOnlyRefusal,
  rejectedWorkReopen,
  readTaskLinks,
  recordRunTasks,
  resolveTaskFolder,
  runLinksForTasks,
  taskDTO,
  taskIdShapeRefusal,
  taskRefusal,
  tasksLinkedToRun,
  tasksMentionedIn,
  taskDeletionRefusal,
  MAX_RUN_TASKS,
  taskListItemDTO,
  tasksForRun,
  taskTransitionRefusal,
  updateTask,
} = require("./tasks") as typeof import("./tasks");
const { MAX_TASK_RUN_LINKS } = require("./apiTypes") as typeof import("./apiTypes");
const { db } = require("./db") as typeof import("./db");
const { releaseTask, runGaveTasksBack, MAX_RELEASE_REASON } =
  require("./taskRelease") as typeof import("./taskRelease");
const { addTaskComment, listTaskComments } =
  require("./taskComments") as typeof import("./taskComments");
const { claimTasksForRun } = require("./orchestrator") as typeof import("./orchestrator");
const { MOUNT_ROOT_FOLDER, taskProjectDraft, taskProjectPayload } =
  require("./format") as typeof import("./format");

/**
 * A `runs` row with nothing on it but the columns the insert refuses to be
 * without.
 *
 * Written straight rather than through `createRun`, and that is the point being
 * kept rather than a shortcut: this file is about the board, and a board test
 * that reached the orchestrator would be claiming a folder, taking a
 * concurrency slot and spawning a child to answer a question about one column.
 * The link is a record — nothing on the run reads it — so a row is all it needs.
 */
function seedRun(id: string, createdAt = Date.now()): string {
  db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, created_at, budget)
       VALUES (?, ?, 'seeded', 'queued', ?, '{}')`,
    )
    .run(id, path.join(tmp, "repo"), createdAt);
  return id;
}

/** The id is `slug(label)` and never the label — `parseMounts` in `config.ts`. */
const MOUNT = "main";

/* ------------------------------------------------------------------ */
/* The rule                                                            */
/* ------------------------------------------------------------------ */

const HOLDER = "11111111-2222-3333-4444-555555555555";
const STRANGER = "99999999-8888-7777-6666-555555555555";

const ACTORS: Record<string, TaskActor> = {
  operator: { kind: "operator" },
  chat: { kind: "chat" },
  block: { kind: "block" },
  run: { kind: "run", runId: HOLDER },
};

/**
 * Which actor kinds may make each move, with the run acting as the holder.
 *
 * Every pair not named here is refused for every actor. `from === to` is not a
 * move and is allowed for all four, which is what lets an update restate a
 * status it is not changing.
 */
const ALLOWED: Record<string, readonly string[]> = {
  "open->claimed": ["operator", "chat", "block", "run"],
  "open->done": ["operator"],
  "open->dropped": ["operator"],
  "claimed->open": ["operator", "run"],
  "claimed->done": ["operator", "run"],
  "claimed->dropped": ["operator"],
  "done->open": ["operator"],
  "dropped->open": ["operator"],
};

test("the whole transition matrix: every edge, every actor kind", () => {
  for (const from of TASK_STATUSES) {
    for (const to of TASK_STATUSES) {
      for (const [name, actor] of Object.entries(ACTORS)) {
        const refusal = taskTransitionRefusal({
          from,
          to,
          actor,
          claimedByRunId: HOLDER,
          claimRunId: HOLDER,
        });

        const expected =
          from === to || (ALLOWED[`${from}->${to}`] ?? []).includes(name);
        const where = `${name}: ${from} -> ${to}`;

        if (expected) {
          assert.equal(refusal, null, `${where} should be allowed, got: ${refusal}`);
        } else {
          assert.notEqual(refusal, null, `${where} should be refused`);
          // A refusal nobody can act on is the same as no refusal at all, so
          // every one of them has to be a sentence rather than a code.
          assert.ok(
            typeof refusal === "string" && refusal.length > 20,
            `${where} refusal is not a sentence: ${refusal}`,
          );
        }
      }
    }
  }
});

test("a run completes only the task claimed in its own name", () => {
  // The case the whole rule exists for: a work cycle that read the board and
  // picked the wrong id out of the list. Nothing throws, and the board would
  // otherwise say work happened that nobody did.
  const refusal = taskTransitionRefusal({
    from: "claimed",
    to: "done",
    actor: { kind: "run", runId: STRANGER },
    claimedByRunId: HOLDER,
  });
  assert.ok(refusal, "a run must not complete another run's task");
  assert.match(refusal!, new RegExp(STRANGER.slice(0, 8)));
  assert.match(refusal!, new RegExp(HOLDER.slice(0, 8)));

  assert.equal(
    taskTransitionRefusal({
      from: "claimed",
      to: "done",
      actor: { kind: "run", runId: HOLDER },
      claimedByRunId: HOLDER,
    }),
    null,
  );
});

test("a claimed row holding no run id completes for nobody", () => {
  // Reachable from a row written before this column meant anything, and the
  // wrong answer is the expensive one: two nulls comparing equal would let any
  // run close any orphaned claim.
  assert.ok(
    taskTransitionRefusal({
      from: "claimed",
      to: "done",
      actor: { kind: "run", runId: HOLDER },
      claimedByRunId: null,
    }),
  );
});

test("a run must claim before it can complete", () => {
  const refusal = taskTransitionRefusal({
    from: "open",
    to: "done",
    actor: { kind: "run", runId: HOLDER },
    claimedByRunId: null,
  });
  assert.ok(refusal, "an open task has no holder, so no run may complete it");
  assert.match(refusal!, /[Cc]laim/);
});

test("a claim names its holder: a run, or the operator for themselves", () => {
  // A claim naming no run is the operator's own, and nobody else's: from any
  // other actor it would record a holder that does not exist.
  for (const claimRunId of [undefined, null, "", "   "]) {
    for (const [name, actor] of Object.entries(ACTORS)) {
      const refusal = taskTransitionRefusal({
        from: "open",
        to: "claimed",
        actor,
        claimedByRunId: null,
        claimRunId,
      });
      if (name === "operator") {
        assert.equal(refusal, null, `the operator claims for themselves with ${JSON.stringify(claimRunId)}`);
      } else {
        assert.match(refusal ?? "", /name the run/, `${name} claimed with ${JSON.stringify(claimRunId)}`);
      }
    }
  }

  // The operator and a chat turn may claim on a run's behalf — a proposal that
  // is about to start a run names the run it will start.
  assert.equal(
    taskTransitionRefusal({
      from: "open",
      to: "claimed",
      actor: { kind: "chat" },
      claimedByRunId: null,
      claimRunId: HOLDER,
    }),
    null,
  );

  // A run may not claim for somebody else.
  assert.ok(
    taskTransitionRefusal({
      from: "open",
      to: "claimed",
      actor: { kind: "run", runId: STRANGER },
      claimedByRunId: null,
      claimRunId: HOLDER,
    }),
  );
});

test("only the holder or the operator releases a claim", () => {
  assert.equal(
    taskTransitionRefusal({
      from: "claimed",
      to: "open",
      actor: { kind: "run", runId: HOLDER },
      claimedByRunId: HOLDER,
    }),
    null,
  );
  assert.ok(
    taskTransitionRefusal({
      from: "claimed",
      to: "open",
      actor: { kind: "run", runId: STRANGER },
      claimedByRunId: HOLDER,
    }),
  );
  for (const kind of ["chat", "block"] as const) {
    assert.ok(
      taskTransitionRefusal({
        from: "claimed",
        to: "open",
        actor: { kind },
        claimedByRunId: HOLDER,
      }),
      `${kind} must not release another run's claim`,
    );
  }
});

test("a model-driven actor never moves a task to done", () => {
  for (const kind of ["chat", "block"] as const) {
    for (const from of ["open", "claimed"] as const) {
      const refusal = taskTransitionRefusal({
        from,
        to: "done",
        actor: { kind },
        claimedByRunId: HOLDER,
      });
      assert.ok(refusal, `${kind} must not complete a ${from} task`);
      assert.match(refusal!, /[Cc]ompletion belongs to/);
    }
  }
});

test("a terminal task is re-opened before it is anything else", () => {
  const closed: TaskStatus[] = ["done", "dropped"];
  for (const from of closed) {
    for (const to of ["claimed", ...closed] as TaskStatus[]) {
      if (to === from) continue;
      assert.ok(
        taskTransitionRefusal({
          from,
          to,
          actor: { kind: "operator" },
          claimedByRunId: null,
          claimRunId: HOLDER,
        }),
        `${from} -> ${to} must go through open, even for the operator`,
      );
    }
  }
});

test("only the operator deletes", () => {
  assert.equal(taskDeletionRefusal({ kind: "operator" }), null);
  for (const actor of [
    { kind: "chat" } as const,
    { kind: "block" } as const,
    { kind: "run", runId: HOLDER } as const,
  ]) {
    const refusal = taskDeletionRefusal(actor);
    assert.ok(refusal, `${actor.kind} must not delete a task`);
    // A refusal has to point at what may be done instead, or the next attempt
    // is the same one.
    assert.match(refusal!, /drop/);
  }
});

/* ------------------------------------------------------------------ */
/* The door                                                            */
/* ------------------------------------------------------------------ */

const CREATION = { origin: "operator", createdByRunId: null } as const;

test("a task needs a title and a brief", () => {
  for (const body of [
    {},
    { title: "   ", body: "b" },
    { title: "t" },
    { title: "t", body: " " },
  ]) {
    const parsed = normalizeTaskInput(body, CREATION);
    assert.equal(parsed.ok, false, `${JSON.stringify(body)} should be refused`);
  }

  const ok = normalizeTaskInput({ title: " Ship it ", body: " the brief " }, CREATION);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.value.title, "Ship it");
  assert.equal(ok.ok && ok.value.body, "the brief");
  // Absent is `normal`: a missing priority must not become a ranking this app
  // invented on the operator's behalf.
  assert.equal(ok.ok && ok.value.priority, "normal");
  assert.equal(ok.ok && ok.value.origin, "operator");
});

// `POST /api/tasks` hands its body to this function and answers its refusal as
// a 400, so this is that door's case as well as both `create_task`s'.
test("a title, body or parent that is not a string is refused by name, never coerced", () => {
  for (const [field, value] of [
    ["title", {}],
    ["title", ["Fix", "it"]],
    ["title", 42],
    ["body", { why: 1 }],
    ["body", true],
    ["parentTaskId", [randomUUID()]],
  ] as const) {
    const parsed = normalizeTaskInput({ title: "t", body: "b", [field]: value }, CREATION);
    assert.equal(parsed.ok, false, `${field}: ${JSON.stringify(value)} was read as text`);
    const error = !parsed.ok ? parsed.error : "";
    assert.match(error, new RegExp(`"${field}" has to be a string when it is given`));
    assert.doesNotMatch(error, /\[object Object\]/);
  }
});

// The pair `normalizeTaskPatch` already refused at an edit, refused at a create
// too: `String()` filed `["RepoOne"]` against the folder inside it, and `{…}`
// was resolved as a folder named "[object Object]".
test("a mount or folder that is not a string is refused by name at a create, never coerced", () => {
  for (const [field, value] of [
    ["mountId", [MOUNT]],
    ["mountId", { id: MOUNT }],
    ["folder", ["RepoOne"]],
    ["folder", { path: "RepoOne" }],
  ] as const) {
    const parsed = normalizeTaskInput(
      { title: "t", body: "b", mountId: MOUNT, folder: "RepoOne", [field]: value },
      CREATION,
    );
    assert.equal(parsed.ok, false, `${field}: ${JSON.stringify(value)} was read as text`);
    const error = !parsed.ok ? parsed.error : "";
    assert.match(error, new RegExp(`"${field}" has to be a string when it is given`));
    assert.doesNotMatch(error, /\[object Object\]/);
  }
});

test("origin, createdByRunId and status are refused by name at a create", () => {
  // Silently dropping any of these leaves the caller believing it took effect —
  // and an origin off the wire is a chat turn filing work as the operator.
  for (const [field, value] of [
    ["origin", "operator"],
    ["createdByRunId", HOLDER],
    ["status", "done"],
  ] as const) {
    const parsed = normalizeTaskInput({ title: "t", body: "b", [field]: value }, CREATION);
    assert.equal(parsed.ok, false, `${field} should be refused`);
    assert.match(
      !parsed.ok ? parsed.error : "",
      new RegExp(field === "status" ? "open" : field),
    );
  }
});

test("an unknown priority says what was expected and what was seen", () => {
  const parsed = normalizeTaskInput({ title: "t", body: "b", priority: "P1" }, CREATION);
  assert.equal(parsed.ok, false);
  assert.match(!parsed.ok ? parsed.error : "", /P1/);
  for (const priority of TASK_PRIORITIES) {
    assert.match(!parsed.ok ? parsed.error : "", new RegExp(priority));
  }
});

/* ------------------------------------------------------------------ */
/* Folder validation — both containment checks, through the real one   */
/* ------------------------------------------------------------------ */

test("a mount and a folder arrive together or not at all", () => {
  // Half a pair is a folder this app cannot say which root proved it, or a
  // project claim with nothing under it. Both would store and neither would
  // answer the query the pair exists for.
  const noFolder = normalizeTaskInput({ title: "t", body: "b", mountId: MOUNT }, CREATION);
  assert.equal(noFolder.ok, false);
  assert.match(!noFolder.ok ? noFolder.error : "", new RegExp(MOUNT));

  const noMount = normalizeTaskInput({ title: "t", body: "b", folder: "RepoOne" }, CREATION);
  assert.equal(noMount.ok, false);
  assert.match(!noMount.ok ? noMount.error : "", /RepoOne/);

  const neither = normalizeTaskInput({ title: "t", body: "b" }, CREATION);
  assert.equal(neither.ok, true);
  assert.equal(neither.ok && neither.value.mountId, null);
  assert.equal(neither.ok && neither.value.folder, null);

  // Explicit nulls are the same "neither", and this is the shape a caller that
  // *computes* the pair sends: `create_task` on a work cycle fills it from the
  // run's own row and drops both when the run's folder is under no mount the
  // app currently has. If an explicit null read as a claim, that run would have
  // every task it filed refused for half a pair it never named — over a field
  // its schema does not have, so with nothing it could do about it.
  const nulls = normalizeTaskInput(
    { title: "t", body: "b", mountId: null, folder: null },
    CREATION,
  );
  assert.equal(nulls.ok, true);
  assert.equal(nulls.ok && nulls.value.mountId, null);
  assert.equal(nulls.ok && nulls.value.folder, null);
});

test("a folder inside the mount is stored as the canonical absolute path", () => {
  // The same shape `runs.folder` holds, which is what makes "tasks for the
  // folder I am working in" an equality between two paths proved the same way.
  const parsed = normalizeTaskInput(
    { title: "t", body: "b", mountId: MOUNT, folder: path.join(ws, "RepoOne", "sub") },
    CREATION,
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.value.folder, path.join(ws, "RepoOne", "sub"));
  assert.equal(parsed.ok && parsed.value.mountId, MOUNT);
});

test("a folder outside its mount is refused, by both containment checks", () => {
  const cases: Array<[string, string, RegExp]> = [
    // Lexical, before any syscall: the refusal says "outside the mount" rather
    // than whatever ENOENT the bogus path happens to produce.
    [MOUNT, path.join(tmp, "outside"), /outside/i],
    [MOUNT, "../outside", /outside/i],
    // After realpath: a symlink *inside* the mount pointing out of it, which
    // the lexical check alone admits.
    [MOUNT, path.join(ws, "escape"), /outside/i],
    // No such folder at all.
    [MOUNT, "NoSuchRepo", /No such folder/i],
    // A mount id nothing is configured under.
    ["not-a-mount", path.join(ws, "RepoOne"), /No such workspace mount/i],
  ];

  for (const [mountId, folder, expected] of cases) {
    const parsed = normalizeTaskInput({ title: "t", body: "b", mountId, folder }, CREATION);
    assert.equal(parsed.ok, false, `${mountId}:${folder} should be refused`);
    // What was expected and what was seen: the refusal names the path or the
    // mount the caller asked for, or it is not one they can act on.
    assert.match(!parsed.ok ? parsed.error : "", expected);
  }
});

test("a patch narrows its closed sets and leaves absent keys alone", () => {
  const empty = normalizeTaskPatch({});
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.ok && empty.value, {});

  // An unknown status is refused rather than dropped: dropping it answers
  // "mark this done" with a 200 and a board that did not move.
  const bad = normalizeTaskPatch({ status: "finished" });
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.error : "", /finished/);

  const good = normalizeTaskPatch({ status: "done", priority: "urgent", parentTaskId: null });
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.value.status, "done");
  assert.equal(good.ok && good.value.priority, "urgent");
  // `null` is a real value here — unlinking a parent — and must survive as one.
  assert.equal(good.ok && good.value.parentTaskId, null);
  assert.equal(good.ok && "title" in good.value, false);

  assert.equal(normalizeTaskPatch({ origin: "chat" }).ok, false);
});

// `PATCH /api/tasks/[id]` answers this refusal as a 400. Coerced, `{ "title": {} }`
// retitled the task "[object Object]" and `{ "parentTaskId": ["<id>"] }` filed
// it under the id inside the array, each with a 200.
test("a patch refuses a text field that is not a string by name, and a null stays a value", () => {
  for (const [field, value] of [
    ["title", {}],
    ["title", ["Fix", "it"]],
    ["body", { why: 1 }],
    ["body", 42],
    ["parentTaskId", [randomUUID()]],
    ["mountId", { id: "work" }],
    ["folder", ["RepoOne"]],
    ["claimRunId", { id: HOLDER }],
    ["claimRunId", false],
  ] as const) {
    const parsed = normalizeTaskPatch({ status: "claimed", [field]: value });
    assert.equal(parsed.ok, false, `${field}: ${JSON.stringify(value)} was read as text`);
    const error = !parsed.ok ? parsed.error : "";
    assert.match(error, new RegExp(`"${field}" has to be a string when it is given`));
    assert.doesNotMatch(error, /\[object Object\]/);
  }

  const unlinked = normalizeTaskPatch({ parentTaskId: null, mountId: null, folder: null, claimRunId: null });
  assert.equal(unlinked.ok, true);
  assert.deepEqual(unlinked.ok && unlinked.value, {
    parentTaskId: null,
    mountId: null,
    folder: null,
    claimRunId: null,
  });
  const texts = normalizeTaskPatch({ title: "New title", body: "New brief", parentTaskId: "x" });
  assert.deepEqual(texts.ok && texts.value, { title: "New title", body: "New brief", parentTaskId: "x" });
});

/* ------------------------------------------------------------------ */
/* The board's own query                                               */
/* ------------------------------------------------------------------ */

test("a board request read off a query string", () => {
  // Every value arrives as a string that may be blank, a word or negative, and
  // each wrong answer is a board that looks like an answer. A one-row page is
  // a far worse reply to a typo'd limit than the ordinary page.
  for (const limit of [undefined, 0, -5, Number.NaN, "abc" as unknown as number]) {
    assert.equal(normalizeTaskListQuery({ limit }).limit, 100, `limit ${limit}`);
  }
  assert.equal(normalizeTaskListQuery({ limit: 5000 }).limit, 300);
  assert.equal(normalizeTaskListQuery({ limit: 25 }).limit, 25);

  assert.equal(normalizeTaskListQuery({ offset: -3 }).offset, 0);
  assert.equal(normalizeTaskListQuery({ offset: 12 }).offset, 12);

  // A blank parameter is no filter, not a filter for the empty string — which
  // would answer every board request with nothing.
  const blank = normalizeTaskListQuery({ mountId: "  ", folder: "" });
  assert.equal(blank.mountId, null);
  assert.equal(blank.folder, null);
  assert.equal(blank.status, null);
  assert.equal(blank.origin, null);
  assert.equal(blank.priority, null);

  // Narrowed at the route, as `status` and `origin` are: an unknown word is a
  // 400 there rather than a filter dropped here, because a parameter deciding
  // which rows exist must not widen in silence.
  assert.equal(normalizeTaskListQuery({ priority: "urgent" }).priority, "urgent");

  // Off unless it is exactly `true`: a stored condition written before the
  // field existed carries `undefined`, and the exact folder match is what it
  // meant — a widened count is a backlog nobody was shown.
  for (const raw of [undefined, null, 0, "", "true"]) {
    assert.equal(
      normalizeTaskListQuery({
        includeSubfolders: raw as unknown as boolean,
      }).includeSubfolders,
      false,
      String(raw),
    );
  }
  assert.equal(
    normalizeTaskListQuery({ includeSubfolders: true }).includeSubfolders,
    true,
  );
});

test("an offset past the end lands on the last row rather than on nothing", () => {
  assert.equal(clampTaskOffset(0, 0), 0);
  assert.equal(clampTaskOffset(-3, 100), 0);
  assert.equal(clampTaskOffset(5, 100), 5);
  assert.equal(clampTaskOffset(500, 10), 9);
  assert.equal(clampTaskOffset(500, 0), 0);
});

/* ------------------------------------------------------------------ */
/* The writes no pure function reaches                                 */
/* ------------------------------------------------------------------ */

/** Through the real door, so a fixture cannot store what a request could not. */
function file(over: Record<string, unknown> = {}): Task {
  const parsed = normalizeTaskInput({ title: "T", body: "the brief", ...over }, CREATION);
  if (!parsed.ok) throw new Error(`fixture refused at the door: ${parsed.error}`);
  const created = createTask(parsed.value);
  if (!created.ok) throw new Error(`fixture refused by the store: ${created.error}`);
  return created.task;
}

test("a completion records the run that did it, and the operator's records none", () => {
  const byRun = file();
  assert.equal(
    updateTask(byRun.id, { status: "claimed" }, { kind: "run", runId: HOLDER }).ok,
    true,
  );
  const done = updateTask(byRun.id, { status: "done" }, { kind: "run", runId: HOLDER });
  assert.equal(done.ok, true);
  assert.equal(done.ok && done.task.completedByRunId, HOLDER);
  assert.equal(done.ok && done.task.claimedByRunId, HOLDER);
  assert.ok(done.ok && done.task.closedAt !== null, "a closed task carries closed_at");

  // A person is not a run, and inventing one would put a run id on work no run
  // did — which is the column's only claim.
  const byOperator = file();
  const opDone = updateTask(byOperator.id, { status: "done" }, { kind: "operator" });
  assert.equal(opDone.ok, true);
  assert.equal(opDone.ok && opDone.task.completedByRunId, null);

  // Dropped is closed and completed by nobody.
  const dropped = updateTask(file().id, { status: "dropped" }, { kind: "operator" });
  assert.equal(dropped.ok && dropped.task.completedByRunId, null);
  assert.ok(dropped.ok && dropped.task.closedAt !== null);
});

test("a re-open clears both run columns and closed_at", () => {
  const task = file();
  updateTask(task.id, { status: "claimed" }, { kind: "run", runId: HOLDER });
  updateTask(task.id, { status: "done" }, { kind: "run", runId: HOLDER });

  const reopened = updateTask(task.id, { status: "open" }, { kind: "operator" });
  assert.equal(reopened.ok, true);
  // A task that is open while naming the run that completed it is a row
  // contradicting its own status on every surface that draws the board.
  assert.equal(reopened.ok && reopened.task.claimedByRunId, null);
  assert.equal(reopened.ok && reopened.task.completedByRunId, null);
  assert.equal(reopened.ok && reopened.task.closedAt, null);
});

test("a refused move writes nothing", () => {
  const task = file();
  updateTask(task.id, { status: "claimed" }, { kind: "run", runId: HOLDER });
  const before = getTask(task.id)!;

  const refused = updateTask(
    task.id,
    { status: "done", title: "renamed" },
    { kind: "run", runId: STRANGER },
  );
  assert.equal(refused.ok, false);

  // The whole update is refused, not just its status half: a title that landed
  // while the move was refused is a partial write nothing would report.
  const after = getTask(task.id)!;
  assert.deepEqual(after, before);
});

/**
 * `updated_at` is the board's record that a task moved — `idx_tasks_board` and
 * `listTasks` sort on it — so a write that changes nothing must not stamp it.
 * Backdated first, so an assertion cannot pass by landing in the millisecond
 * the fixture was written in.
 */
const LONG_AGO = 1_000;

function backdate(...ids: string[]): void {
  for (const id of ids) {
    db().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(LONG_AGO, id);
  }
}

test("a patch that changes nothing leaves updated_at where it was", () => {
  const task = claimedBy(HOLDER, { title: "Unchanged" });
  backdate(task.id);

  const reclaimed = updateTask(task.id, { status: "claimed" }, { kind: "run", runId: HOLDER });
  assert.equal(reclaimed.ok, true);
  assert.equal(getTask(task.id)?.updatedAt, LONG_AGO, "a re-claim by the holder is not a move");

  const restated = updateTask(
    task.id,
    { title: "  Unchanged ", priority: "normal" },
    { kind: "operator" },
  );
  assert.equal(restated.ok && restated.task.updatedAt, LONG_AGO);
  assert.equal(getTask(task.id)?.updatedAt, LONG_AGO, "restating the title is not a move");

  const renamed = updateTask(task.id, { title: "Renamed" }, { kind: "operator" });
  assert.ok(renamed.ok && renamed.task.updatedAt > LONG_AGO, "an edit that changes a field is");
});

/**
 * The body the task page's editor sends for a save, through the same two
 * helpers it builds that body with, so a retitle is the request the page makes
 * rather than a patch shaped by hand to leave the project out.
 */
function editorSave(
  task: Task,
  draft: Partial<{ title: string; mountId: string; folder: string }>,
) {
  const dto = taskDTO(task);
  const saved = taskProjectDraft(dto);
  const parsed = normalizeTaskPatch({
    title: draft.title ?? dto.title,
    body: dto.body,
    priority: dto.priority,
    ...taskProjectPayload({ ...saved, ...draft }, saved),
  });
  if (!parsed.ok) throw new Error(`the editor's own body was refused: ${parsed.error}`);
  return updateTask(task.id, parsed.value, { kind: "operator" });
}

test("a retitle keeps a task filed on the mount root on its project", () => {
  // A run's `create_task` files under exactly `run.folder`, and a run may work
  // on the mount root, whose path within the mount is "" — the spelling the
  // editor's selects also use for "no folder", so the project read as half a
  // pair and was sent as none, with a 200.
  const task = file({ mountId: MOUNT, folder: ws });
  assert.equal(taskDTO(task).relPath, "", "the fixture is the mount root");

  const saved = editorSave(task, { title: "Retitled" });
  assert.equal(saved.ok, true, !saved.ok ? saved.error : "");
  assert.equal(getTask(task.id)?.mountId, MOUNT);
  assert.equal(getTask(task.id)?.folder, ws);

  // The control: a project the operator did take off still comes off.
  const cleared = editorSave(task, { mountId: "", folder: "" });
  assert.equal(cleared.ok, true);
  assert.equal(getTask(task.id)?.mountId, null);
  assert.equal(getTask(task.id)?.folder, null);
});

test("a retitle saves on a task whose folder has gone, and keeps the stored pair", () => {
  const doomed = path.join(ws, "doomed-project");
  fs.mkdirSync(doomed, { recursive: true });
  const task = file({ mountId: MOUNT, folder: "doomed-project" });
  fs.rmSync(doomed, { recursive: true });

  // Re-sent, the pair was re-proved and the retitle refused with "No such
  // folder", leaving another folder or no project as the only ways to save.
  const saved = editorSave(task, { title: "Retitled" });
  assert.equal(saved.ok, true, !saved.ok ? saved.error : "");
  assert.equal(getTask(task.id)?.title, "Retitled");
  assert.equal(getTask(task.id)?.mountId, MOUNT);
  assert.equal(getTask(task.id)?.folder, doomed);

  // The control: picking another folder is still proved at the door. Its own
  // folder, because the listing cases count what is filed under `RepoOne`.
  fs.mkdirSync(path.join(ws, "moved-to"));
  const moved = editorSave(task, { folder: "moved-to" });
  assert.equal(moved.ok && moved.task.folder, path.join(ws, "moved-to"));
});

test("the editor's spelling of the mount root resolves to the root and nothing above it", () => {
  // The form drew a mount-root task's folder as "pick a folder" because its
  // path within the mount is "", and a select cannot be both. The spelling it
  // now uses has to be one the door proves as exactly the root: the seed of a
  // task already there, the root picked on purpose, and a filing on it.
  const onRoot = file({ mountId: MOUNT, folder: ws });
  const seeded = taskProjectDraft(taskDTO(onRoot));
  const resolved = resolveTaskFolder(seeded.mountId, seeded.folder);
  assert.deepEqual(resolved, { ok: true, mountId: MOUNT, folder: ws });

  const inRepo = file({ mountId: MOUNT, folder: "RepoOne" });
  const moved = editorSave(inRepo, { folder: MOUNT_ROOT_FOLDER });
  assert.equal(moved.ok, true, !moved.ok ? moved.error : "");
  assert.equal(getTask(inRepo.id)?.folder, ws);
  assert.equal(taskDTO(getTask(inRepo.id)!).relPath, "");

  const filed = normalizeTaskInput(
    { title: "t", body: "b", mountId: MOUNT, folder: MOUNT_ROOT_FOLDER },
    CREATION,
  );
  assert.equal(filed.ok && filed.value.folder, ws);

  // The controls, which are what keeps "." from being a way out: both checks
  // still hold. `./escape` is the symlink the second one exists for, and `..`
  // spellings and absolute ones are the first's.
  const refused: Array<[string, string, RegExp]> = [
    [MOUNT, "..", /outside/i],
    [MOUNT, "./..", /outside/i],
    [MOUNT, ".//../outside", /outside/i],
    [MOUNT, "/", /outside/i],
    [MOUNT, path.dirname(ws), /outside/i],
    [MOUNT, "./escape", /outside/i],
    ["not-a-mount", MOUNT_ROOT_FOLDER, /No such workspace mount/i],
  ];
  for (const [mountId, folder, expected] of refused) {
    const res = resolveTaskFolder(mountId, folder);
    assert.equal(res.ok, false, `${mountId}:${folder} should be refused`);
    assert.match(!res.ok ? res.error : "", expected);
  }
});

test("a missing task is told apart from a refused one", () => {
  const missing = updateTask("no-such-id", { title: "x" }, { kind: "operator" });
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.kind, "missing");

  assert.equal(deleteTask("no-such-id", { kind: "operator" }).ok, false);
  const refused = deleteTask(file().id, { kind: "run", runId: HOLDER });
  assert.equal(!refused.ok && refused.kind, "refused");
});

test("deleting a parent keeps its children and clears only the link", () => {
  const parent = file();
  const child = file({ parentTaskId: parent.id });
  assert.equal(getTask(child.id)!.parentTaskId, parent.id);

  assert.equal(deleteTask(parent.id, { kind: "operator" }).ok, true);
  // ON DELETE SET NULL: losing the link is the right loss, losing the task is
  // not — a task filed by a run while it worked another is still work.
  assert.equal(getTask(parent.id), null);
  assert.equal(getTask(child.id)!.parentTaskId, null);

  // A parent that is not there is refused rather than stored as a dangling id.
  const orphan = normalizeTaskInput({ title: "t", body: "b", parentTaskId: parent.id }, CREATION);
  assert.equal(orphan.ok, true, "the door does not check existence; the store does");
  const created = orphan.ok
    ? createTask(orphan.value)
    : assert.fail("unreachable");
  assert.equal(created.ok, false);
  assert.equal(!created.ok && created.kind, "refused");
});

test("the board orders by priority before recency, whatever the write order", () => {
  // The order the CASE exists for: an index on the stored word would supply a
  // lexical run — high, low, normal, urgent — that the planner would happily
  // use to produce a board sorted wrong.
  const folder = path.join(ws, "RepoOne");
  for (const priority of ["low", "urgent", "normal", "high"]) {
    file({ priority, mountId: MOUNT, folder });
  }

  const page = listTasks({ mountId: MOUNT, folder });
  assert.deepEqual(
    page.tasks.map((t) => t.priority),
    ["urgent", "high", "normal", "low"],
  );
  assert.equal(page.total, 4);

  // The folder filter is an equality on the stored canonical path.
  assert.equal(listTasks({ mountId: MOUNT, folder: path.join(ws, "sub") }).total, 0);
});

test("a subtree listing never counts a folder that differs from it only in case", () => {
  // SQLite's `LIKE` folds ASCII case and `=` does not, so the subtree half
  // answered for `.../CaseTree` with `.../casetree/sub` as well: a different
  // project on a case-sensitive mount, whose open tasks a loop counting this
  // one would wait on forever. Names no other case writes, for the shared
  // database's sake.
  const upper = searchFolder("CaseTree");
  const lower = searchFolder("casetree");
  const upperSub = path.join(upper, "sub");
  const lowerSub = path.join(lower, "sub");
  fs.mkdirSync(upperSub);
  fs.mkdirSync(lowerSub);
  const own = file({ mountId: MOUNT, folder: upper, title: "case own" });
  const ownSub = file({ mountId: MOUNT, folder: upperSub, title: "case own sub" });
  file({ mountId: MOUNT, folder: lower, title: "case other" });
  file({ mountId: MOUNT, folder: lowerSub, title: "case other sub" });

  const page = listTasks({ mountId: MOUNT, folder: upper, includeSubfolders: true });
  assert.deepEqual(page.tasks.map((t: Task) => t.id).sort(), [own.id, ownSub.id].sort());
  assert.equal(page.total, 2, "the total counts what the page lists");
});

test("a subtree listing takes a folder's own % and _ as ordinary characters", () => {
  // The property the case above must not lose when the prefix stops being a
  // `LIKE` pattern: `a_b` still must not count `axb`'s tasks.
  const under = searchFolder("sub_tree");
  const lookalike = searchFolder("subXtree");
  const own = file({ mountId: MOUNT, folder: under, title: "underscore own" });
  file({ mountId: MOUNT, folder: lookalike, title: "underscore lookalike" });
  const page = listTasks({ mountId: MOUNT, folder: under, includeSubfolders: true });
  assert.deepEqual(page.tasks.map((t: Task) => t.id), [own.id]);
});

test("the listing clips the brief and the detail DTO does not", () => {
  const long = file({ body: "x".repeat(500) });
  const whole = taskDTO(getTask(long.id)!);
  const row = taskListItemDTO(getTask(long.id)!);

  assert.equal(whole.body.length, 500);
  // The marked length rather than one character over it, so a clipped brief
  // cannot be read as a whole one.
  assert.equal(row.body.length, 200);
  assert.ok(row.body.endsWith("…"));
});

/* ------------------------------------------------------------------ */
/* Naming a task from somewhere else                                   */
/* ------------------------------------------------------------------ */

test("an id that is not on the board is refused, and a closed task is not", () => {
  // The failure this closes is the quiet one and it is why the function
  // exists: three doors name a task from outside `tasks.ts`, and an id they
  // dropped instead of refusing produces a proposal that said "for the
  // flaky-auth task" and is bit-for-bit one that named none.
  const board = new Map([
    ["t-open", { title: "Open one", status: "open" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
    ["t-done", { title: "Closed one", status: "done" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
    ["t-dropped", { title: "Dropped one", status: "dropped" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
  ]);

  assert.equal(taskRefusal("t-open", board), null);
  // Closed is *not* refused, and the asymmetry with `agentRefusal` is the
  // decision under test: an agent that has gone changes what the run is, where
  // a closed task changes nothing about it — refusing here would be this
  // function deciding on the operator's behalf that work off closed work may
  // not happen.
  assert.equal(taskRefusal("t-done", board), null);
  assert.equal(taskRefusal("t-dropped", board), null);

  const missing = taskRefusal("t-gone", board);
  assert.ok(missing, "an unknown id is refused rather than dropped");
  // By name, so a model that mistyped an id can see which one — the property
  // `agentRefusal` is written for and the one a generic "not found" loses.
  assert.match(missing!, /t-gone/);
  assert.match(missing!, /list_tasks/);

  // An empty board refuses everything rather than admitting everything, which
  // is the direction a `.size === 0` shortcut would have got wrong.
  assert.ok(taskRefusal("t-open", new Map()));
});

test("a task id is judged by its shape alone, and the refusal says what was wrong with the string", () => {
  // The rule is a regex in front of every board tool, so the way it fails
  // silently is a refusal of ids that are real: a pattern one character too
  // strict turns away every call. `randomUUID` is what writes them.
  for (let i = 0; i < 200; i++) {
    assert.equal(taskIdShapeRefusal(randomUUID()), null);
  }

  const real = randomUUID();
  const prefix = taskIdShapeRefusal(real.slice(0, 8));
  assert.ok(prefix);
  assert.match(prefix, /8 characters/);
  assert.match(prefix, /36/);
  // Said once, so a model told it cannot read "resolved" off a sentence about a
  // prefix: nothing here ever looks a shortened id up.
  assert.match(prefix, /never matched/);

  // The same words for every string of that length: the sentence knows nothing
  // about the board, which is why a work cycle may be given it.
  assert.equal(
    taskIdShapeRefusal("12345678")?.replace("12345678", "<id>"),
    prefix.replace(real.slice(0, 8), "<id>"),
  );

  for (const bad of [real.toUpperCase(), real.replaceAll("-", "_"), `${real}0`, real.slice(1)]) {
    assert.ok(taskIdShapeRefusal(bad), `${bad} is not a task id`);
  }
  assert.match(taskIdShapeRefusal("z".repeat(36)) ?? "", /36 characters but is not shaped/);
  assert.match(taskIdShapeRefusal("") ?? "", /empty/);

  // A caller's string is echoed so it can see which one, and never whole.
  const long = taskIdShapeRefusal("x".repeat(5000)) ?? "";
  assert.ok(long.includes("5000 characters"));
  assert.ok(long.length < 400, "an enormous id is not echoed back in full");
});

test("taskRefusal offers to leave an id out only where leaving it out is a thing the caller can do", () => {
  const empty = new Map<string, TaskFacts>();
  const optional = taskRefusal("t-gone", empty);
  assert.match(optional ?? "", /leave it out/);
  assert.match(optional ?? "", /list_tasks/);

  const required = taskRefusal("t-gone", empty, { mayOmit: false });
  assert.match(required ?? "", /t-gone/);
  assert.match(required ?? "", /list_tasks/);
  assert.doesNotMatch(required ?? "", /leave it out/);
  const here: TaskFacts = {
    title: "Present",
    status: "open",
    operatorOnly: false,
    needsFrontier: false,
    claimedByOperator: false,
  };
  assert.equal(taskRefusal("t-here", new Map([["t-here", here]]), { mayOmit: false }), null);
});

test("the runs started for a task are counted whole and listed capped", () => {
  const task = file();
  const other = file({ title: "Untouched" });

  // Eight, against a cap of five: the count is the figure a row reports and
  // the list is what fits beside it. A row that showed five and said nothing
  // would report a task worked eight times as one worked five.
  // Distinct `created_at` values, because "newest first" is what the query
  // orders on and the `rowid` beside it is a tiebreak for determinism rather than
  // a second ordering. Eight rows written in one millisecond would be testing
  // the tiebreak and calling it the order — the next case does exactly that.
  const ids: string[] = [];
  for (let n = 0; n < 8; n += 1) {
    const run = seedRun(`run-for-task-${n}`, Date.now() + n);
    recordRunTasks(run, [task.id]);
    ids.push(run);
  }

  const links = runLinksForTasks([task.id, other.id]);
  assert.equal(links.get(task.id)?.runCount, 8);
  assert.equal(links.get(task.id)?.runIds.length, MAX_TASK_RUN_LINKS);
  // Absent rather than a zeroed entry, so "no runs" and "not asked about" are
  // one answer — there is nothing to tell apart, since the link is written at
  // the creation and never later.
  assert.equal(links.get(other.id), undefined);
  // Newest first, so the five a row draws are the five that matter.
  assert.deepEqual(links.get(task.id)?.runIds, ids.slice(-5).reverse());

  // The link is a record and moves nothing: eight runs later the task is still
  // open, unclaimed and unclosed. A status derived from a run here is the rule
  // this whole feature is built to not have.
  const after = getTask(task.id)!;
  assert.equal(after.status, "open");
  assert.equal(after.claimedByRunId, null);
  assert.equal(after.completedByRunId, null);
});

test("runs created for one task in one millisecond list newest-created first", () => {
  const task = file({ title: "Fanned out" });

  // `emit_runs` writes every run it names in one synchronous pass, so runs for
  // one task share a `created_at`, and the id beside it is a random UUID. Ids
  // that ascend with the write order make the old `r.id` tiebreak return the
  // oldest first and the cap keep the wrong five, which a run of random UUIDs
  // would only do by chance.
  const ids = Array.from({ length: 8 }, (_, n) => `fan-out-${n}`);
  for (const id of ids) {
    seedRun(id, 1_700_000_000_000);
    recordRunTasks(id, [task.id]);
  }

  assert.deepEqual(
    runLinksForTasks([task.id]).get(task.id)?.runIds,
    ids.slice(-MAX_TASK_RUN_LINKS).reverse(),
  );
});

test("a run whose task was deleted still names it", () => {
  const task = file();
  const run = seedRun("run-outliving-its-task");
  recordRunTasks(run, [task.id]);

  assert.equal(tasksLinkedToRun(run)[0]?.title, task.title);
  assert.equal(deleteTask(task.id, { kind: "operator" }).ok, true);

  // Three states rather than two, which is why the id is not a foreign key: a
  // run whose task has gone is not a run that never had one, and a surface
  // collapsing them loses the provenance the link exists to hold.
  const [orphan] = tasksLinkedToRun(run);
  assert.equal(orphan?.id, task.id);
  assert.equal(orphan?.title, null);
  assert.equal(orphan?.status, null);
  assert.deepEqual(tasksLinkedToRun(seedRun("run-off-no-task")), []);
});

test("a run is linked to every task it was started for, in the order named", () => {
  // The defect this replaced: one column, so a run started for three tasks
  // recorded one, claimed one and could close one, and the other two stayed
  // open after the work was done.
  const first = file({ title: "First of three" });
  const second = file({ title: "Second of three" });
  const third = file({ title: "Third of three" });
  const run = seedRun("run-for-three");
  recordRunTasks(run, [second.id, first.id, third.id]);

  assert.deepEqual(
    tasksLinkedToRun(run).map((t) => t.title),
    ["Second of three", "First of three", "Third of three"],
  );
  // And each task's own row sees the run, which is the board's read.
  const links = runLinksForTasks([first.id, second.id, third.id]);
  for (const task of [first, second, third]) {
    assert.deepEqual(links.get(task.id)?.runIds, [run], task.title);
  }
});

/* ------------------------------------------------------------------ */
/* A brief that names work its run is not linked to                    */
/* ------------------------------------------------------------------ */

const OPEN_ID = "a9648b09-41bf-42a4-86e8-892d3df9603e";
const CLAIMED_ID = "4b697254-4341-40eb-a78f-c27a3c386c65";
const DONE_ID = "dfa89779-71cd-41d5-bae3-7c417807a96d";
const SHORT_ID = "0f146cc6-1c9a-4a8e-9d0e-5b2f1f2c0e11";
/** Shaped like an id and on no board. */
const GONE_ID = "7c0e3b52-9a14-4f6d-8e21-b5d93a7f0c48";

const BRIEFED = new Map([
  [OPEN_ID, { title: "The merge tool opens with no conflicts in it", status: "open" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
  [CLAIMED_ID, { title: "Shell.run deadlocks forever on a loud child", status: "claimed" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
  [DONE_ID, { title: "git diff on a conflicted repo traps the app", status: "done" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
  [SHORT_ID, { title: "Fix the README", status: "open" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }],
]);

test("a task is named by its whole id, its eight-character prefix, or its whole title", () => {
  const named = (text: string) => tasksMentionedIn(text, BRIEFED).map((t) => t.id);

  assert.deepEqual(named(`Board tasks ${OPEN_ID} and more.`), [OPEN_ID]);
  assert.deepEqual(named(`See task a9648b09 first.`), [OPEN_ID]);
  // Quoted the way a chat quotes one, in curly quotes and a different case,
  // with a backtick the title does not have: all one spelling.
  assert.deepEqual(named("- “the merge tool opens with NO conflicts in it”"), [OPEN_ID]);
  assert.deepEqual(named("`Shell.run` deadlocks forever on a loud child"), [CLAIMED_ID]);

  // A prefix inside a longer hex run is a commit sha or another id, not this.
  assert.deepEqual(named("commit a9648b09c1 fixed it"), []);
  // A closed task named is context, and a short title is a phrase any brief
  // can contain.
  assert.deepEqual(named("Unlike git diff on a conflicted repo traps the app, ..."), []);
  assert.deepEqual(named("Then fix the README."), []);
});

test("a brief naming an open task its run does not link is refused, naming the task", () => {
  const brief = "Two board tasks:\n- “The merge tool opens with no conflicts in it”\n- Shell.run deadlocks forever on a loud child";

  const refused = readTaskLinks({ taskIds: [OPEN_ID] }, brief, BRIEFED);
  assert.equal(refused.ok, false);
  const reason = refused.ok ? "" : refused.reason;
  assert.match(reason, new RegExp(CLAIMED_ID), "the task left out is named by id");
  assert.doesNotMatch(reason, new RegExp(OPEN_ID), "the linked one is not");
  assert.match(reason, /relatedTaskIds/, "and the way to say it is context");

  // Named with no link at all is the same failure, and the commonest shape.
  assert.equal(readTaskLinks({}, brief, BRIEFED).ok, false);

  const linked = readTaskLinks({ taskIds: [OPEN_ID, CLAIMED_ID] }, brief, BRIEFED);
  assert.deepEqual(linked, { ok: true, taskIds: [OPEN_ID, CLAIMED_ID] });

  const context = readTaskLinks(
    { taskIds: [OPEN_ID], relatedTaskIds: [CLAIMED_ID] },
    brief,
    BRIEFED,
  );
  assert.deepEqual(context, { ok: true, taskIds: [OPEN_ID] }, "context is not linked");
});

test("the task link fields are refused by name when they cannot mean what was sent", () => {
  const reason = (fields: Record<string, unknown>) => {
    const read = readTaskLinks(fields, "no tasks named here", BRIEFED);
    return read.ok ? null : read.reason;
  };

  // The field this replaced: silently ignored, a caller believes it linked.
  assert.match(reason({ taskId: OPEN_ID }) ?? "", /taskIds/);
  assert.match(reason({ taskIds: OPEN_ID }) ?? "", /list/);
  assert.match(reason({ taskIds: [GONE_ID] }) ?? "", new RegExp(`No task with id "${GONE_ID}" is on the board`));
  assert.match(
    reason({ relatedTaskIds: [GONE_ID] }) ?? "",
    new RegExp(`No task with id "${GONE_ID}" is on the board`),
  );
  assert.match(
    reason({ taskIds: [OPEN_ID], relatedTaskIds: [OPEN_ID] }) ?? "",
    /both/,
  );
  // One past what `list_my_tasks` shows of what a run holds.
  const tooMany = Array.from({ length: MAX_RUN_TASKS + 1 }, () => OPEN_ID).map(
    (id, n) => `${id.slice(0, -2)}${String(n).padStart(2, "0")}`,
  );
  const board = new Map(tooMany.map((id) => [id, { title: id, status: "open" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: false }]));
  const capped = readTaskLinks({ taskIds: tooMany }, "", board);
  assert.match(capped.ok ? "" : capped.reason, new RegExp(`at most ${MAX_RUN_TASKS}`));

  // Repeats are a restatement, not a second link, and order is kept.
  assert.deepEqual(
    readTaskLinks({ taskIds: [CLAIMED_ID, OPEN_ID, CLAIMED_ID] }, "", BRIEFED),
    { ok: true, taskIds: [CLAIMED_ID, OPEN_ID] },
  );
});

test("an id in a task link list that is not shaped like one is refused for its shape, not as missing", () => {
  // The same mistake `taskIdShapeRefusal` exists for, reached through the lists
  // `propose_run` and `emit_runs` read: a prefix copied out of an abbreviating
  // brief. "Not on the board" would name the wrong cause for it.
  const prefix = OPEN_ID.slice(0, 8);
  for (const field of ["taskIds", "relatedTaskIds"]) {
    const read = readTaskLinks({ [field]: [prefix] }, "no tasks named here", BRIEFED);
    assert.equal(read.ok, false, field);
    const reason = read.ok ? "" : read.reason;
    assert.match(reason, new RegExp(`^${field}: "${prefix}" is 8 characters; a task id is 36`));
    assert.match(reason, /list_tasks/);
    assert.doesNotMatch(reason, /No task with id|leave it out/, `${field}: no lookup was made`);
  }

  // One malformed id among well-formed ones refuses the whole read: a list
  // that linked the others would be a run for some of what was asked.
  assert.equal(readTaskLinks({ taskIds: [OPEN_ID, prefix] }, "", BRIEFED).ok, false);
  // An upper-cased real id fails the case-sensitive lookup, so it is named for
  // its shape too rather than as an id the board does not have.
  const upper = readTaskLinks({ taskIds: [OPEN_ID.toUpperCase()] }, "", BRIEFED);
  assert.match(upper.ok ? "" : upper.reason, /36 characters but is not shaped like a task id/);
});

/* ------------------------------------------------------------------ */
/* What a work cycle may see of the board                              */
/* ------------------------------------------------------------------ */

/**
 * `tasksForRun` is where "not the whole board" is actually decided, and every
 * way it can go wrong is silent. It feeds an MCP tool result rather than a page:
 * nothing throws if it returns a stranger's task, nothing looks wrong if it
 * returns another project's backlog, and the only reader is a model that will
 * treat whatever arrives as the truth about what it holds.
 *
 * The three failures are separate assertions because they fail apart. Widening
 * `held` past `claimed_by_run_id` hands a run ids it cannot complete but will
 * try to; widening `openInFolder` past the folder turns a tool scoped to one
 * project into a read of the operator's whole backlog; and losing the count
 * turns a clipped list into a silent one, which is how the run files the
 * duplicate it read the list to avoid.
 */
test("a run sees the tasks it holds and the open ones where it is working", () => {
  const here = path.join(ws, "RepoOne");
  const elsewhere = path.join(ws, "RepoOne", "sub");
  const mine = seedRun("run-with-a-board");
  const theirs = seedRun("run-with-its-own");

  const held = file({ mountId: MOUNT, folder: here });
  updateTask(held.id, { status: "claimed" }, { kind: "run", runId: mine });
  const strangers = file({ mountId: MOUNT, folder: here });
  updateTask(strangers.id, { status: "claimed" }, { kind: "run", runId: theirs });
  const openHere = file({ mountId: MOUNT, folder: here });
  const openThere = file({ mountId: MOUNT, folder: elsewhere });

  const seen = tasksForRun(mine, here);

  assert.deepEqual(
    seen.held.map((t: Task) => t.id),
    [held.id],
    "held is keyed on claimed_by_run_id and nothing else",
  );

  const openIds = seen.openInFolder.map((t: Task) => t.id);
  assert.ok(openIds.includes(openHere.id));
  assert.ok(
    !openIds.includes(openThere.id),
    "a task in another folder is another project's business",
  );
  // Claimed is not open, whoever holds it: a run reading a claimed task as
  // something nobody is doing files a second brief for work already running.
  assert.ok(!openIds.includes(strangers.id));
  assert.ok(!openIds.includes(held.id));

  // A run that has completed its task must still see it, or a board that took
  // the write looks like one that lost it.
  updateTask(held.id, { status: "done" }, { kind: "run", runId: mine });
  const after = tasksForRun(mine, here);
  assert.deepEqual(
    after.held.map((t: Task) => t.status),
    ["done"],
    "held carries every status, not just the ones a run may still move",
  );
});

test("a run with no folder gets no board rather than all of it", () => {
  const run = seedRun("run-with-no-folder");
  const held = file({ mountId: MOUNT, folder: path.join(ws, "RepoOne") });
  updateTask(held.id, { status: "claimed" }, { kind: "run", runId: run });

  // The failure this pins is the tempting one: treating a null folder as "no
  // filter" is one `WHERE` clause away and turns the narrow tool into a read of
  // every open task in the install.
  const seen = tasksForRun(run, null);
  assert.deepEqual(seen.openInFolder, []);
  assert.equal(seen.openInFolderTotal, 0);
  assert.deepEqual(
    seen.held.map((t: Task) => t.id),
    [held.id],
    "what a run holds does not depend on it having a folder",
  );
});

test("a clipped board says how much it left out", () => {
  // Its own folder, because the count is of the folder rather than of this
  // test: sharing one with an earlier case makes the assertion a running total
  // that changes whenever a test above it files something.
  const folder = path.join(ws, "RepoOne", "long");
  fs.mkdirSync(folder, { recursive: true });
  const total = MAX_RUN_TASKS + 3;
  for (let i = 0; i < total; i += 1) file({ mountId: MOUNT, folder, title: `open ${i}` });

  const seen = tasksForRun(seedRun("run-reading-a-long-board"), folder);
  assert.equal(seen.openInFolder.length, MAX_RUN_TASKS);
  assert.equal(
    seen.openInFolderTotal,
    total,
    "the count is of what exists, not of what was returned",
  );
});

/**
 * The count above was measured not to stop duplicates: nine runs on one project
 * filed the same task, each shown twenty rows beside a count of 69 to 99. A
 * query is what lets a run read past the twentieth row, so these pin that it
 * does, that a wildcard typed into it is a character rather than a pattern, and
 * that it never touches `held`.
 */
function searchFolder(name: string): string {
  const folder = path.join(ws, "RepoOne", name);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

test("a query finds an open task past the twentieth row", () => {
  const folder = searchFolder("search-deep");
  // `low` sorts it below every `normal` row whatever the clock says, so it is
  // past the cut by the board's own order rather than by a millisecond.
  const sought = file({
    mountId: MOUNT,
    folder,
    title: "help service has no row in the flag table",
    priority: "low",
  });
  for (let i = 0; i < MAX_RUN_TASKS + 5; i += 1) {
    file({ mountId: MOUNT, folder, title: `unrelated ${i}` });
  }
  const run = seedRun("run-searching-a-long-board");

  const listed = tasksForRun(run, folder);
  assert.ok(
    !listed.openInFolder.some((t: Task) => t.id === sought.id),
    "the fixture is past the cut, or this proves nothing",
  );

  const found = tasksForRun(run, folder, "HELP Service");
  assert.deepEqual(
    found.openInFolder.map((t: Task) => t.id),
    [sought.id],
    "matched case-folded, whatever its place in the board's order",
  );
  assert.equal(found.openInFolderTotal, 1, "the total counts matches, not the folder");

  const byBody = file({ mountId: MOUNT, folder, title: "terse", body: "mentions zebrafish once" });
  assert.deepEqual(
    tasksForRun(run, folder, "zebrafish").openInFolder.map((t: Task) => t.id),
    [byBody.id],
    "the brief is searched as well as the title",
  );
});

test("a percent sign, an underscore or a backslash in a query is literal", () => {
  const folder = searchFolder("search-literal");
  const percent = file({ mountId: MOUNT, folder, title: "coverage stuck at 50% on CI" });
  file({ mountId: MOUNT, folder, title: "coverage stuck at 500 on CI" });
  const underscore = file({ mountId: MOUNT, folder, title: "rename snake_case keys" });
  file({ mountId: MOUNT, folder, title: "rename snakeXcase keys" });
  const backslash = file({ mountId: MOUNT, folder, title: "escape C:\\temp paths" });
  file({ mountId: MOUNT, folder, title: "escape C:temp paths" });
  const run = seedRun("run-searching-for-wildcards");

  for (const [query, expected] of [
    ["50%", percent],
    ["snake_case", underscore],
    ["C:\\temp", backslash],
  ] as const) {
    const found = tasksForRun(run, folder, query);
    assert.deepEqual(
      found.openInFolder.map((t: Task) => t.id),
      [expected.id],
      `"${query}" matched as a pattern rather than as the text`,
    );
    assert.equal(found.openInFolderTotal, 1);
  }
});

test("a query narrows openInFolder and leaves held as it was", () => {
  const folder = searchFolder("search-held");
  const run = seedRun("run-holding-while-searching");
  const held = file({ mountId: MOUNT, folder, title: "the task this run was given" });
  updateTask(held.id, { status: "claimed" }, { kind: "run", runId: run });
  file({ mountId: MOUNT, folder, title: "something open beside it" });

  const unfiltered = tasksForRun(run, folder);
  const searched = tasksForRun(run, folder, "nothing on this board says this");
  assert.deepEqual(searched.openInFolder, []);
  assert.equal(searched.openInFolderTotal, 0);
  assert.deepEqual(
    searched.held,
    unfiltered.held,
    "what a run holds is not a search result",
  );
  assert.deepEqual(searched.held.map((t: Task) => t.id), [held.id]);
});

/**
 * The same search on the board listing a chat and a block read through
 * `list_tasks`, which files with `create_task` too. Each failure reads as an
 * answer: a query dropped returns the board and calls it the matches, a
 * wildcard left live calls the decoy "already filed", and a query read
 * *instead of* the other filters answers for the wrong rank.
 */
test("a board query matches the title or the brief as text, beside the other filters", () => {
  const folder = searchFolder("board-search");
  const percent = file({
    mountId: MOUNT,
    folder,
    title: "Coverage stuck at 50% on CI",
    priority: "urgent",
  });
  file({ mountId: MOUNT, folder, title: "coverage stuck at 500 on CI" });
  const byBody = file({
    mountId: MOUNT,
    folder,
    title: "terse",
    body: "mentions 50% once",
    priority: "low",
  });
  const ids = (page: { tasks: Task[] }) => page.tasks.map((t: Task) => t.id);

  const exact = listTasks({ mountId: MOUNT, folder, query: "  COVERAGE stuck at 50%  " });
  assert.deepEqual(ids(exact), [percent.id], "case-folded, and the % a character");
  assert.equal(exact.total, 1, "the total counts matches, not the board");

  const either = listTasks({ mountId: MOUNT, folder, query: "50%" });
  assert.deepEqual(ids(either), [percent.id, byBody.id], "the brief too, in the board's order");

  assert.deepEqual(
    ids(listTasks({ mountId: MOUNT, folder, query: "50%", priority: "low" })),
    [byBody.id],
    "the query narrows beside the other filters, never instead of them",
  );
  assert.equal(listTasks({ mountId: MOUNT, folder, query: "   " }).total, 3, "blank searches nothing");
});

/* ------------------------------------------------------------------ */
/* Operator-only: who moves the flag, and what it refuses              */
/* ------------------------------------------------------------------ */

/**
 * `operatorOnlyRefusal` as a matrix, `taskTransitionRefusal`'s reason: both
 * ways of getting it wrong are silent. A model allowed to clear the flag starts
 * a run on work the operator was told needs a Mac, and the run spends its whole
 * budget finding that out again; one refused where it should be allowed is a
 * run that cannot say the blocker is the environment, so the next run is
 * started on the same wall.
 *
 * The run acts as the row's holder (`holding`) or as somebody else
 * (`stranger`). "release" is the one write a run may mark in: `claimed → open`
 * of the task the row says it holds.
 */
test("the operator-only matrix: every actor, set and clear, at a create and at an edit", () => {
  const actors: Record<string, TaskActor> = {
    operator: { kind: "operator" },
    holding: { kind: "run", runId: HOLDER },
    stranger: { kind: "run", runId: STRANGER },
    chat: { kind: "chat" },
    block: { kind: "block" },
  };
  const release = {
    from: "claimed",
    to: "open",
    claimedByRunId: HOLDER,
    claimedByOperator: false,
  } as const;

  const cases: Array<{
    what: string;
    from: boolean | null;
    to: boolean;
    move: typeof release | null;
    allowed: readonly string[];
  }> = [
    // Filing. Clearing at a create is filing agent work, which is the default.
    { what: "file marked", from: null, to: true, move: null,
      allowed: ["operator", "holding", "stranger", "chat"] },
    { what: "file unmarked", from: null, to: false, move: null,
      allowed: ["operator", "holding", "stranger", "chat", "block"] },
    // Marking an existing task, in the write that releases it and outside one.
    { what: "mark while releasing", from: false, to: true, move: release,
      allowed: ["operator", "holding"] },
    { what: "mark alone", from: false, to: true, move: null,
      allowed: ["operator"] },
    // Clearing: the operator's alone, whatever else the write does.
    { what: "clear while releasing", from: true, to: false, move: release,
      allowed: ["operator"] },
    { what: "clear alone", from: true, to: false, move: null,
      allowed: ["operator"] },
    // Restating the flag the row already has is not a change.
    { what: "restate marked", from: true, to: true, move: null,
      allowed: ["operator", "holding", "stranger", "chat", "block"] },
  ];

  for (const c of cases) {
    for (const [name, actor] of Object.entries(actors)) {
      const refusal = operatorOnlyRefusal({ actor, from: c.from, to: c.to, move: c.move });
      const where = `${name}: ${c.what}`;
      if (c.allowed.includes(name)) {
        assert.equal(refusal, null, `${where} should be allowed, got: ${refusal}`);
      } else {
        assert.ok(
          typeof refusal === "string" && refusal.length > 20,
          `${where} should be refused with a sentence, got: ${refusal}`,
        );
      }
    }
  }

  // The stranger's refusal is the holder rule's own sentence rather than a
  // second copy of it, which is the only thing that keeps the two in step.
  assert.equal(
    operatorOnlyRefusal({ actor: actors.stranger, from: false, to: true, move: release }),
    taskTransitionRefusal({
      from: "claimed",
      to: "open",
      actor: actors.stranger,
      claimedByRunId: HOLDER,
    }),
  );
});

test("no run claims an operator-only task, and the operator may for themselves", () => {
  for (const [name, actor] of Object.entries(ACTORS)) {
    const refusal = taskTransitionRefusal({
      from: "open",
      to: "claimed",
      actor,
      claimedByRunId: null,
      claimRunId: HOLDER,
      operatorOnly: true,
    });
    assert.match(refusal ?? "", /operator-only/, `${name} claimed an operator-only task for a run`);
    assert.match(refusal ?? "", /claim it for themselves/, "and says who may claim it");
    assert.match(refusal ?? "", /clear the mark/, "and who can undo it");
  }
  assert.equal(
    taskTransitionRefusal({
      from: "open",
      to: "claimed",
      actor: { kind: "operator" },
      claimedByRunId: null,
      operatorOnly: true,
    }),
    null,
    "the operator claims an operator-only task for themselves",
  );
  // Every other edge is untouched by the flag: an operator-only task is still
  // open, and the operator still closes and drops it the ordinary way.
  for (const to of ["done", "dropped"] as const) {
    assert.equal(
      taskTransitionRefusal({
        from: "open",
        to,
        actor: { kind: "operator" },
        claimedByRunId: null,
        operatorOnly: true,
      }),
      null,
    );
  }
});

/* ------------------------------------------------------------------ */
/* The operator holding a task themselves                              */
/* ------------------------------------------------------------------ */

/** A task the operator has claimed for themselves, through the real door. */
function heldByOperator(over: Record<string, unknown> = {}): Task {
  const task = file(over);
  const claimed = updateTask(task.id, { status: "claimed" }, { kind: "operator" });
  if (!claimed.ok) throw new Error(`fixture claim refused: ${claimed.error}`);
  return claimed.task;
}

test("the operator claims an open task, operator-only included, and holds it alone", () => {
  for (const operatorOnly of [false, true]) {
    const task = heldByOperator({ operatorOnly });
    assert.equal(task.status, "claimed");
    assert.equal(task.claimedByOperator, true);
    // Exactly one holder: no sentinel run id beside the operator's claim.
    assert.equal(task.claimedByRunId, null);
    assert.equal(task.operatorOnly, operatorOnly, "the claim leaves the mark alone");
    assert.equal(taskDTO(task).claimedByOperator, true);
  }
  // A run's claim is still a run's: the operator's flag is not set beside it.
  assert.equal(claimedBy(HOLDER).claimedByOperator, false);
});

test("nothing but the operator moves a task the operator holds, and the refusal says so", () => {
  const others: Record<string, TaskActor> = {
    run: { kind: "run", runId: HOLDER },
    chat: { kind: "chat" },
    block: { kind: "block" },
  };
  for (const [name, actor] of Object.entries(others)) {
    for (const to of ["claimed", "open", "done", "dropped"] as const) {
      const task = heldByOperator();
      const before = getTask(task.id)!;
      const moved = updateTask(task.id, { status: to }, actor);
      assert.equal(moved.ok, false, `${name} moved the operator's task to ${to}`);
      // `claimed` is a restatement here, which every other row lets through as
      // a no-op; against the operator's claim it is a run asking to hold it.
      assert.match(moved.ok ? "" : moved.error, /the operator holds it/, `${name} -> ${to}`);
      assert.doesNotMatch(moved.ok ? "" : moved.error, /nobody/);
      assert.deepEqual(getTask(task.id), before, "and nothing is written");
    }
  }
  // `release_task` asks the same rule, so a run's release says the same.
  const task = heldByOperator();
  for (const operatorOnly of [false, true]) {
    const released = releaseTask(task.id, HOLDER, { reason: "not mine", operatorOnly });
    assert.equal(released.ok, false);
    assert.match(released.ok ? "" : released.error, /the operator holds it/);
  }
  assert.equal(listTaskComments(task.id, 10).total, 0);
});

test("the operator's release, close and drop take their own claim off", () => {
  for (const to of ["open", "done", "dropped"] as const) {
    const task = heldByOperator();
    const moved = updateTask(task.id, { status: to }, { kind: "operator" });
    assert.equal(moved.ok, true, moved.ok ? "" : moved.error);
    assert.equal(moved.ok && moved.task.status, to);
    assert.equal(moved.ok && moved.task.claimedByOperator, false, `still held after ${to}`);
    assert.equal(moved.ok && moved.task.claimedByRunId, null);
    assert.equal(moved.ok && moved.task.completedByRunId, null, "a person is not a run");
  }
  // Released, it is an ordinary open task a run may claim.
  const task = heldByOperator();
  updateTask(task.id, { status: "open" }, { kind: "operator" });
  const claimed = updateTask(task.id, { status: "claimed" }, { kind: "run", runId: HOLDER });
  assert.equal(claimed.ok && claimed.task.claimedByRunId, HOLDER);
  assert.equal(claimed.ok && claimed.task.claimedByOperator, false);
});

test("the operator takes a run's task in two presses, never one", () => {
  const task = claimedBy(HOLDER);
  const restated = updateTask(task.id, { status: "claimed" }, { kind: "operator" });
  // `claimed → claimed` is not a move, so the run still holds it.
  assert.equal(restated.ok && restated.task.claimedByRunId, HOLDER);
  assert.equal(restated.ok && restated.task.claimedByOperator, false);

  updateTask(task.id, { status: "open" }, { kind: "operator" });
  const taken = updateTask(task.id, { status: "claimed" }, { kind: "operator" });
  assert.equal(taken.ok && taken.task.claimedByRunId, null);
  assert.equal(taken.ok && taken.task.claimedByOperator, true);
});

test("a brief may name a task the operator holds as context and never as work", () => {
  const HELD = "0dd0beef-1111-4222-8333-444455556666";
  const board = new Map([
    ...BRIEFED,
    [HELD, { title: "Rotate the signing key by hand today", status: "claimed" as const, operatorOnly: false, needsFrontier: false, claimedByOperator: true }],
  ]);
  const brief = "Ship the release notes. The key is “Rotate the signing key by hand today”.";

  for (const opts of [{}, { localRun: true }]) {
    const asWork = readTaskLinks({ taskIds: [HELD] }, brief, board, opts);
    assert.equal(asWork.ok, false);
    assert.match(asWork.ok ? "" : asWork.reason, /held by the operator/);
    assert.match(asWork.ok ? "" : asWork.reason, /relatedTaskIds/);
  }
  assert.deepEqual(readTaskLinks({ relatedTaskIds: [HELD] }, brief, board), {
    ok: true,
    taskIds: [],
  });
  assert.equal(readTaskLinks({}, brief, board).ok, false, "named and in neither list");
});

test("a run started for a task the operator then claimed logs who holds it", () => {
  const run = seedRun("run-approved-before-the-operator-claimed");
  const task = file({ title: "Something the operator took on" });
  recordRunTasks(run, [task.id]);
  updateTask(task.id, { status: "claimed" }, { kind: "operator" });

  assert.doesNotThrow(() => claimTasksForRun(run));

  const row = getTask(task.id)!;
  assert.equal(row.claimedByOperator, true, "the operator keeps it");
  assert.equal(row.claimedByRunId, null);
  const lines = (
    db()
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log'")
      .all(run) as Array<{ payload: string }>
  ).map((entry) => String(JSON.parse(entry.payload).message));
  assert.ok(
    lines.some((line) => /the operator holds it/.test(line)),
    `the run's log names the operator: ${JSON.stringify(lines)}`,
  );
  assert.ok(!lines.some((line) => /nobody/.test(line)), JSON.stringify(lines));
});

test("the flag is a boolean at both doors, and absent is agent work", () => {
  const filed = normalizeTaskInput({ title: "T", body: "b" }, CREATION);
  assert.equal(filed.ok && filed.value.operatorOnly, false);
  const marked = normalizeTaskInput({ title: "T", body: "b", operatorOnly: true }, CREATION);
  assert.equal(marked.ok && marked.value.operatorOnly, true);

  // "false" is truthy: coerced, it would mark a task the caller said not to.
  for (const seen of ["false", "true", 1, 0]) {
    const atCreate = normalizeTaskInput({ title: "T", body: "b", operatorOnly: seen }, CREATION);
    assert.equal(atCreate.ok, false, `create took ${JSON.stringify(seen)}`);
    assert.match(atCreate.ok ? "" : atCreate.error, /operatorOnly/);
    const atEdit = normalizeTaskPatch({ operatorOnly: seen });
    assert.equal(atEdit.ok, false, `edit took ${JSON.stringify(seen)}`);
  }

  const untouched = normalizeTaskPatch({ title: "x" });
  assert.equal(untouched.ok && "operatorOnly" in untouched.value, false);
  const cleared = normalizeTaskPatch({ operatorOnly: false });
  assert.equal(cleared.ok && cleared.value.operatorOnly, false);
});

test("the store asks the flag's rule at a create and at an edit", () => {
  const byChat = normalizeTaskInput(
    { title: "Sign the macOS build", body: "Needs Xcode.", operatorOnly: true },
    { origin: "chat", createdByRunId: null },
  );
  const filed = byChat.ok ? createTask(byChat.value) : assert.fail("door refused");
  assert.equal(filed.ok && filed.task.operatorOnly, true, "a chat may file one marked");

  const byBlock = normalizeTaskInput(
    { title: "T", body: "b", operatorOnly: true },
    { origin: "block", createdByRunId: null },
  );
  const refused = byBlock.ok ? createTask(byBlock.value) : assert.fail("door refused");
  assert.equal(refused.ok, false, "a block may not");

  const task = file();
  const byChatEdit = updateTask(task.id, { operatorOnly: true }, { kind: "chat" });
  assert.equal(byChatEdit.ok, false, "a chat may not mark a task already there");
  assert.equal(getTask(task.id)?.operatorOnly, false, "and nothing was written");

  const byOperator = updateTask(task.id, { operatorOnly: true }, { kind: "operator" });
  assert.equal(byOperator.ok && byOperator.task.operatorOnly, true);

  const claim = updateTask(task.id, { status: "claimed" }, { kind: "run", runId: HOLDER });
  assert.equal(claim.ok, false, "no run claims it");
  assert.equal(getTask(task.id)?.status, "open");

  const byRunClear = updateTask(task.id, { operatorOnly: false }, { kind: "run", runId: HOLDER });
  assert.equal(byRunClear.ok, false, "a run may not clear it");

  // Cleared and claimed in one press is a claim on agent work: the rule reads
  // the flag as the write leaves it.
  const both = updateTask(
    task.id,
    { operatorOnly: false, status: "claimed", claimRunId: HOLDER },
    { kind: "operator" },
  );
  assert.equal(both.ok, true, both.ok ? "" : both.error);
  assert.equal(both.ok && both.task.claimedByRunId, HOLDER);
});

test("a board request narrows on the flag, and says nothing when it is not asked", () => {
  const folder = path.join(ws, "RepoOne", "lanes");
  fs.mkdirSync(folder, { recursive: true });
  const agents = file({ mountId: MOUNT, folder, title: "agent work" });
  const operators = file({ mountId: MOUNT, folder, title: "operator work", operatorOnly: true });

  const ids = (operatorOnly?: boolean | null) =>
    listTasks({ mountId: MOUNT, folder, operatorOnly }).tasks.map((t: Task) => t.id).sort();

  assert.deepEqual(ids(true), [operators.id]);
  assert.deepEqual(ids(false), [agents.id]);
  assert.deepEqual(ids(null), [agents.id, operators.id].sort());
  assert.deepEqual(ids(undefined), [agents.id, operators.id].sort());
  assert.equal(listTasks({ mountId: MOUNT, folder, operatorOnly: true }).total, 1);
  assert.equal(normalizeTaskListQuery({}).operatorOnly, null);
});

/**
 * A needs-frontier task, the mark a workflow's review block leaves when a local
 * model's branch was set aside after its last fix round. Refused for a
 * local-model run by name, so the next pass's orchestrator block drops it rather
 * than handing the same task back to the model that failed it; any other run may
 * still take it on. Only the operator clears the mark.
 */
test("a needs-frontier task is refused for a local run and allowed for any other", () => {
  const HARD = "c0ffee00-2222-4222-8333-444455556666";
  const board = new Map([
    ...BRIEFED,
    [HARD, { title: "Untangle the rename bookkeeping", status: "open" as const, operatorOnly: false, needsFrontier: true, claimedByOperator: false }],
  ]);
  const brief = "Do “Untangle the rename bookkeeping”.";
  const local = readTaskLinks({ taskIds: [HARD] }, brief, board, { localRun: true });
  assert.equal(local.ok, false);
  assert.match(local.ok ? "" : local.reason, /needs-frontier/);
  assert.equal(readTaskLinks({ taskIds: [HARD] }, brief, board).ok, true);
  assert.equal(
    readTaskLinks({ relatedTaskIds: [HARD] }, brief, board, { localRun: true }).ok,
    true,
    "naming it as context is still allowed",
  );
});

/**
 * A task goes back to open when the run holding it was rejected by a review
 * block, and not otherwise. Wrong one way, a claim nobody is working and a tick
 * nobody earned stay on the board; wrong the other, a review block undoes work
 * another run finished or a task the operator dropped on purpose.
 */
test("a rejected run's claim or tick is reopened, and nobody else's", () => {
  const rejected = ["run-bad", "run-fix"];
  const task = (
    status: TaskStatus,
    claimedByRunId: string | null,
    completedByRunId: string | null,
  ) => ({ status, claimedByRunId, claimedByOperator: false, completedByRunId });
  assert.deepEqual(rejectedWorkReopen(task("claimed", "run-bad", null), rejected), {
    reopen: true,
  });
  assert.deepEqual(rejectedWorkReopen(task("done", null, "run-fix"), rejected), {
    reopen: true,
  });
  for (const [t, why] of [
    [task("claimed", "run-other", null), /another run holds it/],
    [{ ...task("claimed", null, null), claimedByOperator: true }, /the operator holds it/],
    [task("done", null, "run-other"), /closed by the operator or by another run/],
    [task("done", null, null), /closed by the operator or by another run/],
    [task("dropped", null, null), /the operator dropped it/],
    [task("open", null, null), /already open/],
  ] as const) {
    const decision = rejectedWorkReopen(t, rejected);
    assert.equal(decision.reopen, false, JSON.stringify(t));
    assert.match(decision.reopen ? "" : decision.why, why);
  }
});

test("anyone may mark a task needs-frontier, and only the operator clears it", () => {
  assert.equal(needsFrontierRefusal({ kind: "block" }, false, true), null);
  assert.equal(needsFrontierRefusal({ kind: "operator" }, true, false), null);
  assert.match(needsFrontierRefusal({ kind: "block" }, true, false) ?? "", /Only the operator/);
  assert.match(needsFrontierRefusal({ kind: "run", runId: "r" }, true, false) ?? "", /Only the operator/);
});

test("a brief may name an operator-only task as context and never as work", () => {
  const RESERVED = "c0ffee00-1111-4222-8333-444455556666";
  const board = new Map([
    ...BRIEFED,
    [RESERVED, { title: "Notarise the macOS installer by hand", status: "open" as const, operatorOnly: true, needsFrontier: false, claimedByOperator: false }],
  ]);
  const brief = "Build the Linux half. The macOS half is “Notarise the macOS installer by hand”.";

  const asWork = readTaskLinks({ taskIds: [RESERVED] }, brief, board);
  assert.equal(asWork.ok, false);
  const reason = asWork.ok ? "" : asWork.reason;
  assert.match(reason, /operator-only/);
  assert.match(reason, /relatedTaskIds/, "and names the way to say it is context");

  assert.deepEqual(
    readTaskLinks({ relatedTaskIds: [RESERVED] }, brief, board),
    { ok: true, taskIds: [] },
  );
  // The mention rule is not loosened for it: named and in neither list is
  // still the silent bundle that rule exists for.
  assert.equal(readTaskLinks({}, brief, board).ok, false);
});

/* ------------------------------------------------------------------ */
/* Releasing a task: the move, the reason and the flag, together       */
/* ------------------------------------------------------------------ */

/** A task claimed by `runId`, filed through the real door. */
function claimedBy(runId: string, over: Record<string, unknown> = {}): Task {
  const task = file(over);
  const claimed = updateTask(task.id, { status: "claimed" }, { kind: "run", runId });
  if (!claimed.ok) throw new Error(`fixture claim refused: ${claimed.error}`);
  return claimed.task;
}

test("the holder releases: the task is open, unclaimed, and carries the reason", () => {
  const task = claimedBy(HOLDER);
  const released = releaseTask(task.id, HOLDER, {
    reason: "  The build needs Xcode and this container is Linux arm64.  ",
    operatorOnly: false,
  });
  assert.equal(released.ok, true, released.ok ? "" : released.error);

  const row = getTask(task.id)!;
  assert.equal(row.status, "open");
  assert.equal(row.claimedByRunId, null);
  assert.equal(row.operatorOnly, false, "a plain release leaves the flag alone");

  const thread = listTaskComments(task.id, 10).comments;
  assert.equal(thread.length, 1);
  assert.equal(thread[0].author, "run");
  assert.equal(thread[0].authorRunId, HOLDER, "signed by the run that let it go");
  assert.match(thread[0].body, /Released/);
  assert.match(thread[0].body, /needs Xcode and this container is Linux arm64\.$/);

  // Released means released: the run no longer holds it and cannot close it.
  assert.equal(
    updateTask(task.id, { status: "done" }, { kind: "run", runId: HOLDER }).ok,
    false,
  );
});

test("a release asked for operator-only marks the task, and no run claims it after", () => {
  const task = claimedBy(HOLDER);
  const released = releaseTask(task.id, HOLDER, {
    reason: "Needs a signed-in Apple ID on a Mac.",
    operatorOnly: true,
  });
  assert.equal(released.ok, true, released.ok ? "" : released.error);
  assert.equal(getTask(task.id)?.operatorOnly, true);
  assert.match(listTaskComments(task.id, 10).comments[0].body, /operator-only/);

  const again = updateTask(task.id, { status: "claimed" }, { kind: "run", runId: STRANGER });
  assert.equal(again.ok, false);
});

// A needs-frontier release that wrote no flag is a plain release, and the next
// local run is started on the same wall with nothing saying it was hit.
test("a release asked for needs-frontier marks that lane and leaves operator-only alone", () => {
  const task = claimedBy(HOLDER);
  const released = releaseTask(task.id, HOLDER, {
    reason: "Three fix rounds failed on the same generic constraint.",
    operatorOnly: false,
    needsFrontier: true,
  });
  assert.equal(released.ok, true, released.ok ? "" : released.error);

  const row = getTask(task.id)!;
  assert.equal(row.status, "open");
  assert.equal(row.needsFrontier, true);
  assert.equal(row.operatorOnly, false, "a Claude run may still take it");
  assert.match(listTaskComments(task.id, 10).comments[0].body, /^Released and marked needs-frontier/);
});

test("a refused release writes nothing: a stranger, no reason, or a task nobody holds", () => {
  const task = claimedBy(HOLDER);
  const unchanged = () => {
    const row = getTask(task.id)!;
    assert.equal(row.status, "claimed");
    assert.equal(row.claimedByRunId, HOLDER);
    assert.equal(row.operatorOnly, false);
    assert.equal(listTaskComments(task.id, 10).total, 0);
  };

  const byStranger = releaseTask(task.id, STRANGER, { reason: "not mine", operatorOnly: true });
  assert.equal(byStranger.ok, false);
  assert.match(byStranger.ok ? "" : byStranger.error, /cannot release/);
  unchanged();

  for (const reason of ["", "   \n  "]) {
    const empty = releaseTask(task.id, HOLDER, { reason, operatorOnly: false });
    assert.equal(empty.ok, false);
    assert.match(empty.ok ? "" : empty.error, /reason/);
    unchanged();
  }

  const long = releaseTask(task.id, HOLDER, {
    reason: "x".repeat(MAX_RELEASE_REASON + 1),
    operatorOnly: false,
  });
  assert.equal(long.ok, false);
  unchanged();
  // The longest reason allowed still fits the note it becomes, flag and all.
  const longest = releaseTask(task.id, HOLDER, {
    reason: "x".repeat(MAX_RELEASE_REASON),
    operatorOnly: true,
  });
  assert.equal(longest.ok, true, longest.ok ? "" : longest.error);

  // Open and held by nobody: `open → open` is not a move and the transition
  // rule allows it for anyone, so without this a run could sign a "released"
  // note on any open task on the board.
  const open = file();
  const nobody = releaseTask(open.id, HOLDER, { reason: "never held it", operatorOnly: false });
  assert.equal(nobody.ok, false);
  assert.equal(listTaskComments(open.id, 10).total, 0);

  const missing = releaseTask("no-such-task", HOLDER, { reason: "r", operatorOnly: false });
  assert.equal(!missing.ok && missing.kind, "missing");
});

test("a release whose note cannot be written does not open the task", () => {
  const task = claimedBy(HOLDER);
  // Forced at the store rather than injected, so what is under test is the
  // real function's transaction and not a seam made for the test.
  db().exec(
    `CREATE TRIGGER refuse_task_comments BEFORE INSERT ON task_comments
       BEGIN SELECT RAISE(ABORT, 'forced for the test'); END`,
  );
  try {
    assert.throws(
      () => releaseTask(task.id, HOLDER, { reason: "blocked", operatorOnly: true }),
      /forced for the test/,
    );
  } finally {
    db().exec("DROP TRIGGER refuse_task_comments");
  }

  const row = getTask(task.id)!;
  assert.equal(row.status, "claimed", "the move rolled back with the note");
  assert.equal(row.claimedByRunId, HOLDER);
  assert.equal(row.operatorOnly, false, "and so did the flag");
  assert.equal(listTaskComments(task.id, 10).total, 0);
});

test("a run started for an operator-only task logs the refused claim and carries on", () => {
  const run = seedRun("run-started-for-operator-work");
  const reserved = file({ title: "Plug the device in", operatorOnly: true });
  const ordinary = file({ title: "The part a run can do" });
  recordRunTasks(run, [reserved.id, ordinary.id]);

  assert.doesNotThrow(() => claimTasksForRun(run));

  assert.equal(getTask(reserved.id)?.status, "open");
  assert.equal(getTask(reserved.id)?.claimedByRunId, null);
  assert.equal(getTask(ordinary.id)?.claimedByRunId, run, "the rest are still claimed");

  const lines = (
    db()
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log'")
      .all(run) as Array<{ payload: string }>
  ).map((row) => String(JSON.parse(row.payload).message));
  assert.ok(
    lines.some((line) => /could not claim/.test(line) && /operator-only/.test(line)),
    `the refusal is on the run's log: ${JSON.stringify(lines)}`,
  );
  const status = db().prepare("SELECT status FROM runs WHERE id = ?").get(run) as {
    status: string;
  };
  assert.equal(status.status, "queued", "a refused claim is a log line, never a failure");
});

test("a run picked up again re-claims without reordering the board", () => {
  const run = seedRun("run-picked-up-again");
  const mine = file({ title: "Held by this run" });
  const theirs = claimedBy(STRANGER, { title: "Held by another run" });
  recordRunTasks(run, [mine.id, theirs.id]);
  claimTasksForRun(run);
  assert.equal(getTask(mine.id)?.claimedByRunId, run);
  backdate(mine.id, theirs.id);

  // What a pick-up after a park, a stack wait or a restart does.
  claimTasksForRun(run);

  assert.equal(getTask(mine.id)?.updatedAt, LONG_AGO, "the holder's own re-claim");
  assert.equal(getTask(theirs.id)?.updatedAt, LONG_AGO, "a task this run never claimed");
  assert.equal(getTask(theirs.id)?.claimedByRunId, STRANGER);
});

test("a task the run gave back with release_task stays given back when the run is picked up again", () => {
  const run = seedRun("run-released-its-own-task");
  const task = file({ title: "Released by its own run" });
  recordRunTasks(run, [task.id]);
  claimTasksForRun(run); // the run's first start
  assert.equal(getTask(task.id)?.claimedByRunId, run);
  const released = releaseTask(task.id, run, {
    reason: "I cannot finish this: no credentials.",
    operatorOnly: false,
  });
  assert.ok(released.ok, JSON.stringify(released));

  // What a pick-up after a park, a stack wait or a restart does.
  claimTasksForRun(run);

  const row = getTask(task.id)!;
  assert.equal(row.status, "open", "the run re-claimed the task it released");
  assert.equal(row.claimedByRunId, null);
});

test("a claim the operator released stays released when the run is picked up again", () => {
  const run = seedRun("run-the-operator-released");
  const task = file({ title: "Released by the operator" });
  recordRunTasks(run, [task.id]);
  claimTasksForRun(run);
  assert.ok(updateTask(task.id, { status: "open" }, { kind: "operator" }).ok);

  claimTasksForRun(run);

  const row = getTask(task.id)!;
  assert.equal(row.status, "open", "the run re-claimed the task the operator took back");
  assert.equal(row.claimedByRunId, null);
});

/**
 * Last in the file, because it reopens the database: a boot against a `tasks`
 * table from before the column is what an existing install does once, and the
 * rows it already holds must come back as agent work rather than refuse to
 * read or read as something nobody filed.
 */
test("an install from before the flag reads every old row as agent work", () => {
  const before = file({ title: "filed before the upgrade" });
  db().exec("ALTER TABLE tasks DROP COLUMN operator_only");
  db()
    .prepare(
      `INSERT INTO tasks (id, title, body, status, priority, origin, created_at, updated_at)
       VALUES ('pre-flag-row', 'written by the old build', 'b', 'open', 'normal',
               'operator', 1, 1)`,
    )
    .run();

  const g = globalThis as { __ufDb?: { close(): void } };
  g.__ufDb?.close();
  delete g.__ufDb;

  assert.equal(getTask("pre-flag-row")?.operatorOnly, false);
  assert.equal(getTask(before.id)?.operatorOnly, false);
  // And the column is back as the new build writes it, not merely readable.
  const marked = updateTask("pre-flag-row", { operatorOnly: true }, { kind: "operator" });
  assert.equal(marked.ok && marked.task.operatorOnly, true);
});

/* ------------------------------------------------------------------ */
/* runGaveTasksBack: the record the cycle ladder reads                 */
/* ------------------------------------------------------------------ */

// A run that gave its only task back and said neither token was continued to
// the cycle cap; the orchestrator reads this and nothing the agent said.
test("runGaveTasksBack: true only when the run released and holds nothing it was started for", () => {
  const give = (run: string, task: Task) =>
    assert.equal(releaseTask(task.id, run, { reason: "blocked", operatorOnly: false }).ok, true);

  // One linked task, released by the run.
  const alone = seedRun(randomUUID());
  const only = claimedBy(alone);
  recordRunTasks(alone, [only.id]);
  assert.equal(runGaveTasksBack(alone), false, "still held");
  give(alone, only);
  assert.equal(runGaveTasksBack(alone), true);

  // A second linked task still held: not everything was given back.
  const two = seedRun(randomUUID());
  const first = claimedBy(two);
  const second = claimedBy(two);
  recordRunTasks(two, [first.id, second.id]);
  give(two, first);
  assert.equal(runGaveTasksBack(two), false);

  // A completed task is still held by the run that finished it.
  const mixed = seedRun(randomUUID());
  const finished = claimedBy(mixed);
  const gaveBack = claimedBy(mixed);
  recordRunTasks(mixed, [finished.id, gaveBack.id]);
  assert.equal(updateTask(finished.id, { status: "done" }, { kind: "run", runId: mixed }).ok, true);
  give(mixed, gaveBack);
  assert.equal(runGaveTasksBack(mixed), false);

  // The operator's release of a task from the run is not the run's own.
  const byOperator = seedRun(randomUUID());
  const taken = claimedBy(byOperator);
  recordRunTasks(byOperator, [taken.id]);
  assert.equal(updateTask(taken.id, { status: "open" }, { kind: "operator" }).ok, true);
  assert.equal(
    addTaskComment(taken.id, { body: "Released by me." }, { kind: "operator" }).ok,
    true,
  );
  assert.equal(runGaveTasksBack(byOperator), false);

  // Linked to nothing: a run that never came off a task.
  const unlinked = seedRun(randomUUID());
  assert.equal(runGaveTasksBack(unlinked), false);
});

// A pick-up keeps the run id, its links and its notes, so a release from the
// segment before it must not end the picked-up run at its first empty cycle.
test("runGaveTasksBack: a release from before a pick-up does not count until the run releases again", () => {
  const run = seedRun(randomUUID());
  const task = claimedBy(run);
  recordRunTasks(run, [task.id]);
  assert.equal(releaseTask(task.id, run, { reason: "blocked", operatorOnly: false }).ok, true);
  assert.equal(runGaveTasksBack(run), true, "released in this segment");

  // The run ended, and a person picked it up: reopenRun stamps reopened_at and
  // clears started_at, and the operator's follow-up is about other work.
  const later = Date.now() + 10_000;
  db().prepare("UPDATE runs SET reopened_at = ?, started_at = NULL WHERE id = ?").run(later, run);
  assert.equal(runGaveTasksBack(run), false, "the release belongs to the segment before");

  // The new segment starts, and the task is claimed and released once more.
  db().prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(later + 1_000, run);
  assert.equal(runGaveTasksBack(run), false, "started again, nothing released yet");
  assert.equal(updateTask(task.id, { status: "claimed" }, { kind: "run", runId: run }).ok, true);
  const again = releaseTask(task.id, run, { reason: "blocked again", operatorOnly: false });
  assert.equal(again.ok, true);
  db().prepare("UPDATE task_comments SET created_at = ? WHERE id = ?").run(
    later + 2_000,
    again.ok ? again.comment.id : "",
  );
  assert.equal(runGaveTasksBack(run), true);
});
