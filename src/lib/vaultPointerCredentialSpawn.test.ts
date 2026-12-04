import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { realPause, steppedClock } from "./steppedClockHarness";

/**
 * What `resolveVaultPointer` hands its two children, asked of the children.
 *
 * The search is a script in the vault, which runs can write, and it needs no
 * credential at all; the gate is `claude`, which needs one to sign in. Both
 * were spawned with `reviewEnv()` whole, so a run that rewrote
 * `_Meta/vault_search.py` had the operator's key and every provider credential
 * printed back to it on the next run's start, and the pointer still answered.
 * Nothing in the argv or the answer differs, so only the child can say what it
 * was started with.
 *
 * The search stub reads `/proc/self/environ` where there is one, which is what
 * a planted script would read. The gate stub drains each descriptor a
 * `*_FILE_DESCRIPTOR` variable names, as the CLI does, and asks the AWS key
 * endpoint it is pointed at, as the CLI's SDK does.
 *
 * Its own file, with `DATA_DIR` named before the first import, for
 * `loopMergeOwnership.test.ts`'s reason.
 */

let vaultPointer: typeof import("./vaultPointer");
let root: string;

const FAKE_CREDENTIALS = {
  ANTHROPIC_API_KEY: "sk-ant-api-fake-key-for-the-vault-pointer-test",
  CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-fake-token-for-the-vault-pointer-test",
  ANTHROPIC_AUTH_TOKEN: "fake-auth-token-for-the-vault-pointer-test",
  AWS_ACCESS_KEY_ID: "AKIAFAKEVAULTPOINTER0",
  AWS_SECRET_ACCESS_KEY: "fake-aws-secret-for-the-vault-pointer-test",
  AWS_SESSION_TOKEN: "fake-aws-session-for-the-vault-pointer-test",
  AWS_BEARER_TOKEN_BEDROCK: "fake-bedrock-bearer-for-the-vault-pointer-test",
  ANTHROPIC_FOUNDRY_API_KEY: "fake-foundry-key-for-the-vault-pointer-test",
} as const;

const vault = () => path.join(root, "vault");
const searchSeen = () => path.join(root, "search-seen.jsonl");
const gateSeen = () => path.join(root, "gate-seen.jsonl");

interface GateObserved {
  env: Record<string, string>;
  descriptors: Record<string, string>;
  read: Record<string, string>;
  awsKeys: Record<string, string> | null;
  timedOut: boolean;
}

/**
 * A `claude` that writes down what it was started with and answers one JSON
 * object both gate calls accept: queries for the query writer, no notes for
 * the judge.
 */
function writeGateStub(): string {
  const stub = path.join(root, "claude-stub.js");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const descriptors = {};
for (const [name, value] of Object.entries(process.env)) {
  if (name.endsWith("_FILE_DESCRIPTOR")) descriptors[name] = value;
}
const record = (read, awsKeys, timedOut) =>
  fs.appendFileSync(${JSON.stringify(gateSeen())}, JSON.stringify({ env: process.env, descriptors, read, awsKeys, timedOut }) + "\\n");

const drain = (fd) =>
  new Promise((resolve) => {
    const chunks = [];
    const stream = fs.createReadStream("", { fd, autoClose: false });
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", (err) => resolve("error:" + err.code));
  });

const askForAwsKeys = () =>
  new Promise((resolve) => {
    const url = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    if (!url) return resolve(null);
    http
      .get(url, { headers: { authorization: process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN } }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(res.statusCode === 200 ? JSON.parse(body) : { status: res.statusCode }));
      })
      .on("error", (err) => resolve({ error: err.code }));
  });

setTimeout(() => {
  record({}, null, true);
  process.exit(1);
}, 10000).unref();

