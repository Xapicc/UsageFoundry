import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
// Erased at compile time, so it cannot load the module before the environment
// below is set — which is the whole reason every other import here is dynamic.
import type { Interrupt } from "./orchestrator";
import { realPause, steppedClock } from "./steppedClockHarness";

/**
 * Covers one thing: that a work cycle whose child stops producing output is
 * ended by this process rather than held until the container is restarted.
 *
 * It earns its place on the same grounds as `chat.ts`'s `settleOnExit` case,
 * and for a stronger version of that reason: the fault *is* the child.
 * `runIteration` registers `exit` and `close` and settles on nothing else, so a
 * `claude` wedged on a socket read leaves its promise pending for the life of
 * the process — every run row, folder claim, checkout slot and concurrency slot
 * it holds with it. A stubbed emitter standing in for the child would pin the
 * wiring to whatever it was written against rather than to what a real process
 * does, so what this drives is a real child that prints nothing and does not
 * exit, and what it asserts is that the promise settles at all.
 *
 * The bound is the test's own `timeout`. Without one the only failure available
 * here is "this test never returns", which is not a failure anything reports.
 *
 * It is its own file for `chatTurn.test.ts`'s reason and one of its own.
 * `DATA_DIR` and `CLAUDE_HOME` are read into `config.ts` at load, so they have
 * to be set before anything requires it — and this is the one file in the suite
 * that points `CLAUDE_BIN` at a binary that exists. That is deliberate, and it
 * is why this cannot be a case in `orchestrator.test.ts`, which pins that
 * variable at a path that does not exist precisely so a regression reaching a
 * spawn is a failed test rather than a billed one. The binary here is
 * `process.execPath` — this same Node, running an inline script — so nothing in
 * this file can reach Anthropic or spend anything.
 *
 * The two pure halves of the same decision — `cycleSilenceMs`, which narrows
 * the configured value, and `interruptOutcome`, which decides what the run ends
 * as — are cases in `orchestrator.test.ts` beside every other pure function,
 * because only the harness is what separates these files.
 */

/** Long enough to be the deadline's decision, short enough to watch. */
const SILENCE_MS = 1_000;

/**
 * For the cases where the deadline is what must end the cycle. Shorter than
 * `SILENCE_MS` because a late child can only make the deadline come sooner
 * there, which the hung case accepts as an ending; the foreground control
 * cannot accept it, since a stub killed before it printed has no delegation
 * on the roster, and runs its deadline on a clock held until one is. The
 * cases that need the cycle to *survive* a deadline keep the longer one,
 * where a slow start is a failure.
 */
const KILLING_DEADLINE_MS = 500;

/**
 * A child that prints nothing and stays alive, with its own way out.
 *
 * The self-exit is a backstop rather than part of the subject: it is far longer
 * than the deadline and than the kill ladder, so a cycle that reaches it has
 * failed the test — the assertion on `exitCode` is what says which of the two
 * ended it — and it is what stops a failing run from leaking a detached process
 * into whatever is running these tests.
 */
const HANGS = ["-e", "setTimeout(() => process.exit(9), 30000)"];

/**
 * A child that keeps printing over a span longer than the deadline, then exits
 * cleanly.
 *
 * The control, and the reason it is half the test: the deadline measures
 * *silence*, so a cycle that is still reporting has to survive one however long
 * it runs. A wall-clock deadline would satisfy every assertion in the first
 * case and kill this one.
 */
const CHATTY = [
  "-e",
  'const t = setInterval(() => process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n"), 100);' +
    // Past `SILENCE_MS` with room to spare, which is all a wall-clock deadline needs to be caught.
    "setTimeout(() => { clearInterval(t); process.exit(0); }, 1600);",
];

let orchestrator: typeof import("./orchestrator");
let db: typeof import("./db");
let config: typeof import("./config");

/** The executable `startRun` resolves before the cycle is charged, as `runIteration` is handed it. */
function launcher(): ReturnType<typeof import("./config").spawnCommand> {
  return config.spawnCommand(orchestrator.selectCycleAdapter(null).bin, []);
}
let root: string;
let workspace: string;
let seq = 0;

