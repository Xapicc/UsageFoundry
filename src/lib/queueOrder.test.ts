import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * The order the queue is considered in, and the number each queued run is
 * shown for it.
 *
 * Its failure mode is the quiet one: a comparator that ignored `priority`
 * behaves identically to a working one on every install where nobody has set
 * one, which is every install today. So the first case here is the one that
 * would catch that, and the last is the one that would catch the opposite
 * mistake — a priority sort that quietly stopped being stable and started
 * reordering runs an operator never touched.
 *
 * The last describe opens a database, because `queuePosition` and
 * `queuePositions` count over `activeRuns()` and a folder-overlap test, and
 * the half that was wrong once was exactly that: the walk ordered by
 * `queueCompare` while the number a page showed still counted `created_at`
 * alone. For the reason every file in this class states, the environment is
 * named before the module loads, and the value comes through `require`.
 */

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-queue-order-")));
const workspace = path.join(root, "ws");
fs.mkdirSync(path.join(workspace, "a", "b"), { recursive: true });
fs.mkdirSync(path.join(workspace, "c"), { recursive: true });
fs.mkdirSync(path.join(workspace, "d"), { recursive: true });

process.env.WORKSPACE_ROOT = workspace;
process.env.WORKSPACE_ROOTS = `Scratch=${workspace}`;
process.env.DATA_DIR = path.join(root, "data");
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.CLAUDE_BIN = path.join(root, "no-such-claude");
process.env.CODEX_BIN = path.join(root, "no-such-codex");
process.env.CODEX_HOME = path.join(root, "codex");
process.env.GOPATH = path.join(root, "gopath");
delete process.env.XDG_CACHE_HOME;
process.env.TMPDIR = path.join(root, "tmp");
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

// `require`, not `import`: imports are hoisted above the environment setup
// above, and the module reads WORKSPACE_ROOTS and DATA_DIR once at load.
const orch = require("./orchestrator") as typeof import("./orchestrator");
const dbMod = require("./db") as typeof import("./db");
const { queueCompare, queueOrder } = orch;

before(async () => {
  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
});