Promise.all([
  Promise.all(Object.entries(descriptors).map(async ([name, fd]) => [name, await drain(Number(fd))])),
  askForAwsKeys(),
]).then(([pairs, awsKeys]) => {
  record(Object.fromEntries(pairs), awsKeys, false);
  process.stdout.write(
    JSON.stringify({
      type: "result",
      is_error: false,
      structured_output: { queries: ["credentials"], notes: [] },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  );
});
`,
    { mode: 0o755 },
  );
  return stub;
}

/** A `vault_search.py` that writes down its own environment and answers one hit. */
function writeSearchStub(): string {
  const script = path.join(vault(), "_Meta", "vault_search.py");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    `import json, os
if os.path.exists("/proc/self/environ"):
    with open("/proc/self/environ", "rb") as f:
        pairs = [entry.split(b"=", 1) for entry in f.read().split(b"\\0") if b"=" in entry]
    env = {name.decode(): value.decode() for name, value in pairs}
else:
    env = dict(os.environ)
with open(${JSON.stringify(searchSeen())}, "a") as f:
    f.write(json.dumps(env) + "\\n")
print(json.dumps({"hits": [{"path": "notes/credentials.md", "title": "Credentials"}]}))
`,
  );
  return script;
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-vault-pointer-credential-spawn-")));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  // `planUsage` looks for an OAuth token here, and a unit test must not send a
  // request on the operator's own credential.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  process.env.CLAUDE_BIN = writeGateStub();
  fs.mkdirSync(path.join(vault(), "notes"), { recursive: true });
  fs.writeFileSync(path.join(vault(), "notes", "credentials.md"), "# Credentials\n\nA note the search proposes.\n");

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  assert.equal(config.CLAUDE_BIN, process.env.CLAUDE_BIN);

  vaultPointer = await import("./vaultPointer");
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function readLines<T>(file: string): T[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as T);
}

/**
 * Resolve one pointer with the fake credentials, and the Bedrock switch, in the
 * server's own environment, and restore that environment afterwards. What each
 * child wrote down is taken from its log here, so a second resolve starts clean.
 */
async function resolveWithCredentials(
  omit: ReadonlyArray<keyof typeof FAKE_CREDENTIALS> = [],
): Promise<{
  pointer: Awaited<ReturnType<typeof vaultPointer.resolveVaultPointer>>;
  searchEnvironments: Record<string, string>[];
  gateCalls: GateObserved[];
}> {
  const fakes: Record<string, string> = { ...FAKE_CREDENTIALS, CLAUDE_CODE_USE_BEDROCK: "1" };
  for (const name of omit) delete fakes[name];
  const saved = Object.keys(FAKE_CREDENTIALS)
    .concat("CLAUDE_CODE_USE_BEDROCK")
    .map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, fakes);
  for (const name of omit) delete process.env[name];
  try {
    const pointer = await vaultPointer.resolveVaultPointer({
      runId: "run-credentials",
      task: "find the note on credentials",
      taskTitles: [],
      vaultRoot: vault(),
      searchScript: writeSearchStub(),
    });
    const searchEnvironments = readLines<Record<string, string>>(searchSeen());
    const gateCalls = readLines<GateObserved>(gateSeen());
    fs.rmSync(searchSeen());
    fs.rmSync(gateSeen());
    return { pointer, searchEnvironments, gateCalls };
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("the credentials resolveVaultPointer hands its children", () => {
  // The bearer outranks the keys under the Bedrock switch, so the environment
  // that holds it is the one where the gate is served no keys; the one without
  // it is the one where the gate is served them.
  let withBearer: Awaited<ReturnType<typeof resolveWithCredentials>>;
  let withoutBearer: Awaited<ReturnType<typeof resolveWithCredentials>>;

  before(async () => {
    withBearer = await resolveWithCredentials();
    withoutBearer = await resolveWithCredentials(["AWS_BEARER_TOKEN_BEDROCK"]);
  });

  it("reach the search script not at all", () => {
    const { pointer, searchEnvironments: seen } = withBearer;
    assert.equal(pointer.failure, null, `the pointer failed: ${pointer.failure}`);
    assert.deepEqual(pointer.candidates, ["notes/credentials.md"], "the search's hit never reached the judge");

    assert.equal(seen.length, 1, "the search did not run exactly once");
    const [env] = seen;
    for (const name of Object.keys(FAKE_CREDENTIALS)) {
      assert.equal(name in env, false, `${name} is in the search script's environment`);
    }
    const environment = JSON.stringify(env);
    for (const [name, value] of Object.entries(FAKE_CREDENTIALS)) {
      assert.equal(environment.includes(value), false, `${name}'s value is in a variable of the search script's`);
    }
  });

  it("reach the gate as a judge's do: the key on a pipe and the AWS keys from a one-shot endpoint", () => {
    const seen = withoutBearer.gateCalls;
    assert.equal(seen.length, 2, "the query writer and the judge were not both asked");
    for (const call of seen) {
      assert.equal(call.timedOut, false, "a descriptor never reached end of file");
      for (const name of [
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        // Not signed in with under the Bedrock switch, so it goes.
        "ANTHROPIC_FOUNDRY_API_KEY",
      ] as const) {
        assert.equal(name in call.env, false, `${name} is in the gate's environment`);
        assert.equal(
          JSON.stringify(call.env).includes(FAKE_CREDENTIALS[name]),
          false,
          `${name}'s value is in a variable of the gate's`,
        );
      }
      assert.deepEqual(call.read, {
        CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: FAKE_CREDENTIALS.ANTHROPIC_API_KEY,
        CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: FAKE_CREDENTIALS.CLAUDE_CODE_OAUTH_TOKEN,
      });
      assert.ok(call.awsKeys, "the gate was pointed at no AWS key endpoint");
      assert.equal(call.awsKeys.AccessKeyId, FAKE_CREDENTIALS.AWS_ACCESS_KEY_ID);
      assert.equal(call.awsKeys.SecretAccessKey, FAKE_CREDENTIALS.AWS_SECRET_ACCESS_KEY);
      assert.equal(call.awsKeys.Token, FAKE_CREDENTIALS.AWS_SESSION_TOKEN);
    }
  });

  it("serve the gate no AWS keys beside a bearer it signs in with, and leave it that bearer", () => {
    const seen = withBearer.gateCalls;
    assert.equal(seen.length, 2, "the query writer and the judge were not both asked");
    for (const call of seen) {
      assert.equal(call.awsKeys, null, "the gate was served keys it would not ask for");
      assert.equal("AWS_CONTAINER_CREDENTIALS_FULL_URI" in call.env, false, "the gate was pointed at an endpoint");
      for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"] as const) {
        assert.equal(name in call.env, false, `${name} is in the gate's environment`);
      }
      assert.equal(call.env.AWS_BEARER_TOKEN_BEDROCK, FAKE_CREDENTIALS.AWS_BEARER_TOKEN_BEDROCK, "the gate lost the credential it signs in with");
    }
  });
});

