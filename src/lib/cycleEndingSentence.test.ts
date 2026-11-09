import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * What a run says when its CLI ended a cycle with a sentence of its own.
 *
 * Two shapes measured on 2.1.319 (`docs/verification/run-lifecycle-hooks-and-
 * endings.md`, 2026-11-08) reached the exit branch of `startRun` and left the
 * sentence out of the stop reason:
 *
 * - a startup failure writes nothing to stdout, one sentence to stderr and
 *   exits 1, and on a picked-up run's first cycle `cycleDidNoWork` read that as
 *   a refused resume — one retry, then `resume_failed` and `claude --resume`,
 *   which fails the same way because the hand command does not carry the bad
 *   argv;
 * - a resume refused for a deferred call whose MCP server is missing is a
 *   `result` with `subtype: "success"` and `is_error: true`, which
 *   `handleStreamLine` never read, so the run ended on `exited with code 1`.
 *
 * Both are wiring: the sentence is read in the stream handler, the stderr tail
 * is a field of the cycle's result and the stop reason is chosen in the loop,
 * so this drives real segments through `startRun` and `reopenRun` against a
 * stubbed child, as `resumeMissingTranscript.test.ts` does, replaying the
 * captured bytes. The fixtures are the captured lines with the `modelUsage`
 * block dropped and `usage` cut to its two token counts, which is all the loop
 * reads of either.
 *
 * Its own file with the environment set before anything is required, for the
 * reason every database-backed test here needs it: `config.ts` fixes `DATA_DIR`
 * and `CLAUDE_HOME` at module load.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-ending-sentence-")));
fs.mkdirSync(path.join(tmp, "workspace", "project"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// Pinned rather than left to fall back to CLAUDE_HOME, `orchestrator.test.ts`'s
// rule: an ambient one puts a real OAuth token within reach of anything here
// that reads plan usage.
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

const { createRun, getRun, reopenRun, exitStopReason } =
  require("./orchestrator") as typeof import("./orchestrator");
const { startupFailureSentence, refusedWithoutApiCall, CLI_SENTENCE_LIMIT } =
  require("./cycleInvocation") as typeof import("./cycleInvocation");

// A populated projects tree, so a resume is checked against a real listing: an
// empty one is answered as unknown, which resumes.
const projectDir = path.join(config.PROJECTS_DIR, "-workspace-project");
fs.mkdirSync(projectDir, { recursive: true });
fs.writeFileSync(path.join(projectDir, "unrelated-session.jsonl"), "");
const keepTranscript = (sessionId: string) =>
  fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), "");

/** One child's bytes and exit, as `drive.mjs` captured them. */
type Replay = { stdout: string; stderr: string; code: number };
/** A cycle that works and finishes with this text, on whatever session it is on. */
type Scripted = Replay | string;

const jsonLines = (...events: unknown[]) => events.map((e) => `${JSON.stringify(e)}\n`).join("");

// 2.1.319, plan e5 (`scripts/cli-capture/plans.mjs`): no stdout, a sentence on
// stderr, exit 1.
const MCP_CONFIG_MISSING: Replay = {
  stdout: "",
  stderr:
    "Error: Invalid MCP configuration:\nMCP config file not found: /scratch/e5/nope/mcp.json\n",
  code: 1,
};
const SETTINGS_MISSING: Replay = {
  stdout: "",
  stderr: "Error: Settings file not found: /scratch/e5/ws/{bad json\n",
  code: 1,
};
const MCP_CONFIG_NOT_JSON: Replay = {
  stdout: "",
  stderr: "Error: Invalid MCP configuration:\nMCP config is not a valid JSON\n",
  code: 1,
};
/** A child that died before it wrote anything, with nothing to say about why. */
const SILENT_DEATH: Replay = { stdout: "", stderr: "", code: 1 };

// 2.1.319, plan e4. D1: a PreToolUse hook deferred an MCP call. Exit 0, a
// success result, an empty `result`, `stop_reason: "tool_deferred"`.
const DEFERRED_SESSION = "8583b3ea-b384-4666-827a-b8848b2c49b0";
const DEFERRED_CALL = { id: "toolu_stub_1", name: "mcp__dsrv__ping", input: {} };
const DEFERRAL: Replay = {
  stdout: jsonLines(
    {
      type: "system",
      subtype: "init",
      session_id: DEFERRED_SESSION,
      mcp_servers: [{ name: "dsrv", status: "connected", source: "dynamic" }],
    },
    {
      type: "assistant",
      message: {
        id: "msg_stub_1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", ...DEFERRED_CALL }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      session_id: DEFERRED_SESSION,
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "tool_deferred",
      terminal_reason: "tool_deferred",
      result: "",
      num_turns: 1,
      session_id: DEFERRED_SESSION,
      total_cost_usd: 0.000105,
      usage: { input_tokens: 10, output_tokens: 5 },
      permission_denials: [],
      deferred_tool_use: DEFERRED_CALL,
    },
  ),
  stderr: "",
  code: 0,
};
// D2/D3: the resume without that call's server. No `init`; exit 1; the same
// `result` twice with a `command_lifecycle` event around each.
const DEFERRED_SENTENCE =
  "mcp__dsrv__ping isn't available, so its deferred call didn't run. Reconnect the tool " +
  "and resume, or resume with a prompt and CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL=1 " +
  "to drop the call and continue.";
