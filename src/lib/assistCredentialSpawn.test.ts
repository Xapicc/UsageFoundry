import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ReviewRow } from "./review";

/**
 * What `spawnAssist` hands its child, asked of the child.
 *
 * `assistCredentialPipes` is pure and `review.test.ts` pins it, but the pipes
 * only protect anything if the spawn uses what it returns: `env: credentials.env`
 * and the `stdio` slots behind it. Changing that line back to `env` leaves
 * `assistCredentialPipes` right, every pure test green, and a reviewer's or
 * validator's `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` in an
 * environment that a committed `envlnk -> /proc/self/environ` and one `grep -R`
 * read back (`docs/agent/security/assist-read-boundary.md`). The assist still
 * completes, so nothing else notices.
 *
 * Driven through `startAssist` with a stand-in `claude` that writes down, from
 * its own side, which variables it was started with and what each credential
 * descriptor yields. Reading it from the child is the only way to see what the
 * spawn actually did: the argv and the row are the same either way.
 *
 * The last case reads the argv from the same side, for the same reason:
 * `assistMcpArgs` is pure and `review.test.ts` pins it, and the flag only keeps
 * a checkout's `.mcp.json` server from starting if the spawn puts it before
 * the `--` that ends the options (`docs/agent/security/assist-mcp-servers.md`).
 *
 * The second case is the line beside the write: a child that exits without
 * reading makes the parent's write fail with EPIPE, and an unhandled stream
 * error takes the server down. The value has to be larger than the socket
 * buffer the pipe sits on, or the whole of it is accepted before the child is
 * gone and the handler is never reached.
 *
 * Its own file, with `DATA_DIR` named before the first import, for
 * `loopMergeOwnership.test.ts`'s reason.
 */

let review: typeof import("./review");
let orchestrator: typeof import("./orchestrator");
let database: typeof import("./db");
let root: string;

const API_KEY = "sk-ant-fake-api-key-for-the-pipe-test";
const OAUTH_TOKEN = "sk-ant-oat-fake-oauth-token-for-the-pipe-test";
const CREDENTIAL_NAMES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
/** Several times a unix socket's send buffer (`net.core.wmem_default`, 224 KiB here), so a write cannot finish before the child is gone. */
const UNREAD_API_KEY = "k".repeat(1024 * 1024);

const workspace = () => path.join(root, "workspace");
const observedFile = () => path.join(root, "observed.json");
const modeFile = () => path.join(root, "stub-mode");

interface Observed {
  env: Record<string, string>;
  descriptors: Record<string, string>;
  /** What each descriptor yielded, keyed by the variable that named it. */
  read: Record<string, string>;
  argv: string[];
  timedOut?: boolean;
}

/**
 * A `claude` that says what it was handed. In `read` mode it drains every
 * descriptor a `*_FILE_DESCRIPTOR` variable names, as the CLI does; in
 * `ignore` mode it touches none of them and exits at once.
 *
 * The reads are asynchronous and behind a watchdog: a spawn that never closed
 * the pipe would otherwise leave a blocked `read` and a stray process behind.
 */
function writeStub(): string {
  const stub = path.join(root, "claude-stub.js");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require("node:fs");
const mode = fs.readFileSync(${JSON.stringify(modeFile())}, "utf8").trim();
const reply = () =>
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0 }) + "\\n");