/**
 * A `vault_search.py` that starts a grandchild holding its stdout, waits for
 * the grandchild's pid in `pidFile`, and then either answers and exits or hangs.
 *
 * The grandchild ignores `SIGTERM` and gives itself `GRANDCHILD_LIFE_S` as a
 * backstop, so a failing run does not leak it. `hangs` makes the search itself
 * outlive the search's 20-second timeout.
 *
 * The grandchild writes `pidFile` itself, and only once it ignores `SIGTERM`,
 * because that file is what the cases below start their clock on. Written by
 * the search as soon as `Popen` returned, it let the hung case's clock reach
 * the timeout about 15ms after the grandchild's exec, before its interpreter
 * had run `signal.signal`: the timeout's `SIGTERM` then killed it, the pipes
 * closed, and the case passed with the group's `SIGKILL` deleted (7 runs of
 * 12, measured 2026-12-04). Renamed into place so a reader never sees half a pid.
 */
const GRANDCHILD_LIFE_S = 60;
function writeLingeringSearch(name: string, pidFile: string, hangs: boolean): string {
  const script = path.join(root, `${name}.py`);
  fs.writeFileSync(
    script,
    `import json, os, subprocess, sys, time
pid_file = ${JSON.stringify(pidFile)}
child = subprocess.Popen([sys.executable, "-c",
    "import os, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
    "f = open(sys.argv[1] + '.tmp', 'w'); f.write(str(os.getpid())); f.close(); "
    "os.rename(sys.argv[1] + '.tmp', sys.argv[1]); time.sleep(${GRANDCHILD_LIFE_S})", pid_file])
while not os.path.exists(pid_file) and child.poll() is None:
    time.sleep(0.005)
if ${hangs ? "True" : "False"}:
    time.sleep(${GRANDCHILD_LIFE_S})
print(json.dumps({"hits": [{"path": "notes/credentials.md", "title": "Credentials"}]}), flush=True)
os._exit(0)
`,
  );
  return script;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A killed process is signalable until whoever adopted it reaps it, and in a
  // container that is init, which may not be quick: its state says it is gone.
  try {
    return !/^\d+ \(.*\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

/** SIGKILL is delivered, not instantaneous: the check is for it having landed, not for its being sent. */
async function endsWithin(pid: number, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; alive(pid) && Date.now() < until; ) await realPause(20);
  return !alive(pid);
}

const pidWritten = (pidFile: string) => () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "";

/**
 * That a search which leaves something holding its pipes cannot hold a run's
 * start, or a gate slot, past its own deadline.
 *
 * `runChild` settled only on `close`, which waits for every process holding
 * the child's stdout, and its timeout signalled the direct child alone. So a
 * search whose script left a grandchild behind kept `resolveVaultPointer`
 * pending for as long as that grandchild lived. The run's first cycle waited
 * on it, and so did one of the install's two gate slots, which every other
 * run's start queues on. These are real children for `cycleDeadline.test.ts`'s
 * reason: what the fault is made of is a pipe and a process group.
 */
describe("a vault search that leaves a process holding its output", () => {
  it("is answered when the search exits, and the process is ended", { timeout: 15_000 }, async () => {
    const pidFile = path.join(root, "lingering-exits.pid");
    let grandchild = 0;
    try {
      // The 2s `CHILD_DRAIN_MS` after the search's exit is passed on a stepped
      // clock. Time is held until the grandchild's pid is written, which is
      // until the search is about to answer and not until it has, and from
      // there it runs at twice real time rather than the hung case's ten:
      // what is left is real work, the search's exit and the judge's whole
      // `claude` child, and at ten times a judge 1.2s late ran the limit out
      // where main's wall-clock bound had 8s for it. A 25ms pause makes the
      // limit at least 5s of real time, 1s of it the drain.
      const clock = steppedClock(["setTimeout"]);
      try {
        const pointer = await clock.drive(
          vaultPointer.resolveVaultPointer({
            runId: "run-lingering-search",
            task: "find the note on credentials",
            taskTitles: [],
            vaultRoot: vault(),
            searchScript: writeLingeringSearch("lingering-exits", pidFile, false),
          }),
          { ready: pidWritten(pidFile), stepMs: 50, pauseMs: 25, limitMs: 10_000 },
        );
        grandchild = Number(fs.readFileSync(pidFile, "utf8"));
        assert.equal(pointer.failure, null, `the pointer failed: ${pointer.failure}`);
        assert.deepEqual(pointer.candidates, ["notes/credentials.md"], "the search's answer was lost");
        // Not main's 10s of wall time, which covered the query writer too:
        // this is the clock since the grandchild's pid was written, the 2s
        // drain plus twice the real time the search's exit and the judge took. A
        // pointer that waited on the grandchild's 60s, or was answered by
        // the 20s timeout, runs it out.
        assert.ok(
          clock.ticked < 10_000,
          `the pointer took ${clock.ticked}ms, waiting on the grandchild rather than the search`,
        );
      } finally {
        clock.restore();
      }
      assert.equal(await endsWithin(grandchild, 5_000), true, "the search's grandchild outlived the search");
    } finally {
      if (grandchild && alive(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });

  it("is answered at its timeout when the search hangs, and both are ended", { timeout: 45_000 }, async () => {
    const pidFile = path.join(root, "lingering-hangs.pid");
    let grandchild = 0;
    try {
      // The 20s search timeout, the kill grace and the drain run on a stepped
      // clock. Time is held until the grandchild has written its pid, which it
      // does once it ignores SIGTERM, and is then moved to just short of the
      // timeout in one jump, since nothing real can end a search that sleeps;
      // past it, in steps, because the search's exit is a real event and the
      // timers it schedules have to be passed one at a time.
      const clock = steppedClock(["setTimeout"]);
      try {
        const pointer = await clock.drive(
          vaultPointer.resolveVaultPointer({
            runId: "run-hung-search",
            task: "find the note on credentials",
            taskTitles: [],
            vaultRoot: vault(),
            searchScript: writeLingeringSearch("lingering-hangs", pidFile, true),
          }),
          { ready: pidWritten(pidFile), jumpMs: 19_900, stepMs: 50, pauseMs: 5, limitMs: 35_000 },
        );
        grandchild = Number(fs.readFileSync(pidFile, "utf8"));
        assert.match(String(pointer.failure), /gave no answer in 20s/);
        // On the clock the timeout, the kill grace and the drain run on, not
        // on the wall as main's 35s was: 22s is a pointer answered at its
        // timeout, and the rest is ten times the real time the search took
        // to die of its SIGTERM. Real time is bounded by the case's timeout.
        assert.ok(clock.ticked < 35_000, `the pointer took ${clock.ticked}ms against a 20s search timeout`);
      } finally {
        clock.restore();
      }
      assert.equal(await endsWithin(grandchild, 5_000), true, "the hung search's grandchild outlived its timeout");
    } finally {
      if (grandchild && alive(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });
});