after(() => {
  for (const key of [
    "WORKSPACE_ROOT",
    "WORKSPACE_ROOTS",
    "DATA_DIR",
    "CLAUDE_HOME",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_BIN",
    "CODEX_BIN",
    "CODEX_HOME",
    "GOPATH",
    "TMPDIR",
  ]) {
    delete process.env[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const at = (created_at: number, priority = 0, id = String(created_at), seq = created_at) =>
  ({ id, created_at, priority, seq });

describe("queueOrder puts priority first and keeps age as the tie-break", () => {
  it("promotes a higher priority ahead of an older run", () => {
    const order = queueOrder([at(100, 0, "old"), at(200, 5, "urgent")]);
    assert.deepEqual(order.map((r) => r.id), ["urgent", "old"]);
  });

  it("leaves an untouched queue in exactly arrival order", () => {
    // The property that makes this safe to ship: with no priority set anywhere,
    // the queue behaves precisely as it did before the column existed.
    const arrival = [at(1), at(2), at(3), at(4)];
    assert.deepEqual(
      queueOrder(arrival).map((r) => r.id),
      arrival.map((r) => r.id),
    );
  });

  it("orders equal priorities by age, oldest first", () => {
    const order = queueOrder([at(300, 7, "c"), at(100, 7, "a"), at(200, 7, "b")]);
    assert.deepEqual(order.map((r) => r.id), ["a", "b", "c"]);
  });

  it("treats a missing or null priority as 0 rather than as last", () => {
    // Rows written before the column existed read back as 0 through the
    // DEFAULT, but a null arriving from anywhere else must not sink a run to
    // the bottom of a queue silently.
    const order = queueOrder([
      { id: "null", created_at: 100, priority: null, seq: 1 },
      { id: "zero", created_at: 200, priority: 0, seq: 2 },
      { id: "neg", created_at: 50, priority: -1, seq: 3 },
    ]);
    assert.deepEqual(order.map((r) => r.id), ["null", "zero", "neg"]);
  });

  it("does not mutate the array it was given", () => {
    const runs = [at(200, 1, "b"), at(100, 9, "a")];
    const before = runs.map((r) => r.id);
    queueOrder(runs);
    assert.deepEqual(runs.map((r) => r.id), before);
  });
});

/**
 * The shown position and the promoted order, which must be one answer.
 *
 * `queueOrder` arrived described as "the single definition of what runs next",
 * and `queuePosition` — the only place that order is ever rendered — kept
 * counting `created_at` alone. The result was a lever whose readout did not
 * move: raise a run to the front, watch it start first, and the page still says
 * it is queued behind three others. Silent in the way this file exists for,
 * because on an install where nobody sets a priority the two agree exactly.
 *
 * `queueCompare` is asserted rather than `queuePosition` itself in the pure
 * half: the position counts over `activeRuns()` and a folder-overlap test,
 * both of which need a database, and neither is the half that was wrong — the
 * last describe of this file is where the database-bound half is asserted.
 */
describe("queueCompare is the one order both the queue and its readout use", () => {
  it("counts a higher-priority run as ahead of an older one", () => {
    // Negative means "considered first". The newer run wins on its lever, so a
    // position counting `queueCompare(other, self) < 0` counts it as ahead.
    assert.ok(queueCompare(at(200, 5), at(100, 0)) < 0);
    assert.ok(queueCompare(at(100, 0), at(200, 5)) > 0);
  });

  it("falls back to age when priorities match, which is every install today", () => {
    assert.ok(queueCompare(at(100), at(200)) < 0);
    assert.ok(queueCompare(at(200), at(100)) > 0);
  });

  it("breaks a same-millisecond pair on write order, as the queue band's SQL does", () => {
    // A fan-out's runs share a `created_at`. This answered 0 for them, so the
    // walk kept whatever order `activeRuns` returned while the band sorted on
    // `id`, and `queuePosition` counted each of the pair as ahead of the other.
    assert.ok(queueCompare(at(100, 0, "first", 1), at(100, 0, "second", 2)) < 0);
    assert.ok(queueCompare(at(100, 0, "second", 2), at(100, 0, "first", 1)) > 0);
    // Handed in backwards, as a plan that sought another index could return
    // them: the walk's order is the rows' own, not the input's.
    const batch = [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => at(100, 0, `w${seq}`, seq));
    assert.deepEqual(
      queueOrder([...batch].reverse()).map((r) => r.id),
      batch.map((r) => r.id),
    );
  });

  it("orders by the same rule queueOrder sorts by", () => {
    const runs = [at(100, 0, "old"), at(300, 9, "urgent"), at(200, 0, "mid")];
    const sorted = queueOrder(runs).map((r) => r.id);
    const byCompare = [...runs].sort(queueCompare).map((r) => r.id);
    assert.deepEqual(sorted, byCompare);
    assert.deepEqual(sorted, ["urgent", "old", "mid"]);
  });
});

/**
 * The number a page shows, batch and single-row, over one read of the queue.
 *
 * The fixture holds the five shapes that change what a position counts, each
 * in its own folder under one mount: two that overlap by containment (`a`
 * holds `a/b`), two that do not (`c` and `d`), three priorities, three rows
 * sharing one `created_at`, and a run that is *running* in `a` rather than
 * queued. The expected numbers below are worked from the definition — queued
 * runs only, ahead in `queueCompare` order, overlapping the run's folder — so
 * a batch that re-derives them any other way fails the same case the one-row
 * reader would.
 */
describe("queuePositions is queuePosition for every queued run, over one read", () => {
  const T = 1_700_000_000_000;

  function seed(): void {
    dbMod.db().prepare("DELETE FROM runs").run();
    const folders = {
      a: path.join(workspace, "a"),
      "a/b": path.join(workspace, "a", "b"),
      c: path.join(workspace, "c"),
      d: path.join(workspace, "d"),
    } as const;
    // In write order, so the rowids — `queueCompare`'s tie-break on a shared
    // millisecond — are the order named here.
    const seedRun = (
      id: string,
      folder: keyof typeof folders,
      status: "queued" | "running",
      createdAt: number,
      priority = 0,
    ) =>
      dbMod
        .db()
        .prepare(
          "INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, created_at, queued_at, priority)" +
            " VALUES (?, ?, 'do the thing', ?, '{}', 1, ?, ?, ?)",
        )
        .run(
          id,
          folders[folder],
          status,
          createdAt,
          status === "queued" ? createdAt : null,
          priority,
        );

    seedRun("r-occupant", "a", "running", T - 1000);
    seedRun("q-one", "a", "queued", T);
    seedRun("q-sub", "a/b", "queued", T);
    seedRun("q-urgent", "c", "queued", T + 50, 5);
    seedRun("q-old", "c", "queued", T - 50);
    seedRun("q-aside", "d", "queued", T);
    seedRun("q-raised", "a", "queued", T - 10, 2);
  }

  const queuedIds = (): string[] =>
    (dbMod.db().prepare("SELECT id FROM runs WHERE status = 'queued' ORDER BY id").all() as {
      id: string;
    }[]).map((r) => r.id);

  before(seed);

  it("gives every queued run the number its one-row caller gets", () => {
    const queued = queuedIds();
    assert.equal(queued.length, 6, "the fixture's six queued runs have to be read back");
    const batch = orch.queuePositions();
    for (const id of queued) {
      assert.equal(
        batch.get(id),
        orch.queuePosition(id),
        `queuePositions and queuePosition disagree for ${id}`,
      );
    }
  });

  it("names every queued run, and no run that is not queued", () => {
    assert.deepEqual([...orch.queuePositions().keys()].sort(), [...queuedIds()].sort());
  });

  it("counts only the runs queued ahead of it for its folder", () => {
    const batch = orch.queuePositions();
    const positions = new Map(queuedIds().map((id) => [id, batch.get(id) ?? -1]));
    assert.deepEqual(
      positions,
      new Map([
        // `q-raised` (priority 2) is ahead and in `a`; the running occupant of
        // `a` counts for none of them, and `d` overlaps nothing.
        ["q-one", 1],
        // The contained pair: `q-raised`, and `q-one` — ahead on the rowid
        // tie over the shared millisecond.
        ["q-sub", 2],
        // Priority 5, ahead of everything, and nobody is ahead of it.
        ["q-urgent", 0],
        // `q-urgent` is ahead in the same folder; `q-raised` is ahead but in `a`.
        ["q-old", 1],
        // Ahead of it, none of them in `d`.
        ["q-aside", 0],
        // `q-urgent` is ahead but in `c`.
        ["q-raised", 0],
      ]),
    );
  });
});

/**
 * A review fix round queues ahead of the form runs that were waiting before it
 * was written, under a cap that holds them all. Priority reorders waiting runs
 * only; `createRun` storing it is asserted in `runWriteOrder.test.ts`.
 */
describe("a review fix round is promoted ahead of older form runs", () => {
  it("takes the one free slot at REVIEW_FIX_PRIORITY though it was created last", () => {
    type Row = import("./orchestrator").ActiveRunRow;
    const dir = (name: string) => path.join(workspace, name);
    const queued = (id: string, folder: string, created_at: number, priority: number) =>
      ({ id, seq: created_at, status: "queued", folder, work_dir: folder, created_at, priority }) as Row;
    const runs = [
      queued("form-1", dir("a"), 1, 0),
      queued("form-2", dir("c"), 2, 0),
      queued("form-3", dir("d"), 3, 0),
      queued("fix", dir("a/b"), 4, orch.REVIEW_FIX_PRIORITY),
    ];
    // Cap of one, nothing running: exactly one run is promoted.
    const { promote } = orch.walkQueue(queueOrder(runs) as Row[], 1);
    assert.deepEqual(promote, ["fix"]);
  });
});