// `duration_api_ms: 0`, a `total_cost_usd` equal to the session's running total
// and an all-zero `usage` are what the capture carried, and they are the
// evidence that the refusal made no API call (plan e4, cycles D2 and D3).
const refusedResult = (turns: number, changed: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  stop_reason: "tool_deferred_unavailable",
  terminal_reason: "tool_deferred_unavailable",
  result: DEFERRED_SENTENCE,
  num_turns: turns,
  duration_api_ms: 0,
  session_id: DEFERRED_SESSION,
  total_cost_usd: 0.000105,
  usage: { input_tokens: 0, output_tokens: 0 },
  permission_denials: [],
  deferred_tool_use: DEFERRED_CALL,
  ...changed,
});
const lifecycle = (state: string, uuid: string) => ({
  type: "command_lifecycle",
  command_uuid: uuid,
  state,
  session_id: DEFERRED_SESSION,
});
const refusal = (changed: Record<string, unknown> = {}): Replay => ({
  stdout: jsonLines(
    lifecycle("started", "c9a0d30a"),
    refusedResult(16, changed),
    lifecycle("cancelled", "c9a0d30a"),
    refusedResult(16, changed),
  ),
  stderr: "",
  code: 1,
});
const DEFERRAL_REFUSED = refusal();

// 2.1.319, plan e8: `$CLAUDE_CONFIG_DIR/.claude.json` is not JSON. The CLI
// writes a zeroed `error_during_execution` result before exiting 1 — the one
// startup failure measured that arrives as a `result` — with the failure in
// `errors` and `startup_failure_reason` set, and the same text on stderr. Its
// `session_id` is minted for that result: no transcript exists under it, and it
// is not the id `--resume` was given.
const STARTUP_RESULT_SESSION = "f8ca75e1-b2cc-462c-a0a4-7edcbc45b4d7";
const CONFIG_FILE_ERROR =
  "Configuration error in /scratch/e8/c/.claude.json: JSON Parse error: Expected '}'\n" +
  "A backup file exists at: /scratch/e8/c/backups/.claude.json.backup.1794187872118\n" +
  'You can manually restore it by running: cp -f "/scratch/e8/c/backups/.claude.json.backup.1794187872118" "/scratch/e8/c/.claude.json"';
// Zero figures throughout, as captured: `duration_api_ms: 0`, a `total_cost_usd`
// of 0 and an all-zero `usage` are what says the CLI made no API call
// (`scripts/cli-capture`, plan e8: no request reached the stub in either cycle).
const configFileInvalid = (changed: Record<string, unknown> = {}): Replay => ({
  stdout: jsonLines({
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 0,
    stop_reason: null,
    session_id: STARTUP_RESULT_SESSION,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    permission_denials: [],
    errors: [CONFIG_FILE_ERROR],
    startup_failure_reason: "config_file_invalid",
    result_index: 0,
    ...changed,
  }),
  stderr:
    "\nClaude configuration file at /scratch/e8/c/.claude.json is corrupted: JSON Parse error: Expected '}'\n" +
    "The corrupted file has been backed up to: /scratch/e8/c/backups/.claude.json.corrupted.1794187874864\n\n" +
    "Configuration error in /scratch/e8/c/.claude.json: JSON Parse error: Expected '}'\n",
  code: 1,
});
const CONFIG_FILE_INVALID = configFileInvalid();

// 2.1.319, plan e10: a `--resume` the CLI refused although the transcript was
// still on disk under the session's name, which is the only resume `startRun`
// lets through. An empty, a non-JSON and an unreadable (mode 000) transcript
// each said "No conversation found"; the line the CLI appends when the model
// ends the conversation said `ENDED_BY_MODEL`. Each was one zeroed
// `error_during_execution` result naming the resumed session, the sentence in
// `errors` and on stderr, exit 1, and no request reached the stub.
const ENDED_BY_MODEL = "Claude ended this conversation. Start a new session to continue.";
const noConversation = (sessionId: string) =>
  `No conversation found with session ID: ${sessionId}`;
const resumeRefused = (
  sessionId: string,
  sentence: string,
  changed: Record<string, unknown> = {},
): Replay => ({
  stdout: jsonLines({
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 0,
    stop_reason: null,
    session_id: sessionId,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    permission_denials: [],
    errors: [sentence],
    result_index: 0,
    ...changed,
  }),
  stderr: `${sentence}\n`,
  code: 1,
});

/** What each child the loop spawns says, in spawn order. */
let replies: Scripted[] = [];
/** What each child was asked to `--resume`, and the prompt it was handed. */
let spawns: Array<{ resumed: string | null; prompt: string }> = [];
let sessionsOpened = 0;

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as typeof import("node:child_process").spawn;

