import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";

/**
 * What a review that died without a `result` object says about why, which is the
 * last three lines of its stderr (`parseReviewOutput`).
 *
 * The handler used to keep each chunk from its *start*, up to 4 KB, with no
 * bound on the whole — the defect `chat.ts` carried and L42 named beside it.
 * Both halves are silent and expensive: a reason printed at the end of a chunk
 * longer than 4 KB is cut off, so the row error quotes the start of the chunk
 * instead of what killed the child, and a reviewer that warns for the whole of
 * a run leaves an error as long as everything it said, on a row the run page
 * reads. Nothing throws and every pure test stays green.
 *
 * Driven through `startAssist` with a stand-in child rather than at
 * `parseReviewOutput`, which is pure and pinned in `review.test.ts`: the buffer
 * is filled before the exit is read, so a test of the parser alone cannot see
 * which end of a chunk was kept.
 *
 * Its own file, with `DATA_DIR` named before the first import, for
 * `loopMergeOwnership.test.ts`'s reason.
 */

let review: typeof import("./review");
let orchestrator: typeof import("./orchestrator");
let database: typeof import("./db");
let root: string;
// Imported here rather than at the top of the file: `cycleInvocation` reaches
// `config`, and a `config` loaded before `DATA_DIR` is named below is the real
// database.
let stderrTailLimit: number;

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-review-stderr-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, "workspace");
  process.env.WORKSPACE_ROOTS = "";
  // Nothing here reaches a real spawn, and the fake `claude` below never reads
  // it. A missing one is what makes a regression that got that far a failed
  // test rather than a billed one.
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );

  database = await import("./db");
  stderrTailLimit = (await import("./cycleInvocation")).STDERR_TAIL_LIMIT;
  review = await import("./review");
  orchestrator = await import("./orchestrator");
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function runRow(): string {
  const runId = `run-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  database
    .db()
    .prepare(
      "INSERT INTO runs (id, folder, prompt, status, budget, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(runId, root, "work", "running", "{}", Date.now());
  return runId;
}

/**
 * `review.ts` calls `spawn` through the module object under the test build's
 * CommonJS emit, so replacing it is what the case below gets — the device
 * `chatTurn.test.ts` uses for the same fault one spawn site over.
 */
const childProcess = require("node:child_process") as Record<string, unknown>;

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (sig: NodeJS.Signals) => boolean;
}

describe("a review that dies saying why on stderr", () => {
  const realSpawn = childProcess.spawn;
  const started: FakeChild[] = [];

  before(() => {
    childProcess.spawn = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      }) as FakeChild;
      started.push(child);
      return child;
    };
  });

  after(() => {
    childProcess.spawn = realSpawn;
    for (const child of started) {
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit("close", 0);
      }
    }
  });

  it("keeps the end of what it said, and only the end", async () => {
    const run = orchestrator.getRun(runRow())!;
    const started_assist = review.startAssist({
      run,
      kind: "review",
      cwd: root,
      permissionMode: "plan",
      prompt: "review this diff",
    });
    assert.ok(
      started_assist.ok,
      `the review did not start: ${started_assist.ok ? "" : started_assist.reason}`,
    );

    // `spawnAssist` reaches `spawn` a microtask after `startAssist` returns.
    const deadline = Date.now() + 5_000;
    while (started.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const child = started[started.length - 1];
    assert.ok(child, "no review child was spawned");

    for (let i = 0; i < 30; i++) child.stderr.write("w".repeat(4_096));
    child.stderr.write(`${"z".repeat(6_000)}\nthe reason it died\n`);
    await new Promise((resolve) => setImmediate(resolve));
    child.exitCode = 1;
    child.emit("close", 1);

    const settled = Date.now() + 5_000;
    while (
      review.getAssist(started_assist.id)?.status === "running" &&
      Date.now() < settled
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const row = review.getAssist(started_assist.id);
    assert.equal(row?.status, "failed", `the review row is still ${row?.status}`);
    const error = row?.error ?? "";

    // Not `assert.match`, whose failure would print the whole error back.
    assert.ok(
      error.endsWith("the reason it died"),
      `the end of the child's stderr was dropped; the error ends "${error.slice(-40)}"`,
    );
    assert.ok(
      error.length <= stderrTailLimit,
      `the row's error is ${error.length} characters of stderr, not its tail`,
    );
  });
});