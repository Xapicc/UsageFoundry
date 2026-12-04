import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * A turn's stream is read whether or not anybody is watching it.
 *
 * `runOrchestratorChild` folds every stdout line into the turn's accumulator,
 * and the verdict — the reply, the session id, the reported cost — is read off
 * that accumulator when the child exits. The fold used to be an argument of the
 * optional `onProgress` call, so it ran only for a caller that passed one. The
 * chat does; a workflow's orchestrator block does not, and every block turn
 * measured in this install (53 that emitted runs, 2026-09-21 to 2026-10-07)
 * settled `The chat produced no readable output (exit 0).` with no reply and
 * `cost_unreported` set, over a child that had printed a valid `result`. The
 * only existing test that starts a real block child, `blockStartupGit.test.ts`,
 * stubs a valid stream and then asserts about the argv alone, which is how it
 * passed.
 *
 * Its own file with the environment set before anything is required, for
 * `promptArgv.test.ts`'s reason: `config.ts` fixes `DATA_DIR` and `CLAUDE_BIN`
 * at module load.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-block-turn-reading-")));

const SESSION = "stub-session-reading";

const STUB = `#!/usr/bin/env node
const session = ${JSON.stringify(SESSION)};
// What the child was spawned with, for the cases that read the argv and env.
require("node:fs").writeFileSync(
  ${JSON.stringify(path.join(tmp, "spawn.json"))},
  JSON.stringify({ argv: process.argv.slice(2), env: process.env }),
);
const usage = { input_tokens: 10, output_tokens: 5 };
for (const event of [
  { type: "system", subtype: "init", session_id: session },
  { type: "assistant", session_id: session, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Started two runs." }], usage } },
  { type: "result", subtype: "success", is_error: false, session_id: session, result: "Started two runs.", num_turns: 1, total_cost_usd: 0.37, usage },
]) {
  process.stdout.write(JSON.stringify(event) + "\\n");
}
`;

const stub = path.join(tmp, "claude-reading-stub.js");
fs.writeFileSync(stub, STUB, { mode: 0o755 });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
process.env.CLAUDE_BIN = stub;

fs.mkdirSync(process.env.WORKSPACE_ROOT, { recursive: true });
// The sandbox fill writes placeholders into it and warns when it cannot.
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "run against the real database",
);

const { runOrchestratorChild } = require("./chat") as typeof import("./chat");
type TurnResult = import("./chat").TurnResult;
type ChatTurnAccumulator = import("./chatStream").ChatTurnAccumulator;

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function turn(
  onProgress?: (acc: ChatTurnAccumulator) => void,
  extra: { readOnly?: boolean; folder?: string } = {},
): Promise<TurnResult> {
  return new Promise<TurnResult>((resolve) =>
    runOrchestratorChild({
      ...extra,
      subject: { kind: "block", instanceId: "instance", nodeId: "node" },
      prompt: "Decide what to run.",
      appendSystemPrompt: "You are an orchestrator block.",
      maxBudgetUSD: null,
      idleTimeoutMs: 30_000,
      timedOutMessage: "The stub went silent.",
      onProgress,
      onSettle: resolve,
    }),
  );
}

interface Spawned {
  argv: string[];
  env: Record<string, string | undefined>;
}

/** Run one turn and return what the stub saw of its own argv and environment. */
async function spawnedWith(extra: { readOnly?: boolean }): Promise<Spawned> {
  const result = await turn(undefined, extra);
  assert.equal(result.status, "idle", `settled ${JSON.stringify(result)}`);
  return JSON.parse(fs.readFileSync(path.join(tmp, "spawn.json"), "utf8")) as Spawned;
}

/** The `sandbox.filesystem.allowWrite` of the child's one `--settings`, or null when it carries none. */
function allowWriteOf(spawned: Spawned): string[] | null {
  const settings = JSON.parse(spawned.argv[spawned.argv.indexOf("--settings") + 1]) as {
    sandbox?: { filesystem: { allowWrite: string[] } };
  };
  return settings.sandbox?.filesystem.allowWrite ?? null;
}

const MANAGED_SANDBOX_POLICY = JSON.stringify({
  sandbox: { enabled: true, filesystem: { denyRead: ["/secret"] } },
});

/**
 * Makes the install read as one with the given managed settings file (or none,
 * for `null`), for the length of `body`. `MANAGED_SETTINGS_PATH` is a constant
 * in `/etc`, so the read is answered here instead of asking the host, which may
 * have a real policy installed; every other read goes through untouched.
 */
async function withManagedSettings<T>(policy: string | null, body: () => Promise<T>): Promise<T> {
  const real = fs.readFileSync;
  fs.readFileSync = ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (target !== "/etc/claude-code/managed-settings.json") {
      return (real as (...a: unknown[]) => unknown)(target, ...rest);
    }
    if (policy === null) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${target}'`), { code: "ENOENT" });
    }
    return policy;
  }) as typeof fs.readFileSync;
  try {
    return await body();
  } finally {
    fs.readFileSync = real;
  }
}

