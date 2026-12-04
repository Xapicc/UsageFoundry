import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * Whether the work cycle Second Guessing buys is actually run.
 *
 * `shouldSecondGuess` and `nextPrompt` are pure and each rung of the ladder has
 * a case beside it, but every one of those says what the rule *decides*. None of
 * them can say what the loop then *does* with the decision, and the loop is
 * where this feature's failure modes live: the grant has to widen the cap that
 * the pre-cycle guard reads on the next pass or the cycle it paid for never
 * spawns; the prompt has to be written to the row beside the flag or it exists
 * only in the frame that a park discards; and the ending has to say a look
 * happened only when one did. All three fail silently — nothing throws, the run
 * looks right, and a feature that quietly never fires is indistinguishable from
 * one that was switched off.
 *
 * What stands in for what, and why the line is drawn there:
 *
 * - **The child is a fake**, `shutdown.test.ts`'s device: `child_process.spawn`
 *   is replaced on the module object `orchestrator.ts` calls it through, for
 *   `CLAUDE_BIN` only. `CLAUDE_BIN` stays a path that does not exist, so a
 *   regression that reached a real spawn is a failed test rather than a billed
 *   one. The argv each spawn is handed is kept, because which prompt a cycle is
 *   sent is the whole of what "the grant works" means and the row cannot show
 *   it.
 * - **The settings are the real ones**, with only the switch under test turned
 *   on. `prepareSegment` reads `getSettings()` per segment, so the store this
 *   file owns is enough; nothing about the ladder is faked.
 * - **The validator is left real.** No task is ever claimed here, so
 *   `validationAtBoundary` answers `not-finished` for nobody and `heldBack` is
 *   null on every boundary. Stubbing it would buy nothing and would put a fake
 *   between the loop and the one other grant that widens the same cap.
 * - **A guard that ends the run between the grant and the cycle it pays for is
 *   driven, and a real interrupt inside that window is not.** `runs.second_guess_prompt`
 *   exists for that one window and these cases pin both of its ends: the
 *   spending limit stops a run with the prompt owed, and `reopenRun` picks it
 *   back up with a note, which is the shape that rebuilds the loop's state from
 *   the row and is where a look used to be spent on a cycle that never carried
 *   it. A *park* — the other way into that window — cannot be scripted from
 *   here: `decideCycleOutcome` reads the interrupt map before the boundary, so
 *   a cut scripted by the fake child parks the run *before* the grant
 *   (`parksAndRefunds.test.ts`'s device), and a real park needs the 5-hour
 *   window over its guard, which needs a transcript reading and a ceiling this
 *   file does not have. Writing one from inside the boundary's own await would
 *   produce a state the loop cannot reach: the live watch is gone by then,
 *   which is why that comment says a guard cannot be written there.
 *
 * Its own file with the environment set before anything is required, because
 * `config.ts` fixes `DATA_DIR` and `CLAUDE_HOME` at module load and this runs
 * whole run loops against a database no other case shares.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-second-guess-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });
fs.mkdirSync(path.join(tmp, "workspace", "project"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// Pinned rather than left to fall back to CLAUDE_HOME: the pre-cycle guard
// reaches `planUsage()`, which sends a request when it finds an OAuth token.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "run against the real database",
);

const { createRun, getRun, reopenRun } = require("./orchestrator") as typeof import("./orchestrator");
const { saveSettings } = require("./settings") as typeof import("./settings");

/**
 * A prompt of its own rather than the shipped default, so a cycle carrying it
 * cannot be mistaken for one carrying something else — `nextPrompt`'s
 * continuation and pushback branches are both plausible text and neither is
 * this.
 */
const SECOND_GUESS_PROMPT = "Look your own work over once more before you finish.";

saveSettings({ secondGuessClaude: true, secondGuessPrompt: SECOND_GUESS_PROMPT });

/** What each work cycle's agent says last, one entry per spawn, in order. */
let replies: string[] = [];
/** What each cycle was spawned with, one argv per spawn, in order. */
let prompts: string[] = [];
/** What each cycle reports as its cost, one entry per spawn; 0 when short. */
let costs: number[] = [];
/**
 * The conversation the fake child claims, `null` for no session at all.
 *
 * Named by a case rather than by all of them, because a run with no session
 * takes `nextPrompt`'s `sessionId === null` branch, which joins every message
 * into the one argument: the note and the second guess travel together there
 * and nothing is ever outranked. The ordering that can lose an owed look lives
 * on the resume branch alone, so only a case that is about it needs one.
 */
let sessionId: string | null = null;
let spawned = 0;

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as typeof import("node:child_process").spawn;

childProcess.spawn = (command: string, ...rest: unknown[]) => {
  if (command !== config.CLAUDE_BIN) {
    return (realSpawn as (...a: unknown[]) => unknown)(command, ...rest);
  }
  spawned += 1;
  const reply = replies.shift() ?? "Still working.";
  const cost = costs.shift() ?? 0;
  // `buildArgs` pushes the prompt last, after `--`, so the final argv element
  // is the whole of what the agent was told.
  const argv = rest[0] as string[];
  prompts.push(argv[argv.length - 1]);

  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    // No pid, so `signalTree` never reaches `process.kill(-pid)`.
    pid: undefined as number | undefined,
    kill() {
      return true;
    },
  });
  // After `runIteration` has attached its listeners, which it does once
  // `spawn` has returned.
  setImmediate(() => {
    stdout.write(
      `${JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: reply,
        total_cost_usd: cost,
        ...(sessionId === null ? {} : { session_id: sessionId }),
      })}\n`,
    );
    stdout.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Wait for a run's loop to settle it, however it ends. */
async function settled(id: string): Promise<NonNullable<ReturnType<typeof getRun>>> {
  for (let i = 0; i < 500; i++) {
    const row = getRun(id);
    if (row && row.status !== "queued" && row.status !== "running") return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} never settled; it is ${getRun(id)?.status}`);
}

/** Start a run the way the form does and wait for its loop to settle it. */
async function settle(
  budget: Record<string, unknown>,
  cycleCosts: number[] = [],
): Promise<NonNullable<ReturnType<typeof getRun>>> {
  const run = createRun({
    folder: "project",
    mountId: null,
    prompt: "finish the task",
    budget,
    origin: "form",
  });
  costs = [...cycleCosts];
  return settled(run.id);
}

describe("the work cycle Second Guessing buys", () => {
  it("is spawned, and the run ends on that cycle's own outcome", async () => {
    spawned = 0;
    prompts = [];
    replies = ["DONE", "DONE"];

    // Capped at one: the cycle the boundary buys is past a limit the operator
    // typed, and a pre-cycle guard reading the unwidened cap would end the run
    // before it started — the grant spent on the row and nothing to show for it.
    const row = await settle({ maxIterations: 1 });

    assert.equal(
      spawned,
      2,
      "the pre-cycle guard read the unwidened cap and ended the run before the " +
        "cycle Second Guessing had just paid for could start",
    );
    assert.equal(row.iterations, 2);
    assert.equal(row.second_guess, 1, "the grant is recorded on the row");
    assert.equal(row.second_guess_prompt, null, "and delivered, so nothing is owed");
    assert.equal(row.status, "completed");
    assert.equal(
      row.stop_reason,
      "Agent reported the task complete. This run was given one extra work " +
        "cycle to look its own work over after the agent reported the task " +
        "complete (Second Guessing).",
      "the run must end on what the granted cycle did, and say which app widened its cap",
    );
    assert.equal(row.ending_code, "done");
  });

  it("sends the granted cycle the second-guess prompt and no other cycle it", async () => {
    spawned = 0;
    prompts = [];
    replies = ["DONE", "Still working."];

    const row = await settle({ maxIterations: 1 });

    assert.equal(spawned, 2);
    assert.equal(row.status, "completed");
    assert.ok(
      !prompts[0].includes(SECOND_GUESS_PROMPT),
      "the first cycle was told to look its work over before it had said anything to look over",
    );
    assert.ok(
      prompts[1].includes(SECOND_GUESS_PROMPT),
      `the granted cycle was not sent the second-guess prompt; it was sent: ${prompts[1]}`,
    );
  });

  it("buys one look per run, however many times the agent says DONE", async () => {
    spawned = 0;
    prompts = [];
    replies = ["DONE", "DONE", "Still working."];

    // A cap of five rather than one, so the run stops because the second look
    // was refused and not because it ran out of cycles.
    const row = await settle({ maxIterations: 5 });

    assert.equal(spawned, 2, "a second DONE bought a second look");
    assert.equal(row.second_guess, 1);
    assert.equal(row.status, "completed");
    assert.equal(
      row.stop_reason,
      "Agent reported the task complete. This run was given one extra work " +
        "cycle to look its own work over after the agent reported the task " +
        "complete (Second Guessing).",
    );
  });

  it("ends at the widened cap, and says where the extra cycle came from", async () => {
    spawned = 0;
    prompts = [];
    replies = ["DONE", "Still working."];

    const row = await settle({ maxIterations: 1 });

    assert.equal(spawned, 2);
    assert.equal(row.ending_code, "cycle_cap");
    assert.match(
      row.stop_reason ?? "",
      /Used all 2 work cycles .* the 1 it was given and 1 more granted to it past that limit/,
    );
    // `cycleCapReason` is handed the sum of both grants and names neither; the
    // sentence `closeRun` appends is what says which door opened it. Attributing
    // the grant to a check on the task would be a claim about a check that never
    // ran, contradicted by the line beneath it.
    assert.ok(
      !(row.stop_reason ?? "").includes("check on its task"),
      `the stop reason blamed a task check: ${row.stop_reason}`,
    );
    assert.match(row.stop_reason ?? "", /Second Guessing/);
  });

  it("carries an owed look on the cycle after a pick-up with a note", async () => {
    spawned = 0;
    prompts = [];
    // Cycle one says DONE and is stopped by the spending limit before the cycle
    // the grant bought opens; the pick-up below then resumes the conversation
    // that grant was made in, and a resumed conversation is sent the
    // operator's note alone.
    replies = ["DONE", "Still working.", "DONE"];
    sessionId = "fake-session";
    // Named in the projects tree, so the first cycle of the new segment reads
    // it as present. Absent, `rescanSession` clears the session and the run
    // restarts through `nextPrompt`'s join instead — where the note and the
    // owed look travel together and nothing is outranked.
    fs.writeFileSync(path.join(tmp, "claude", "projects", `${sessionId}.jsonl`), "");

    try {
      const stopped = await settle({ maxIterations: 1, maxRunCostUSD: 1 }, [5]);
      assert.equal(stopped.status, "stopped");
      assert.equal(
        stopped.second_guess_prompt,
        SECOND_GUESS_PROMPT,
        "precondition: the look is owed on the row",
      );
      assert.equal(
        stopped.session_id,
        "fake-session",
        "precondition: the run is resumable, so the pick-up resumes rather than restarting",
      );

      const reopened = reopenRun(stopped.id, { maxIterations: 5, maxRunCostUSD: 100 }, "carry on");
      assert.equal(reopened.ok, true, JSON.stringify(reopened));
      const note = getRun(stopped.id)!.follow_up!;
      assert.ok(note.includes("carry on"), `the note did not reach the row: ${note}`);

      const row = await settled(stopped.id);
      assert.equal(spawned, 3, `the run spawned ${spawned} cycles`);
      assert.equal(
        prompts[1],
        note,
        "the pick-up's cycle was sent something other than the operator's own words",
      );
      assert.ok(
        !prompts[1].includes(SECOND_GUESS_PROMPT),
        `the note's cycle spent the owed look instead of carrying it: ${prompts[1]}`,
      );
      assert.ok(
        prompts[2].includes(SECOND_GUESS_PROMPT),
        `the owed look was dropped rather than carried on the next cycle; the ` +
          `cycles were: ${prompts.join(" | ")}`,
      );
      assert.equal(
        row.second_guess_prompt,
        null,
        "the look is spent once the cycle that carries it opens",
      );
      assert.match(
        row.stop_reason ?? "",
        /Second Guessing/,
        "the ending has to say a look ran, because by the end one did",
      );
    } finally {
      sessionId = null;
    }
  });

  it("says nothing about a look it never gave", async () => {
    // The review's shape: the boundary grants the cycle, and a guard then ends
    // the run before that cycle opens. The ending reads the flag written at the
    // grant rather than the one written when the cycle is charged, and tells the
    // operator a look happened on a run that never had one.
    spawned = 0;
    prompts = [];
    replies = ["DONE"];

    // Cycle one spends past the run's own limit, so the pre-cycle guard on the
    // next pass refuses it. The grant is already on the row by then.
    const row = await settle({ maxIterations: 1, maxRunCostUSD: 1 }, [5]);

    assert.equal(spawned, 1, "the granted cycle spawned anyway");
    assert.equal(row.status, "stopped");
    assert.equal(row.second_guess, 1, "the grant was written before the guard read");
    assert.equal(
      row.second_guess_prompt,
      SECOND_GUESS_PROMPT,
      "and is still owed: the cycle it pays for never opened, so the row must " +
        "still carry it rather than the loop's frame having dropped it",
    );
    assert.match(row.stop_reason ?? "", /spending limit/);
    assert.ok(
      !(row.stop_reason ?? "").includes("Second Guessing"),
      `the ending claimed a work cycle that never ran: ${row.stop_reason}`,
    );
  });
});