/** A row for the events to hang off — `run_events.run_id` has a foreign key. */
function insertRun(): string {
  const id = `deadline-${++seq}`;
  db.db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                         iterations, created_at)
       VALUES (?, ?, 'hang', 'running', '{"maxIterations":1}', 1, 0, ?)`,
    )
    .run(id, workspace, Date.now() + seq);
  return id;
}

/**
 * What the cycle recorded about why it is stopping.
 *
 * Read off the singleton because the interrupt is normally consumed by
 * `startRun`'s own post-cycle checkpoint, and this drives one cycle rather than
 * a whole run. It is the same map that checkpoint reads.
 */
function recordedInterrupt(id: string): Interrupt | undefined {
  return (globalThis as unknown as { __ufInterrupts?: Map<string, Interrupt> })
    .__ufInterrupts?.get(id);
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-cycle-deadline-")));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  // Pinned rather than left to fall back to CLAUDE_HOME, `orchestrator.test.ts`'s
  // rule: an ambient one puts a real OAuth token within reach of anything here
  // that reads plan usage.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = workspace;
  delete process.env.WORKSPACE_ROOTS;
  process.env.CLAUDE_BIN = process.execPath;

  config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );

  db = await import("./db");
  orchestrator = await import("./orchestrator");
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

describe("a work cycle that stops producing output", () => {
  it("is ended by this process, and says so", { timeout: 20_000 }, async () => {
    const id = insertRun();

    const res = await orchestrator.runIteration(
      id,
      workspace,
      HANGS,
      orchestrator.selectCycleAdapter(null),
      launcher(),
      false,
      KILLING_DEADLINE_MS,
      () => {},
      false,
    );

    // The child was signalled rather than left to find its own way out. 9 is
    // what the stub exits with when nothing touches it; a signalled process
    // reports no code at all, which `runIteration` records as -1.
    assert.notEqual(
      res.exitCode,
      9,
      "the cycle outlived its deadline and ended only because the stub gave up",
    );
    assert.equal(res.exitCode, -1, "a signalled child reports no exit code");

    const signal = recordedInterrupt(id);
    assert.ok(signal, "nothing was recorded, so the run loop cannot say why it ended");
    assert.equal(
      signal.kind,
      "deadline",
      "a deadline filed as an operator stop or a guard verdict reads as a run " +
        "somebody decided to end, which is the sentence that stops anyone looking",
    );
    assert.equal(signal.pause, false, "a hung cycle has nothing to wait for");
    assert.match(signal.reason, /No output from Claude Code/);

    // What the operator reads: `interruptRun` announces before it signals, so
    // the reason is in the log even when the child dies instantly.
    const said = orchestrator
      .runEvents(id)
      .events.filter((e) => e.kind === "log")
      .map((e) => String(e.payload.message ?? ""));
    assert.ok(
      said.some((m) => /No output from Claude Code/.test(m)),
      "the deadline must be in the run's own log, not only on the row",
    );

    // And the ending it produces, which is what the runs list shows.
    assert.equal(orchestrator.interruptOutcome(signal).status, "failed");
  });

  it("leaves a cycle that is still printing alone", { timeout: 20_000 }, async () => {
    const id = insertRun();

    const res = await orchestrator.runIteration(
      id,
      workspace,
      CHATTY,
      orchestrator.selectCycleAdapter(null),
      launcher(),
      false,
      SILENCE_MS,
      () => {},
      false,
    );

    assert.equal(
      res.exitCode,
      0,
      "a cycle reporting every 100ms was killed at a 1s deadline, so the clock " +
        "is wall time rather than silence",
    );
    assert.equal(
      recordedInterrupt(id),
      undefined,
      "a working cycle must record no interrupt at all",
    );
  });
});

/**
 * That `runIteration` hands the CLI the ceiling it was given, and nothing when it
 * was given none.
 *
 * Here and not beside `childEnv`'s cases because the fault this pins is one hop
 * further on: `childEnv` taking an extra is a fact about a function, and the
 * ceiling reaching a *spawned process* is the claim — a parameter dropped between
 * `runIteration`'s signature and its `spawn` leaves every case beside `childEnv`
 * green and every cycle on the CLI's own ten minutes, which kills four
 * sub-agents' worth of work with nothing on any page to say why. The child is
 * the same real Node on an inline script this file already uses, printing what
 * its environment holds.
 */
describe("a work cycle's wait for its background tasks", () => {
  const KEY = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";
  const REPORTS = [
    "-e",
    `console.error("ceiling=" + (process.env.${KEY} ?? "unset"))`,
  ];
  const previous = process.env[KEY];
  before(() => {
    delete process.env[KEY];
  });
  after(() => {
    if (previous === undefined) delete process.env[KEY];
    else process.env[KEY] = previous;
  });

  const spawnWith = (backgroundWaitMs: string | null) =>
    orchestrator.runIteration(
      insertRun(),
      workspace,
      REPORTS,
      orchestrator.selectCycleAdapter(null),
      launcher(),
      false,
      60_000,
      () => {},
      false,
      "",
      null,
      null,
      backgroundWaitMs,
    );

  it("puts the ceiling in the child's environment", async () => {
    assert.match((await spawnWith("1234")).stderrTail, /ceiling=1234\b/);
    assert.match((await spawnWith("0")).stderrTail, /ceiling=0\b/);
  });

  it("leaves the CLI's own default alone when none is given", async () => {
    assert.match((await spawnWith(null)).stderrTail, /ceiling=unset\b/);
  });
});

/**
 * A child that has launched one sub-agent through the CLI's own two lines — the
 * `Agent` call and the `task_started` 2.1.280 answers it with — and then prints
 * nothing, which is what a sub-agent sitting inside one tool call looks like from
 * outside. It exits on its own after `exitAfterMs` with `exitCode`.
 */
function opensASubagent(opts: {
  backgrounded: boolean;
  exitCode: number;
  exitAfterMs: number;
}): string[] {
  return [
    "-e",
    "const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n');" +
      "line({ type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { content: [" +
      "{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { description: 'Look around'," +
      " prompt: 'p', subagent_type: 'general-purpose' } }] } });" +
      "line({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'toolu_bg'," +
      ` description: 'Look around', subagent_type: 'general-purpose', is_backgrounded: ${opts.backgrounded},` +
      " task_type: 'local_agent', session_id: 's' });" +
      `setTimeout(() => process.exit(${opts.exitCode}), ${opts.exitAfterMs});`,
  ];
}

/**
 * That a cycle killed with a sub-agent running takes the sub-agent off
 * `/runs/live` with it.
 *
 * Here and not beside `foldSubagentEvent`'s cases for the ceiling's reason: the
 * fold is pure and pinned in `liveSubagents.test.ts`, and what this pins is the
 * one line in `runIteration`'s `finish` that sweeps it. A killed cycle never
 * sends the `task_notification` that would otherwise end the row, so without
 * that line the tile counts a background agent up against a process that is
 * gone, for as long as the server lives. The child is silent with two of the
 * CLI's own lines in front of it, and a Stop is what kills it: the deadline no
 * longer will, for a background sub-agent, which is the next case's subject.
 */
describe("a work cycle killed with a sub-agent running", () => {
  it("clears the roster when the cycle ends", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const published: number[] = [];
    const off = orchestrator.subscribeSubagentActivity(id, (s) =>
      published.push(s.running.length),
    );
    try {
      const cycle = orchestrator.runIteration(
        id,
        workspace,
        opensASubagent({ backgrounded: true, exitCode: 9, exitAfterMs: 30_000 }),
        orchestrator.selectCycleAdapter(null),
        launcher(),
        false,
        60_000,
        () => {},
        false,
      );
      for (let waited = 0; published[0] !== 1 && waited < 5_000; waited += 20) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(published[0], 1, "the sub-agent never reached the roster");
      orchestrator.stopRun(id);
      const res = await cycle;
      assert.equal(res.exitCode, -1, "the Stop, not the stub, ended the cycle");
    } finally {
      off();
    }

    assert.equal(
      published.at(-1),
      0,
      "the cycle ended and the roster still said a sub-agent was running",
    );
    assert.deepEqual(orchestrator.subagentActivity(id), { running: [], finished: 0 });
  });
});

/**
 * That a cycle with a sub-agent running in the background is held to a longer
 * deadline than the operator set, and a foreground one is not.
 *
 * The fault is a healthy cycle ended as hung. The CLI heartbeats a tool call on
 * the main thread and skips the heartbeat for a tool running inside an agent, so
 * a background sub-agent in one long call prints nothing; with the deadline taken
 * at face value `runIteration` killed it (measured end to end against the real
 * CLI, `docs/verification/run-lifecycle-background-work.md`). The pure rule is
 * pinned in `orchestrator.test.ts`; what only a real child shows is that the
 * watchdog *reads* it — `onSilence` asking the roster, and not an argument
 * dropped between the two. The child is a stub printing the CLI's two lines and
 * then nothing, so it stands in for the sub-agent's tool call, and the control is
 * the same child with the task foreground, which must still be killed at the
 * deadline or the allowance has extended every cycle that delegates.
 */
describe("a work cycle with a background sub-agent in a long tool call", () => {
  it("outlives a deadline shorter than the call", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const res = await orchestrator.runIteration(
      id,
      workspace,
      opensASubagent({ backgrounded: true, exitCode: 0, exitAfterMs: 2_000 }),
      orchestrator.selectCycleAdapter(null),
      launcher(),
      false,
      SILENCE_MS,
      () => {},
      false,
    );

    assert.equal(
      res.exitCode,
      0,
      "a cycle whose background sub-agent was mid-call was ended at the " +
        "configured deadline, 1 deadline before the call returned",
    );
    assert.equal(recordedInterrupt(id), undefined, "no deadline should have been recorded");
  });

  it("does not extend the deadline for a foreground delegation", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const roster: number[] = [];
    const off = orchestrator.subscribeSubagentActivity(id, (s) => roster.push(s.running.length));
    // The deadline runs on a stepped clock that is held until the delegation
    // is on the roster, so the deadline this case sees is always one taken
    // with a foreground sub-agent running. On real time a stub that printed
    // later than the deadline was killed with the roster empty, and the case
    // passed without its question having been asked. Held again once the
    // deadline is recorded: what is left is the child dying, which is real.
    const clock = steppedClock(["setTimeout", "Date"]);
    let res: Awaited<ReturnType<typeof orchestrator.runIteration>>;
    try {
      res = await clock.drive(
        orchestrator.runIteration(
          id,
          workspace,
          opensASubagent({ backgrounded: false, exitCode: 9, exitAfterMs: 30_000 }),
          orchestrator.selectCycleAdapter(null),
          launcher(),
          false,
          KILLING_DEADLINE_MS,
          () => {},
          false,
        ),
        {
          ready: () => roster.includes(1) && recordedInterrupt(id) === undefined,
          stepMs: 50,
          pauseMs: 5,
          // An allowance that took the delegation for a background one re-arms
          // at every deadline for minutes. Twenty of them is where the case
          // stops waiting: the deadline is counted from the stub's last line,
          // so two lines that arrive some ticks apart move it by that much
          // (250ms of this clock with 30 burners on the core), and the limit
          // has to stay out of reach of that.
          limitMs: 20 * KILLING_DEADLINE_MS,
        },
      );
    } finally {
      clock.restore();
      off();
    }

    assert.equal(res.exitCode, -1, "the deadline, not the stub, ended the cycle");
    assert.equal(recordedInterrupt(id)?.kind, "deadline");
  });
});

/**
 * A stub CLI that starts one grandchild and writes its pid to `pidFile`, then
 * either exits on its own or waits to be signalled.
 *
 * The grandchild is spawned without `detached`, so it is in the cycle's own
 * process group, which is where an agent's backgrounded build, test runner or
 * dev server is. It ignores `SIGINT` and `SIGTERM` when `stubborn` is set, so
 * only a `SIGKILL` to the group ends it, and it gives itself 30 seconds as the
 * backstop `HANGS` has, so a failing run does not leak it into the machine.
 * `holdsPipes` decides whether it inherits the cycle's stdout and stderr: when it
 * does, `close` never fires and the cycle settles on `exit` plus the grace; when
 * it does not, `close` fires the moment the leader goes.
 */
function leavesAGrandchild(opts: {
  pidFile: string;
  holdsPipes: boolean;
  stubborn: boolean;
  leaderExits: boolean;
}): string[] {
  const grandchild =
    (opts.stubborn ? "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});" : "") +
    "setTimeout(() => process.exit(7), 30000);";
  return [
    "-e",
    "const { spawn } = require('node:child_process');" +
      "const fs = require('node:fs');" +
      `const c = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], ` +
      `{ stdio: ${opts.holdsPipes ? "'inherit'" : "'ignore'"} });` +
      // Written once the grandchild has had time to install its handlers, so a
      // signal the test sends after reading the file meets them.
      "setTimeout(() => fs.writeFileSync(process.argv[1], String(c.pid)), 300);" +
      (opts.leaderExits ? "setTimeout(() => process.exit(0), 500);" : "setTimeout(() => process.exit(9), 30000);"),
    opts.pidFile,
  ];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const pidWritten = (file: string) => () => fs.existsSync(file) && fs.readFileSync(file, "utf8") !== "";

async function pidFrom(file: string): Promise<number> {
  for (let waited = 0; waited < 5_000; waited += 20) {
    if (pidWritten(file)()) return Number(fs.readFileSync(file, "utf8"));
    await realPause(20);
  }
  throw new Error(`the stub never wrote its grandchild's pid to ${file}`);
}