if (mode === "ignore") {
  reply();
} else {
  const descriptors = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.endsWith("_FILE_DESCRIPTOR")) descriptors[name] = value;
  }
  const record = (read, timedOut) =>
    fs.writeFileSync(${JSON.stringify(observedFile())}, JSON.stringify({ env: process.env, descriptors, read, timedOut, argv: process.argv.slice(2) }));

  const drain = (fd) =>
    new Promise((resolve) => {
      const chunks = [];
      const stream = fs.createReadStream("", { fd, autoClose: false });
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      stream.on("error", (err) => resolve("error:" + err.code));
    });

  setTimeout(() => {
    record({}, true);
    process.exit(1);
  }, 10000).unref();

  Promise.all(Object.entries(descriptors).map(async ([name, fd]) => [name, await drain(Number(fd))])).then((pairs) => {
    record(Object.fromEntries(pairs), false);
    reply();
  });
}
`,
    { mode: 0o755 },
  );
  return stub;
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-assist-credential-spawn-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  // `planUsage` looks for an OAuth token here, and a unit test must not send a
  // request on the operator's own credential.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = workspace();
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = writeStub();
  fs.mkdirSync(path.join(workspace(), "project"), { recursive: true });

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  assert.equal(config.CLAUDE_BIN, process.env.CLAUDE_BIN);

  database = await import("./db");
  orchestrator = await import("./orchestrator");
  review = await import("./review");
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function runRow() {
  const runId = `run-${Math.random().toString(36).slice(2, 10)}`;
  database
    .db()
    .prepare(
      "INSERT INTO runs (id, folder, prompt, status, budget, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(runId, path.join(workspace(), "project"), "work", "completed", "{}", Date.now());
  const run = orchestrator.getRun(runId);
  assert.ok(run, "the fixture run was not stored");
  return run;
}

/**
 * Start a review with the two credentials in the server's own environment, and
 * restore that environment before anything else can run.
 *
 * The spawn is synchronous inside `startAssist` (`spawnAssist` says so), so the
 * window is closed by the time it returns. Kept that short because
 * `UNREAD_API_KEY` is longer than the 128 KB one argument or variable may be:
 * any child this process started while it was set, a `git` included, would be
 * refused with `E2BIG`.
 */
function startWithCredentials(env: { apiKey: string; oauthToken: string }): string {
  const run = runRow();
  const saved = CREDENTIAL_NAMES.map((name) => [name, process.env[name]] as const);
  process.env.ANTHROPIC_API_KEY = env.apiKey;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = env.oauthToken;
  try {
    const started = review.startAssist({
      run,
      kind: "review",
      cwd: path.join(workspace(), "project"),
      permissionMode: "plan",
      prompt: "look at it",
    });
    assert.ok(started.ok, JSON.stringify(started));
    return started.id;
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function settled(assistId: string): Promise<ReviewRow> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const row = review.getAssist(assistId);
    if (row && row.status !== "running") return row;
    assert.ok(Date.now() < deadline, "the assist never settled");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("the credentials spawnAssist hands its child", () => {
  it("arrive on fds 3 and 4 and in no variable of the child's environment", async () => {
    fs.writeFileSync(modeFile(), "read");
    fs.rmSync(observedFile(), { force: true });
    const row = await settled(startWithCredentials({ apiKey: API_KEY, oauthToken: OAUTH_TOKEN }));

    assert.equal(row.status, "completed", row.error ?? "the assist did not complete");
    const seen = JSON.parse(fs.readFileSync(observedFile(), "utf8")) as Observed;
    assert.notEqual(seen.timedOut, true, "a descriptor never reached end of file");

    // From the child's side, which is where a link to /proc/self/environ reads.
    for (const name of CREDENTIAL_NAMES) {
      assert.equal(name in seen.env, false, `${name} is in the child's environment`);
    }
    const environment = JSON.stringify(seen.env);
    assert.equal(environment.includes(API_KEY), false, "the API key is in a variable of the child's");
    assert.equal(environment.includes(OAUTH_TOKEN), false, "the OAuth token is in a variable of the child's");

    assert.deepEqual(seen.descriptors, {
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3",
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "4",
    });
    assert.deepEqual(seen.read, {
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: API_KEY,
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: OAUTH_TOKEN,
    });
  });

  it("do not take the server down when the child exits without reading one", async () => {
    fs.writeFileSync(modeFile(), "ignore");
    // The listener is only to say what happened: `node:test` fails the file on
    // an uncaught exception either way, with less to read.
    const uncaught: Error[] = [];
    const record = (err: Error) => void uncaught.push(err);
    process.on("uncaughtException", record);
    try {
      const row = await settled(startWithCredentials({ apiKey: UNREAD_API_KEY, oauthToken: OAUTH_TOKEN }));
      // The failed write lands on a later tick than the exit that caused it.
      await new Promise((resolve) => setTimeout(resolve, 200));

      assert.deepEqual(
        uncaught.map((err) => err.message),
        [],
        "a credential pipe's write error was left unhandled",
      );
      assert.equal(row.status, "completed", row.error ?? "the assist did not complete");
    } finally {
      process.off("uncaughtException", record);
    }
  });
});

describe("the argv spawnAssist hands its child", () => {
  it("refuses every MCP server, with the flag among the options and no config beside it", async () => {
    fs.writeFileSync(modeFile(), "read");
    fs.rmSync(observedFile(), { force: true });
    const row = await settled(startWithCredentials({ apiKey: API_KEY, oauthToken: OAUTH_TOKEN }));

    assert.equal(row.status, "completed", row.error ?? "the assist did not complete");
    const { argv } = JSON.parse(fs.readFileSync(observedFile(), "utf8")) as Observed;
    const flag = argv.indexOf("--strict-mcp-config");
    // Not the whole argv in the message: its `--settings` carries the spawn environment's pins.
    assert.notEqual(flag, -1, "the argv has no --strict-mcp-config");
    // After the separator it would be the prompt's own text, and a checkout's
    // server would start.
    assert.ok(flag < argv.indexOf("--"), "--strict-mcp-config is after the -- that ends the options");
    assert.equal(argv.includes("--mcp-config"), false, "a --mcp-config names a server the judge would start");
  });
});