describe("a read-only deciding turn", () => {
  const DENIED = ["--disallowedTools", "Edit", "Write", "MultiEdit", "NotebookEdit"];

  it("is denied the file tools on the argv, and the chat's argv is otherwise the same", async () => {
    // Compared on a stock install, where the write set is not rearranged: under
    // a managed sandbox policy a read-only turn drops the mount from it on
    // purpose (the case below asserts that), so a host with such a policy would
    // fail the deepEqual for a reason that has nothing to do with the deny list.
    const [chat, readOnly] = await withManagedSettings(null, async () => [
      await spawnedWith({}),
      await spawnedWith({ readOnly: true }),
    ]);
    assert.ok(!chat.argv.includes("--disallowedTools"), "the chat gained a deny list");
    const at = readOnly.argv.indexOf("--disallowedTools");
    assert.notEqual(at, -1, "no --disallowedTools on a read-only turn");
    assert.deepEqual(readOnly.argv.slice(at, at + DENIED.length), DENIED);
    assert.ok(readOnly.argv.includes("--allowedTools"), "the search allowlist went missing");
    // Everything else, mounts included: the turn still has to read them. The
    // capability config path is minted per turn, so it is masked in both.
    const mask = (argv: string[]) => argv.map((a) => a.replace(/uf-[^/\s"]+/g, "X"));
    assert.deepEqual(mask(readOnly.argv.filter((_, i) => i < at || i >= at + DENIED.length)), mask(chat.argv));
  });

  it("sets GIT_OPTIONAL_LOCKS=0, and the chat does not gain it", async () => {
    // The child inherits this process's environment, so a host that exports the
    // variable would make the chat-side assertion fail for the wrong reason.
    const inherited = process.env.GIT_OPTIONAL_LOCKS;
    delete process.env.GIT_OPTIONAL_LOCKS;
    try {
      const chat = await spawnedWith({});
      const readOnly = await spawnedWith({ readOnly: true });
      assert.equal(readOnly.env.GIT_OPTIONAL_LOCKS, "0");
      assert.equal(chat.env.GIT_OPTIONAL_LOCKS, undefined);
    } finally {
      if (inherited !== undefined) process.env.GIT_OPTIONAL_LOCKS = inherited;
    }
  });

  it("has no overlay on a stock install, where only the tool deny holds", async () => {
    // The arrangement is `none` (no managed file), which `sandboxOverlay`
    // answers with nothing at all. Layer 2 is absent there by design, and this
    // says so rather than skipping.
    const readOnly = await withManagedSettings(null, () => spawnedWith({ readOnly: true }));
    assert.equal(allowWriteOf(readOnly), null);
  });

  it("under a sandbox has no mount in its write set, and the chat has them", async () => {
    const mount = config.WORKSPACE_ROOT;
    assert.ok(fs.existsSync(mount), "the test mount must exist for --add-dir to list it");
    const [chat, readOnly] = await withManagedSettings(MANAGED_SANDBOX_POLICY, async () => [
      await spawnedWith({}),
      await spawnedWith({ readOnly: true }),
    ]);
    assert.ok(allowWriteOf(chat)?.includes(mount), `chat write set ${JSON.stringify(allowWriteOf(chat))}`);
    const writable = allowWriteOf(readOnly);
    assert.ok(writable, "a read-only turn under a sandbox lost its overlay, and so its confinement");
    assert.ok(!writable.includes(mount), `read-only write set ${JSON.stringify(writable)}`);
    assert.ok(writable.includes(config.CLAUDE_CONFIG_DIR));
    assert.ok(writable.includes(os.tmpdir()));
    assert.ok(readOnly.argv.includes(mount), "the mount must stay on --add-dir");
  });
});

describe("a child turn's verdict, read off its stream", () => {
  it("is the result's reply, session and cost when nobody watches the turn", async () => {
    const result = await turn();
    assert.equal(result.status, "idle", `settled ${JSON.stringify(result)}`);
    assert.equal(result.text, "Started two runs.");
    assert.equal(result.sessionId, SESSION);
    assert.equal(result.costUSD, 0.37, "the CLI's own figure, not the unreported shape");
    assert.equal(result.tokens, 15);
  });

  it("is the same when a caller does watch, and each line is read once", async () => {
    const seen: string[] = [];
    const result = await turn((acc) => seen.push(acc.text));
    assert.equal(result.status, "idle", `settled ${JSON.stringify(result)}`);
    assert.equal(result.text, "Started two runs.");
    assert.equal(result.costUSD, 0.37);
    // Three stream lines, one call each, and the assistant text appended once:
    // a line folded twice (once to read it, once more to hand it over) would
    // double the text, which `result.text` above is read off the `result` event
    // and so would not show.
    assert.equal(seen.length, 3);
    assert.equal(seen.at(-1), "Started two runs.");
  });
});