childProcess.spawn = (bin: string, args: readonly string[], options: unknown) => {
  // Only the work cycle is stubbed; anything else the loop starts is itself.
  if (bin !== config.CLAUDE_BIN) {
    return (realSpawn as (...a: unknown[]) => unknown)(bin, args, options);
  }
  const reply = replies[spawns.length];
  assert.ok(
    reply !== undefined,
    `the loop spawned work cycle ${spawns.length + 1}, and the script has ${replies.length}`,
  );
  const at = args.indexOf("--resume");
  const resumed = at >= 0 ? args[at + 1] : null;
  // `promptArgs` puts the prompt last, behind `--`.
  spawns.push({ resumed, prompt: args[args.length - 1] });

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    // No pid, so `signalTree` skips `process.kill(-pid)`.
    pid: undefined as number | undefined,
    kill: () => true,
  });

  let replay: Replay;
  if (typeof reply === "string") {
    const session = resumed ?? `session-${++sessionsOpened}`;
    replay = {
      stdout: jsonLines(
        { type: "system", subtype: "init", session_id: session },
        {
          type: "assistant",
          session_id: session,
          message: {
            id: `msg_${spawns.length}`,
            role: "assistant",
            content: [{ type: "text", text: reply }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
        {
          type: "result",
          subtype: "success",
          session_id: session,
          result: reply,
          num_turns: 1,
          total_cost_usd: 0.01,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      ),
      stderr: "",
      code: 0,
    };
  } else {
    replay = reply;
  }

  // Settled on `end`, so every line has been read before `close` says so.
  stdout.on("end", () => {
    child.emit("exit", replay.code, null);
    child.emit("close", replay.code, null);
  });
  setImmediate(() => {
    stderr.end(replay.stderr);
    stdout.end(replay.stdout);
  });
  return child;
};

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Wait for the segment in flight to end, however it ends. */
async function settled(id: string) {
  for (let i = 0; i < 1_000; i++) {
    const row = getRun(id)!;
    if (row.status !== "queued" && row.status !== "running") return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} did not end`);
}

function start(script: Scripted[], maxIterations: number) {
  replies = script;
  spawns = [];
  return createRun({
    folder: "project",
    mountId: null,
    prompt: "do the thing",
    budget: { maxIterations },
    origin: "form",
  });
}

function pickUp(id: string, maxIterations: number) {
  const reopened = reopenRun(id, { maxIterations });
  assert.ok(reopened.ok, JSON.stringify(reopened));
}

describe("a cycle the CLI would not start", () => {
  for (const [what, capture, sentence] of [
    ["an --mcp-config file that is missing", MCP_CONFIG_MISSING, "MCP config file not found"],
    ["a --settings file that is missing", SETTINGS_MISSING, "Settings file not found"],
    ["an --mcp-config file that is not JSON", MCP_CONFIG_NOT_JSON, "MCP config is not a valid JSON"],
  ] as const) {
    it(`carries the CLI's sentence for ${what}`, async () => {
      const run = start([capture], 3);
      const row = await settled(run.id);

      assert.equal(spawns.length, 1, "a fresh run is not retried");
      assert.equal(row.status, "failed");
      assert.equal(row.ending_code, "exit_code");
      assert.ok(row.stop_reason?.includes("exited with code 1"), row.stop_reason ?? "");
      assert.ok(row.stop_reason?.includes(sentence), row.stop_reason ?? "");
    });
  }

  it("is not called a resume failure on a picked-up run's first cycle", async () => {
    // A third reply so that a retry, if the loop makes one, is an assertion
    // failing below rather than the stub running out of script.
    const run = start(["Still working.", MCP_CONFIG_MISSING, MCP_CONFIG_MISSING], 1);
    const first = await settled(run.id);
    assert.equal(first.status, "completed", first.stop_reason ?? "");
    assert.ok(first.session_id, "the fixture's first cycle must leave a session to resume");
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const row = await settled(run.id);

    // The argv failed, not the session, so a second spawn would fail the same
    // way and the hand command would not carry the argv at all.
    assert.equal(spawns.length, 2, "one cycle before the pick-up and one after it, no retry");
    assert.equal(spawns[1].resumed, first.session_id);
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.ok(row.stop_reason?.includes("MCP config file not found"), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("claude --resume"), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("Could not resume"), row.stop_reason ?? "");
  });

  it("is only a startup failure when nothing reached stdout", async () => {
    // A child that wrote its `init` and then died with a warning on stderr did
    // start, so the warning is not the CLI's complaint about its argv; on a
    // picked-up run's first cycle that is still the shape of a resume that went
    // wrong, with the retry and the command that resumes it by hand.
    const started: Replay = {
      stdout: jsonLines({ type: "system", subtype: "init", session_id: "s-warn" }),
      stderr: "(node:1) Warning: something unrelated\n",
      code: 1,
    };
    const run = start(["Still working.", started, started], 1);
    const first = await settled(run.id);
    assert.ok(first.session_id);
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const row = await settled(run.id);

    assert.equal(spawns.length, 3, "retried once, as a resume that went wrong is");
    assert.equal(row.ending_code, "resume_failed");
  });

  it("still retries a picked-up run's silent death once, and names the command", async () => {
    // No stdout and no stderr is a child that died before it could say why,
    // which is the only evidence left for a resume that went wrong; the retry
    // and `claude --resume` stay for it.
    const run = start(["Still working.", SILENT_DEATH, SILENT_DEATH], 1);
    const first = await settled(run.id);
    assert.ok(first.session_id);
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const row = await settled(run.id);

    assert.deepEqual(
      spawns.map((s) => s.resumed),
      [null, first.session_id, first.session_id],
      "the silent death is retried once on the same session",
    );
    assert.equal(row.ending_code, "resume_failed");
    assert.ok(row.stop_reason?.includes(`claude --resume ${first.session_id}`), row.stop_reason ?? "");
  });

  it("costs a fresh run no work cycle, and says so rather than calling its spend understated", async () => {
    // Nothing reached stdout, and the CLI writes its `init` before it can send a
    // request (`scripts/cli-capture`, plan e9), so the child never got as far as
    // an API call. The stop reason must not also say the run's spend is
    // understated: that is about a cycle that may have spent without reporting.
    const run = start([MCP_CONFIG_MISSING], 1);
    const row = await settled(run.id);

    assert.equal(row.ending_code, "exit_code");
    assert.equal(row.iterations, 0, "the spawn is not a work cycle the run used");
    assert.ok(row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("understated"), row.stop_reason ?? "");
  });

  it("leaves a fresh run's cap alone, so the press after the repair is not refused at the door", async () => {
    // Capped at the one cycle the failure used to be charged: left charged, the
    // pick-up is refused with "already used 1 work cycles" before it spawns.
    const run = start([MCP_CONFIG_MISSING, "Back at it. DONE"], 1);
    const failed = await settled(run.id);
    assert.equal(failed.iterations, 0);

    pickUp(run.id, 1);
    const row = await settled(run.id);

    assert.equal(row.status, "completed", row.stop_reason ?? "");
    assert.equal(row.iterations, 1, "the cycle that worked is the only one counted");
  });

  it("is refused again by a pick-up while the file is still missing, and costs it no cycle", async () => {
    // The same cap on every press: each charged cycle used to bring the next
    // press one closer to the door's refusal, for a cause the operator fixes in
    // a file and not by raising the cap.
    const run = start(["Still working.", MCP_CONFIG_MISSING, MCP_CONFIG_MISSING], 1);
    const first = await settled(run.id);
    assert.equal(first.iterations, 1);
    assert.ok(first.session_id);
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const second = await settled(run.id);
    assert.equal(second.ending_code, "exit_code");
    assert.equal(second.iterations, 1);

    pickUp(run.id, 2);
    const third = await settled(run.id);
    assert.equal(spawns.length, 3, "a second press is one more spawn");
    assert.equal(third.iterations, 1, "and still no cycle");
  });

  it("keeps a child that wrote its init before it died charged, and says its spend may be understated", async () => {
    // A line on stdout is the one thing this refund is read from, and a child
    // that wrote one may have been paid for; the CLI wrote it before it could
    // send its first request, so there is no way to tell from here that it did
    // not.
    const started: Replay = {
      stdout: jsonLines({ type: "system", subtype: "init", session_id: "s-warn" }),
      stderr: "(node:1) Warning: something unrelated\n",
      code: 1,
    };
    const run = start([started], 3);
    const row = await settled(run.id);

    assert.equal(row.ending_code, "exit_code");
    assert.equal(row.iterations, 1);
    assert.ok(!row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
    assert.ok(row.stop_reason?.includes("understated"), row.stop_reason ?? "");
  });
});