/**
 * That nothing a work cycle started is still running when the cycle settles.
 *
 * The fault is two agents in one working tree. `runIteration` settling is the
 * moment the run loop hands the folder and the checkout slot to whatever is
 * queued behind it, and the kill ladder's later rungs asked whether the CLI was
 * still *registered* — which `finish` undid the moment the CLI exited — so a
 * grandchild that outlived the leader was never signalled again: by a Stop whose
 * `SIGINT` it ignored, or by anything at all after a cycle that ended on its own.
 * A real child for the reason the rest of this file uses one: the subject is
 * what the kernel's process group does, and a stubbed emitter has no group.
 */
describe("a work cycle that leaves a process behind", () => {
  it("ends it when the CLI exits on its own", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const pidFile = path.join(root, `grandchild-${++seq}.pid`);
    let grandchild = 0;
    // The 2s the cycle gives a CLI's pipes to close after its exit, and the
    // sweep's polls, are passed on a stepped clock (the sweep reads `Date` too).
    // Time is held until the grandchild is known, so the sweep has one to find.
    const clock = steppedClock(["setTimeout", "Date"]);
    try {
      let res: Awaited<ReturnType<typeof orchestrator.runIteration>>;
      try {
        res = await clock.drive(
          orchestrator.runIteration(
            id,
            workspace,
            leavesAGrandchild({ pidFile, holdsPipes: true, stubborn: false, leaderExits: true }),
            orchestrator.selectCycleAdapter(null),
            launcher(),
            false,
            60_000,
            () => {},
            false,
          ),
          { ready: pidWritten(pidFile), stepMs: 50, pauseMs: 5, limitMs: 30_000 },
        );
      } finally {
        clock.restore();
      }
      grandchild = await pidFrom(pidFile);
      assert.equal(res.exitCode, 0, "the stub's own exit, not a kill, ended the cycle");
      assert.equal(
        alive(grandchild),
        false,
        "the cycle settled — handing its folder on — with a process it started still running",
      );
      const said = orchestrator
        .runEvents(id)
        .events.filter((e) => e.kind === "log")
        .map((e) => String(e.payload.message ?? ""));
      assert.ok(
        said.some((m) => /left running in its process group/.test(m)),
        "a process killed on the run's behalf must be on the run's log",
      );
    } finally {
      if (grandchild && alive(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });

  it("ends one that ignored the Stop's signals", { timeout: 30_000 }, async () => {
    const id = insertRun();
    const pidFile = path.join(root, `grandchild-${++seq}.pid`);
    let grandchild = 0;
    try {
      const cycle = orchestrator.runIteration(
        id,
        workspace,
        leavesAGrandchild({ pidFile, holdsPipes: false, stubborn: true, leaderExits: false }),
        orchestrator.selectCycleAdapter(null),
        launcher(),
        false,
        60_000,
        () => {},
        false,
      );
      grandchild = await pidFrom(pidFile);
      // The sweep's 2s rungs are passed on a stepped clock, started after the
      // grandchild is known so its handlers are installed when the Stop lands.
      const clock = steppedClock(["setTimeout", "Date"]);
      let res: Awaited<typeof cycle>;
      try {
        orchestrator.stopRun(id);
        res = await clock.drive(cycle, { stepMs: 50, pauseMs: 5, limitMs: 8_000 });
      } finally {
        clock.restore();
      }
      assert.equal(res.exitCode, -1, "the Stop, not the stub, ended the cycle");
      assert.equal(
        alive(grandchild),
        false,
        "a process that ignored SIGINT outlived the Stop, because the ladder's " +
          "later rungs asked about the CLI rather than about its group",
      );
    } finally {
      if (grandchild && alive(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });
});

/**
 * That a line of a cycle's stdout which throws in its parser costs that line
 * and no other.
 *
 * The parser runs inside the stdout `data` handler, which split the chunk into
 * lines with nothing around each call. So a throw — here from `onSession`,
 * which writes the run's row, and equally from `emit` or a parser branch —
 * left the handler with the rest of the chunk unread. The cycle's `result`
 * line is the one most likely to share a chunk with others, and a cycle with
 * no `result` reports no cost and no final text. If no more output came, the
 * unread lines reached `finish` as one buffer and were parsed as one line. A
 * real child for the rest of this file's reason: what is pinned is the handler
 * that a real pipe's chunk reaches, not the parser alone.
 */
describe("a work cycle whose output has a line that cannot be read", () => {
  it("skips that line, reads the rest of the chunk, and says so", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const chunk =
      [
        { type: "system", subtype: "init", session_id: "s-unread" },
        { type: "result", subtype: "success", is_error: false, result: "DONE", session_id: "s-unread" },
        { type: "system", subtype: "status", session_id: "s-unread" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n";
    const res = await orchestrator.runIteration(
      id,
      workspace,
      ["-e", `process.stdout.write(${JSON.stringify(chunk)})`],
      orchestrator.selectCycleAdapter(null),
      launcher(),
      false,
      60_000,
      () => {
        throw new Error("the session write failed");
      },
      false,
    );

    assert.equal(res.sawResult, true, "the result line after the one that threw was never read");
    assert.equal(res.finalText, "DONE");
    const said = orchestrator
      .runEvents(id)
      .events.filter((e) => e.kind === "log")
      .map((e) => String(e.payload.message ?? ""));
    assert.ok(
      said.some((m) => /could not be read and was skipped \(the session write failed\)/.test(m)),
      "a skipped line must be on the run's log, not swallowed",
    );
  });
});

/**
 * That a chunk of a cycle's stderr whose log write throws costs the log line
 * and not the tail.
 *
 * The stderr half of the stdout case above. The handler called `log` — which
 * `emit` implements as an INSERT plus a synchronous call of every bus
 * subscriber — before it appended to `stderrTail`, so a throw there skipped the
 * append and left the exception in the stream's `data` handler, to reach the
 * server process the way a stdout throw did. The tail is what the refusal
 * branches read, and a refusal the CLI writes only to stderr is otherwise
 * unavailable to the branch that decides whether the run failed or the window
 * is simply full. A real child for the rest of this file's reason: what is
 * pinned is the handler a real pipe's chunk reaches.
 */
describe("a work cycle whose stderr cannot be written to the run's log", () => {
  it("keeps the tail, and says so on the log", { timeout: 20_000 }, async () => {
    const id = insertRun();
    const bus = (await import("./runEvents")).bus;
    // A throwing subscriber is one of the two ways `emit` throws, the other
    // being the INSERT. It is the one arrangeable here without breaking every
    // later write as well, which the cycle's own ending needs to report.
    const failStderrLog = (event: { kind: string; payload: Record<string, unknown> }) => {
      if (event.kind === "log" && event.payload.stream === "stderr") {
        throw new Error("the log write failed");
      }
    };
    bus.on(id, failStderrLog);
    // A throw out of a stream's `data` handler reaches the process, and an
    // uncaught exception here would take the whole file with it rather than
    // failing this case. Captured instead of installed, so the assertion below
    // is what says whether the handler contained it.
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const res = await orchestrator.runIteration(
        id,
        workspace,
        ["-e", 'console.error("a refusal the CLI writes only to stderr")'],
        orchestrator.selectCycleAdapter(null),
        launcher(),
        false,
        60_000,
        () => {},
        false,
      );

      assert.deepEqual(
        uncaught,
        [],
        "the throw from the log write escaped the stderr handler into the server process",
      );
      assert.match(
        res.stderrTail,
        /a refusal the CLI writes only to stderr/,
        "the chunk never reached `stderrTail`, which is what the refusal branches read",
      );
      const said = orchestrator
        .runEvents(id)
        .events.filter((e) => e.kind === "log")
        .map((e) => String(e.payload.message ?? ""));
      assert.ok(
        said.some((m) =>
          /could not be written to the run's log \(the log write failed\)/.test(m),
        ),
        "an unlogged chunk must be on the run's log, not swallowed",
      );
    } finally {
      bus.off(id, failStderrLog);
      process.off("uncaughtException", onUncaught);
    }
  });
});