describe("a startup failure the CLI reports as a result", () => {
  it("is not called a resume failure on a picked-up run's first cycle", async () => {
    // A third reply so that a retry, if the loop makes one, is an assertion
    // failing below rather than the stub running out of script.
    const run = start(["Still working.", CONFIG_FILE_INVALID, CONFIG_FILE_INVALID], 1);
    const first = await settled(run.id);
    assert.equal(first.status, "completed", first.stop_reason ?? "");
    assert.ok(first.session_id, "the fixture's first cycle must leave a session to resume");
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const row = await settled(run.id);

    // Zero turns and an error is `cycleDidNoWork`'s second clause, which is the
    // shape of a refused resume; the reason is the CLI saying it was not.
    assert.equal(spawns.length, 2, "one cycle before the pick-up and one after it, no retry");
    assert.equal(spawns[1].resumed, first.session_id);
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.ok(row.stop_reason?.includes("Configuration error in"), row.stop_reason ?? "");
    assert.ok(row.stop_reason?.includes("JSON Parse error"), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("Could not resume"), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("claude --resume"), row.stop_reason ?? "");
  });

  it("leaves the run's session where it was, so repairing the file continues the conversation", async () => {
    // The result's `session_id` names a session that was never written. Adopted,
    // it would replace the real one on the row, and the pick-up after the repair
    // would find no transcript under it and start the task over.
    const run = start(["Still working.", CONFIG_FILE_INVALID, "Back at it. DONE"], 1);
    const first = await settled(run.id);
    assert.ok(first.session_id);
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const failed = await settled(run.id);
    assert.equal(failed.ending_code, "exit_code");
    assert.equal(failed.session_id, first.session_id);
    assert.equal(failed.session_cost_usd, first.session_cost_usd);

    // The cap the failed press had: the refused spawn was not a cycle the run
    // used, so the DONE below is the second and last one, not the third, and a
    // cap of 3 would send the DONE back for another cycle the script lacks.
    pickUp(run.id, 2);
    const done = await settled(run.id);
    assert.equal(done.status, "completed", done.stop_reason ?? "");
    assert.equal(spawns[2].resumed, first.session_id, "the repaired pick-up resumes the real session");
    assert.ok(
      !spawns[2].prompt.includes("do the thing"),
      "and does not send the task again as if nothing had happened",
    );
  });

  it("ends a fresh run with the sentence and no session", async () => {
    const run = start([CONFIG_FILE_INVALID], 3);
    const row = await settled(run.id);

    assert.equal(spawns.length, 1);
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.ok(row.stop_reason?.includes("Configuration error in"), row.stop_reason ?? "");
    assert.equal(row.session_id, null, "a made-up id is not a session to resume");
  });

  it("costs the pick-up no cycle, however many times the file is still corrupt", async () => {
    // Capped at the two cycles the first segment and one press would use: left
    // charged, the second press is refused at the door ("already used 2 work
    // cycles") for a cycle the CLI refused before it made a single request.
    const run = start(["Still working.", CONFIG_FILE_INVALID, CONFIG_FILE_INVALID], 1);
    const first = await settled(run.id);
    assert.ok(first.session_id);
    keepTranscript(first.session_id);

    pickUp(run.id, 2);
    const second = await settled(run.id);
    assert.equal(second.ending_code, "exit_code");
    assert.equal(second.iterations, 1, "the failed spawn is not counted");
    assert.ok(second.stop_reason?.includes("did not call the API"), second.stop_reason ?? "");

    pickUp(run.id, 2);
    const third = await settled(run.id);
    assert.equal(spawns.length, 3);
    assert.equal(third.iterations, 1);
  });

  // The refund is only for a result that says in figures that it bought
  // nothing, and each of these is one that did or might have. Left charged, the
  // run is counted exactly as it was before the refund existed.
  for (const [what, changed] of [
    ["an API call was timed", { duration_api_ms: 120 }],
    ["the API call's duration is not reported", { duration_api_ms: undefined }],
    ["the session's cost moved", { total_cost_usd: 0.5 }],
    ["tokens were counted", { usage: { input_tokens: 7, output_tokens: 3 } }],
    ["the CLI gave no startup reason", { startup_failure_reason: undefined }],
  ] as const) {
    it(`keeps the cycle charged when ${what}`, async () => {
      const run = start([configFileInvalid(changed)], 3);
      const row = await settled(run.id);

      assert.equal(row.status, "failed");
      assert.equal(row.ending_code, "exit_code");
      assert.equal(row.iterations, 1, "the spawn is counted");
      assert.ok(!row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
    });
  }
});

describe("a resume the CLI refuses with the transcript still on disk", () => {
  /** A finished first segment whose transcript is on disk, as `startRun` asks. */
  async function finishedRun() {
    const run = start(["Still working."], 1);
    const first = await settled(run.id);
    assert.equal(first.status, "completed", first.stop_reason ?? "");
    assert.ok(first.session_id, "the fixture's first cycle must leave a session to resume");
    keepTranscript(first.session_id);
    return { id: run.id, session: first.session_id };
  }

  it("is retried once, then costs the pick-up no cycle and says so", async () => {
    const { id, session } = await finishedRun();
    const refused = resumeRefused(session, noConversation(session));
    replies.push(refused, refused);

    pickUp(id, 2);
    const row = await settled(id);

    assert.deepEqual(
      spawns.map((s) => s.resumed),
      [null, session, session],
      "the one retry a refused resume gets",
    );
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "resume_failed");
    assert.ok(row.stop_reason?.includes(noConversation(session)), row.stop_reason ?? "");
    assert.ok(!row.stop_reason?.includes("claude --resume"), row.stop_reason ?? "");
    assert.equal(row.iterations, 1, "neither refused spawn is counted");
    assert.ok(row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
  });

  it("leaves the cap alone, so the next press meets the CLI's refusal and not the door's", async () => {
    // Capped at the two cycles the first segment and one press would use: left
    // charged, the second press is refused at the door ("already used 2 work
    // cycles") for spawns the CLI refused before it made a single request.
    const { id, session } = await finishedRun();
    const refused = resumeRefused(session, ENDED_BY_MODEL);
    replies.push(refused, refused);

    pickUp(id, 2);
    const second = await settled(id);
    assert.equal(second.iterations, 1);
    assert.ok(second.stop_reason?.includes(ENDED_BY_MODEL), second.stop_reason ?? "");
    assert.ok(!second.stop_reason?.includes("claude --resume"), second.stop_reason ?? "");

    replies.push(refused, refused);
    pickUp(id, 2);
    const third = await settled(id);
    assert.equal(spawns.length, 5, "two spawns a press, the retry included");
    assert.equal(third.ending_code, "resume_failed");
    assert.equal(third.iterations, 1);
  });

  // The refund is only for a refusal that says in figures that it bought
  // nothing, and each of these is one that did or might have. Left charged, the
  // pick-up is counted exactly as it was before the refund existed. A fresh
  // run's zeroed result with no startup reason is the startup arm's case "the
  // CLI gave no startup reason" above, and stays charged because it resumed
  // nothing.
  for (const [what, changed] of [
    ["an API call was timed", { duration_api_ms: 120 }],
    ["the API call's duration is not reported", { duration_api_ms: undefined }],
    ["the session's cost moved", { total_cost_usd: 0.5 }],
    ["tokens were counted", { usage: { input_tokens: 7, output_tokens: 3 } }],
    ["a turn was taken", { num_turns: 1 }],
    ["the result is not an error", { subtype: "success", is_error: false }],
  ] as const) {
    it(`keeps the pick-up's cycle charged when ${what}`, async () => {
      const { id, session } = await finishedRun();
      const refused = resumeRefused(session, noConversation(session), changed);
      replies.push(refused, refused);

      pickUp(id, 2);
      const row = await settled(id);

      assert.equal(row.status, "failed");
      assert.equal(row.iterations, 2, "the first segment's cycle and the pick-up's");
      assert.ok(!row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
    });
  }
});

describe("a resume refused for a deferred call whose tool is gone", () => {
  it("ends the run with the CLI's sentence, which names the tool and the two ways out", async () => {
    // The deferring cycle is a success with empty text, so the loop sends its
    // continuation into the session that holds the call; the CLI refuses that.
    const run = start([DEFERRAL, DEFERRAL_REFUSED], 3);
    const row = await settled(run.id);

    assert.deepEqual(
      spawns.map((s) => s.resumed),
      [null, DEFERRED_SESSION],
      "the refusal is deterministic, so it is not retried",
    );
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.ok(row.stop_reason?.includes("mcp__dsrv__ping isn't available"), row.stop_reason ?? "");
    assert.ok(row.stop_reason?.includes("Reconnect the tool"), row.stop_reason ?? "");
    assert.ok(
      row.stop_reason?.includes("CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL=1"),
      row.stop_reason ?? "",
    );
    // It has `num_turns: 16`, so it is a cycle that ran by `cycleDidNoWork`'s
    // reading and must not be sent to a hand-resume that would be refused too.
    assert.ok(!row.stop_reason?.includes("claude --resume"), row.stop_reason ?? "");
  });

  it("is refused again by a pick-up while the tool is still gone, and costs it no cycle", async () => {
    // Capped at the two cycles the first segment used, so that a refusal which
    // stayed charged would leave the pick-up refused at the door.
    const run = start([DEFERRAL, DEFERRAL_REFUSED, DEFERRAL_REFUSED, DEFERRAL_REFUSED], 2);
    const first = await settled(run.id);
    assert.equal(first.status, "failed");
    assert.equal(first.iterations, 1, "the deferring cycle is counted and the refusal is not");
    assert.ok(
      first.stop_reason?.includes("did not call the API"),
      "the reason says why the count is one short of the spawns",
    );
    keepTranscript(DEFERRED_SESSION);

    // The same cap: it was the cycle the refusal charged that used to make this
    // press, and the one after it, the door's "already used 2 work cycles".
    pickUp(run.id, 2);
    const row = await settled(run.id);

    // Nothing re-enters the refusal on its own: the pick-up is the operator's
    // press, it costs one spawn and no cycle, and it ends with the sentence that
    // says what to change before pressing again.
    assert.equal(spawns.length, 3);
    assert.equal(spawns[2].resumed, DEFERRED_SESSION);
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.equal(row.iterations, 1);
    assert.ok(row.stop_reason?.includes("mcp__dsrv__ping isn't available"), row.stop_reason ?? "");

    pickUp(run.id, 2);
    const again = await settled(run.id);
    assert.equal(spawns.length, 4, "and a third press is one more spawn, still free");
    assert.equal(again.iterations, 1);
  });

  // The refund is only for a cycle that bought nothing, and each of these is a
  // refusal that did or might have. Left charged, the run is stopped at the
  // cycle cap exactly as it was before the refund existed.
  for (const [what, changed] of [
    ["an API call was timed", { duration_api_ms: 120 }],
    ["the API call's duration is not reported", { duration_api_ms: undefined }],
    ["the session's cost moved", { total_cost_usd: 0.5 }],
    ["tokens were counted", { usage: { input_tokens: 7, output_tokens: 3 } }],
    ["the CLI gave another reason", { terminal_reason: "api_error" }],
    ["the CLI gave no reason", { terminal_reason: undefined }],
  ] as const) {
    it(`keeps the cycle charged when ${what}`, async () => {
      const run = start([DEFERRAL, refusal(changed)], 3);
      const row = await settled(run.id);

      assert.equal(row.status, "failed");
      assert.equal(row.ending_code, "exit_code");
      assert.equal(row.iterations, 2, "both spawns are counted");
      assert.ok(!row.stop_reason?.includes("did not call the API"), row.stop_reason ?? "");
    });
  }

  it("does not read an error result's text as the provider refusing", async () => {
    // The decision about `apiError`: a success-subtype `is_error` result quotes
    // its sentence and nothing more. Text that reads like a rate limit must not
    // put the run on the 429 ladder, which backs off and respawns, nor park it
    // for an allowance; the provider's refusals reach `apiError` through the
    // `<synthetic>` message and a non-success subtype, as before.
    const sentence = "API Error: 429 rate_limit_error from a tool this cycle called";
    const run = start(
      [
        {
          stdout: jsonLines(
            { type: "system", subtype: "init", session_id: "s-err" },
            {
              type: "result",
              subtype: "success",
              is_error: true,
              result: sentence,
              num_turns: 3,
              session_id: "s-err",
              total_cost_usd: 0.01,
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          ),
          stderr: "",
          code: 1,
        },
      ],
      3,
    );
    const row = await settled(run.id);

    assert.equal(spawns.length, 1, "not retried");
    assert.equal(row.status, "failed");
    assert.equal(row.ending_code, "exit_code");
    assert.ok(row.stop_reason?.includes(sentence), row.stop_reason ?? "");
  });
});

describe("startupFailureSentence", () => {
  const base = {
    exitCode: 1,
    sawResult: false,
    stdoutLines: 0,
    stderrTail: "Error: nope\n",
    startupFailureReason: null,
    errorText: null,
  };

  it("flattens the CLI's lines into one sentence", () => {
    assert.equal(
      startupFailureSentence({
        ...base,
        stderrTail: "Error: Invalid MCP configuration:\nMCP config is not a valid JSON\n",
      }),
      "Error: Invalid MCP configuration: MCP config is not a valid JSON",
    );
  });

  it("is clipped, with the clip marked", () => {
    const sentence = startupFailureSentence({ ...base, stderrTail: "x".repeat(5_000) });
    assert.equal(sentence?.length, CLI_SENTENCE_LIMIT);
    assert.ok(sentence?.endsWith("…"));
  });

  describe("when the result names the startup failure itself", () => {
    const named = {
      ...base,
      sawResult: true,
      stdoutLines: 1,
      startupFailureReason: "config_file_invalid",
      errorText: "Configuration error in /x/.claude.json: JSON Parse error",
    };

    it("is the sentence the result carried, whatever else the cycle looks like", () => {
      // Every condition the stderr-only shape needs is the opposite here: a
      // result arrived, a line reached stdout, and stderr says the same again.
      assert.equal(startupFailureSentence(named), named.errorText);
      assert.equal(startupFailureSentence({ ...named, exitCode: 0 }), named.errorText);
    });

    it("falls back to stderr, then to the reason, rather than to null", () => {
      // Null would hand the cycle back to the resume retry, which is the
      // misfiling the reason exists to prevent.
      assert.equal(startupFailureSentence({ ...named, errorText: null }), "Error: nope");
      assert.equal(
        startupFailureSentence({ ...named, errorText: null, stderrTail: "" }),
        "config_file_invalid",
      );
    });
  });

  // Each of these is a cycle that is not a refusal to start, and mistaking one
  // for it costs the retry and the resume command that a silent death earns.
  for (const [what, change] of [
    ["a child that exited 0", { exitCode: 0 }],
    ["a child a signal killed", { exitCode: -1 }],
    ["a child that wrote a line to stdout", { stdoutLines: 1 }],
    ["a child that reported a result", { sawResult: true }],
    ["a child with nothing on stderr", { stderrTail: "" }],
    ["a child whose stderr is only whitespace", { stderrTail: " \n\t\n" }],
  ] as const) {
    it(`is null for ${what}`, () => {
      assert.equal(startupFailureSentence({ ...base, ...change }), null);
    });
  }
});

describe("refusedWithoutApiCall", () => {
  // A `subtype: "success"` result, so not `isError`, and sixteen turns.
  const refused = {
    terminalReason: "tool_deferred_unavailable",
    apiDurationMs: 0,
    tokens: 0,
    startupFailureReason: null,
    stdoutLines: 1,
    isError: false,
    resultTurns: 16,
  };

  it("holds for the measured refusal, whose cost did not move", () => {
    assert.equal(refusedWithoutApiCall(refused, 0, null, true), true);
  });

  // Each of these is a cycle that may have bought something, and a refund of
  // one lets a run's cycle cap be spent past without the guard seeing it.
  for (const [what, res, cost] of [
    ["an API call was timed", { ...refused, apiDurationMs: 1 }, 0],
    ["the API duration was not reported", { ...refused, apiDurationMs: null }, 0],
    ["tokens were counted", { ...refused, tokens: 1 }, 0],
    ["the cycle's cost moved", refused, 0.000001],
    ["the reason is another one", { ...refused, terminalReason: "api_error" }, 0],
    ["no reason was given", { ...refused, terminalReason: null }, 0],
  ] as const) {
    it(`is false when ${what}`, () => {
      assert.equal(refusedWithoutApiCall(res, cost, null, true), false);
    });
  }

  // `startupFailureSentence`'s answer for the cycle, which the loop settles
  // once and which is null for a provider the shapes were not measured on.
  const SENTENCE = "Error: Invalid MCP configuration: MCP config is not a valid JSON";

  describe("for a startup failure the CLI wrote as a result", () => {
    const result = {
      terminalReason: null,
      apiDurationMs: 0,
      tokens: 0,
      startupFailureReason: "config_file_invalid",
      stdoutLines: 1,
      isError: true,
      resultTurns: 0,
    };
    // The fresh start plan e8 also captured. On a resume, the same result
    // without its reason is a resume refused before its first turn, which is
    // the arm below and not this one.
    const resumed = false;

    it("holds when the result reports no API time, no tokens and no cost", () => {
      assert.equal(refusedWithoutApiCall(result, 0, SENTENCE, resumed), true);
    });

    for (const [what, res, cost, sentence] of [
      ["an API call was timed", { ...result, apiDurationMs: 1 }, 0, SENTENCE],
      ["the API duration was not reported", { ...result, apiDurationMs: null }, 0, SENTENCE],
      ["tokens were counted", { ...result, tokens: 1 }, 0, SENTENCE],
      ["the cycle's cost moved", result, 0.000001, SENTENCE],
      ["the CLI named no startup failure", { ...result, startupFailureReason: null }, 0, SENTENCE],
      ["the loop did not take it for a startup failure", result, 0, null],
    ] as const) {
      it(`is false when ${what}`, () => {
        assert.equal(refusedWithoutApiCall(res, cost, sentence, resumed), false);
      });
    }
  });

  describe("for a startup failure written to stderr alone", () => {
    // No result, so no figure: every one is zero because nothing was said, and
    // what stands in for a measurement is that no line reached stdout.
    const stderrOnly = {
      terminalReason: null,
      apiDurationMs: null,
      tokens: 0,
      startupFailureReason: null,
      stdoutLines: 0,
      isError: false,
      resultTurns: null,
    };

    it("holds when nothing reached stdout", () => {
      assert.equal(refusedWithoutApiCall(stderrOnly, 0, SENTENCE, false), true);
    });

    for (const [what, res, cost, sentence] of [
      ["a line reached stdout", { ...stderrOnly, stdoutLines: 1 }, 0, SENTENCE],
      ["tokens were counted", { ...stderrOnly, tokens: 1 }, 0, SENTENCE],
      ["the cycle's cost moved", stderrOnly, 0.000001, SENTENCE],
      ["the loop did not take it for a startup failure", stderrOnly, 0, null],
    ] as const) {
      it(`is false when ${what}`, () => {
        assert.equal(refusedWithoutApiCall(res, cost, sentence, false), false);
      });
    }
  });

  describe("for a resume refused before its first turn", () => {
    // Plan e10: an empty, non-JSON or unreadable transcript, or the line the CLI
    // appends when the model ends the conversation. It names no startup failure,
    // so `startupFailureSentence` is null for it.
    const refusedResume = {
      terminalReason: null,
      apiDurationMs: 0,
      tokens: 0,
      startupFailureReason: null,
      stdoutLines: 1,
      isError: true,
      resultTurns: 0,
    };

    it("holds when the result reports no API time, no tokens and no cost", () => {
      assert.equal(refusedWithoutApiCall(refusedResume, 0, null, true), true);
    });

    for (const [what, res, cost, resumed] of [
      ["an API call was timed", { ...refusedResume, apiDurationMs: 1 }, 0, true],
      ["the API duration was not reported", { ...refusedResume, apiDurationMs: null }, 0, true],
      ["tokens were counted", { ...refusedResume, tokens: 1 }, 0, true],
      ["the cycle's cost moved", refusedResume, 0.000001, true],
      ["a turn was taken", { ...refusedResume, resultTurns: 1 }, 0, true],
      ["no turn count was reported", { ...refusedResume, resultTurns: null }, 0, true],
      ["the result is not an error", { ...refusedResume, isError: false }, 0, true],
      ["the cycle resumed nothing", refusedResume, 0, false],
      [
        "it names a startup failure the loop did not take",
        { ...refusedResume, startupFailureReason: "config_file_invalid" },
        0,
        true,
      ],
    ] as const) {
      it(`is false when ${what}`, () => {
        assert.equal(refusedWithoutApiCall(res, cost, null, resumed), false);
      });
    }
  });
});

describe("exitStopReason with the CLI's sentence", () => {
  it("quotes it on the plain exit, for either CLI", () => {
    assert.equal(
      exitStopReason("claude", 1, null, "Error: Settings file not found: /x/y"),
      "Claude Code exited with code 1 and said: “Error: Settings file not found: /x/y”.",
    );
    assert.equal(
      exitStopReason("codex", 2, null, "boom"),
      "Codex exited with code 2 and said: “boom”.",
    );
  });

  it("is unchanged without one", () => {
    assert.equal(exitStopReason("claude", 1, null), "Claude Code exited with code 1.");
    assert.equal(exitStopReason("claude", 1, null, null), "Claude Code exited with code 1.");
  });

  it("leaves a failed resume naming the hand command alone without one", () => {
    assert.equal(
      exitStopReason("claude", 1, "sess-1"),
      "Could not resume this run's Claude Code session (exit 1). Its work is still on disk; pick it up by hand with: claude --resume sess-1",
    );
  });

  // The sentence used to be thrown away here, on the reasoning that the hand
  // command answers a different question. It does, which is why the command
  // stays first and whole and the sentence is a second one after it. It was
  // pinned with "No conversation found", which has its own reason below, so the
  // Claude case now uses a sentence of the CLI's that has not been measured to
  // make a hand-resume fail the same way.
  it("quotes it after the hand command on a failed resume, for either CLI", () => {
    assert.equal(
      exitStopReason("claude", 1, "sess-1", "Session is locked by another process"),
      "Could not resume this run's Claude Code session (exit 1). Its work is still on disk; pick it up by hand with: claude --resume sess-1. Claude Code said: “Session is locked by another process”.",
    );
    assert.equal(
      exitStopReason("codex", 1, "thread-1", "boom"),
      "Could not resume this run's Codex session (exit 1). Its work is still on disk; pick it up by hand with: codex resume thread-1. Codex said: “boom”.",
    );
  });
});

// 2.1.319, plan e10, and `claude --resume <id>` driven interactively under
// `script` against the same two transcripts (2026-11-09): an empty file printed
// "No conversation found with session ID: <id>" and exited 1; a transcript with
// the `ended-by-model` line loaded, and the first prompt was answered with
// "Claude ended this conversation. Start a new session (or /clear) to continue."
// with no API reachable. So for these two sentences the hand command the stop
// reason used to lead with is not a way back, and the reason says how to start
// over instead.
describe("exitStopReason when the CLI will not continue the session", () => {
  const startOver =
    "Its work is still on disk. To start the task over, use “Start another like this” on this run's page: it opens the new-run form with the same task, folder and limits.";
  for (const [what, sentence] of [
    ["an empty, non-JSON or unreadable transcript", noConversation("sess-1")],
    ["a conversation the model ended", ENDED_BY_MODEL],
  ] as const) {
    it(`says so, and how to start over, for ${what}`, () => {
      const reason = exitStopReason("claude", 1, "sess-1", sentence);
      assert.equal(
        reason,
        `Claude Code cannot resume this run's session sess-1 (exit 1), and picking the run up again or resuming it by hand would end the same way. ${startOver} Claude Code said: “${sentence}”.`,
      );
      assert.ok(!reason.includes("claude --resume"), reason);
    });
  }

  it("is found in a sentence that carries more than the CLI's own", () => {
    // `resultErrorsSentence` joins every entry of `errors` with a space, and
    // nothing says the refusal is the first entry.
    const reason = exitStopReason("claude", 1, "sess-1", `Another entry. ${noConversation("sess-1")}`);
    assert.ok(!reason.includes("claude --resume"), reason);
    assert.ok(reason.includes("Start another like this"), reason);
  });

  it("is only for Claude Code, whose sentences these are", () => {
    assert.equal(
      exitStopReason("codex", 1, "thread-1", noConversation("thread-1")),
      "Could not resume this run's Codex session (exit 1). Its work is still on disk; pick it up by hand with: codex resume thread-1. Codex said: “No conversation found with session ID: thread-1”.",
    );
  });

  it("is only for a resume: a cycle that resumed nothing says what it says", () => {
    assert.equal(
      exitStopReason("claude", 1, null, noConversation("sess-1")),
      "Claude Code exited with code 1 and said: “No conversation found with session ID: sess-1”.",
    );
  });
});
