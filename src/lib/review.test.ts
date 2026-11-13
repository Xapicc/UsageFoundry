import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { PINNED_CYCLE_ENV } from "./cycleInvocation";
import {
  assistAllowedTools,
  assistConfigRootArgs,
  assistCredentialPipes,
  assistMcpArgs,
  assistModel,
  assistProviderCredentials,
  assistSettingsArgs,
  assistToolUses,
  parseReviewOutput,
  reviewEnv,
  serveAwsKeysOnce,
  settleOnExit,
  type AssistPlace,
} from "./review";

/**
 * Covers the two readings of an assist's output (the CLI's own result object
 * and the tool calls on the way to it), `settleOnExit` and `assistModel`, and
 * only those.
 *
 * `parseReviewOutput`'s failure mode is the same one `spent_usd` guards against
 * elsewhere: a review that was billed and recorded at $0. Cost is read from
 * `total_cost_usd` — the CLI's own figure — and never re-derived from tokens,
 * so a shape this parser does not recognise is spend that silently vanishes.
 *
 * `settleOnExit` decides whether an assist ever ends, and it is the one thing
 * here that earns a *real* subprocess: the fault it guards against cannot be
 * reproduced without one, because pipes a grandchild holds open are the whole
 * mechanism. Wired to `close` alone — which is what this was — a review or a
 * conflict resolution whose answer is already sitting in the buffer never
 * lands: the row stays `running`, `assistRunning` refuses every further assist
 * for that run, and a resolution's throwaway checkout is left registered
 * mid-merge because `after` never runs.
 */

const ok = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "## What changed\nIt renamed a file.",
  total_cost_usd: 0.0421,
  usage: {
    input_tokens: 120,
    output_tokens: 80,
    cache_read_input_tokens: 9_000,
    cache_creation_input_tokens: 10,
  },
});

describe("parseReviewOutput", () => {
  it("takes the cost from the CLI and sums every token bucket", () => {
    const r = parseReviewOutput(ok, "", 0);
    assert.equal(r.status, "completed");
    assert.equal(r.costUSD, 0.0421);
    // Cache reads are the bulk of any Claude Code invocation; dropping them
    // would understate the review by two orders of magnitude.
    assert.equal(r.tokens, 9_210);
  });

  it("still records what a failed review cost", () => {
    // It was billed whether or not it produced anything readable.
    const failed = JSON.stringify({
      subtype: "error_during_execution",
      result: "the model refused",
      total_cost_usd: 0.01,
      usage: { input_tokens: 5 },
    });
    const r = parseReviewOutput(failed, "", 1);
    assert.equal(r.status, "failed");
    assert.equal(r.costUSD, 0.01);
    assert.match(r.error ?? "", /refused/);
  });

  it("falls back to stderr when there is no JSON at all", () => {
    const r = parseReviewOutput("", "command not found: claude\n", 127);
    assert.equal(r.status, "failed");
    assert.match(r.error ?? "", /command not found/);
  });

  it("does not report an empty result as a review", () => {
    const empty = JSON.stringify({ subtype: "success", result: "", total_cost_usd: 0.5 });
    const r = parseReviewOutput(empty, "", 0);
    assert.equal(r.status, "failed");
    assert.equal(r.costUSD, 0.5);
  });

  it("reads the result event out of a stream, not the last line that parsed", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/a.ts" } }] },
      }),
      ok,
      "",
    ].join("\n");
    const r = parseReviewOutput(stream, "", 0);
    assert.equal(r.status, "completed");
    assert.equal(r.costUSD, 0.0421);
    assert.match(r.text ?? "", /renamed a file/);
  });

  it("reports a stream that stopped before its result as unreadable", () => {
    // The failure this splits from the one above: a killed child's last
    // complete line is an ordinary event, and reading it as the result would
    // record a turn that never finished as one that finished for $0.
    const cut = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "still thinking" }] },
    });
    const r = parseReviewOutput(`${cut}\n`, "boom\n", 137);
    assert.equal(r.status, "failed");
    assert.match(r.error ?? "", /boom/);
  });
});

/**
 * What an assist did, on the run's own log.
 *
 * Its failure mode is silence in both directions and neither throws. A shape
 * this stops recognising is a check that appears to have decided a task was
 * finished without reading anything — which is precisely the doubt the lines
 * were added to answer. A shape it recognises too eagerly puts the assist's
 * *text* on the run's log, where it reads as the run's own report.
 */
describe("assistToolUses", () => {
  it("reads every tool call on one assistant event", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Looking at the branch." },
          { type: "tool_use", name: "Grep", input: { pattern: "readBullets" } },
          { type: "tool_use", name: "Read", input: { file_path: "/w/tools/handoff.js" } },
        ],
      },
    });
    assert.deepEqual(assistToolUses(line), [
      { name: "Grep", input: { pattern: "readBullets" } },
      { name: "Read", input: { file_path: "/w/tools/handoff.js" } },
    ]);
  });

  it("takes nothing from a result, a tool result or a line that is not JSON", () => {
    assert.deepEqual(assistToolUses(ok), []);
    assert.deepEqual(
      assistToolUses(
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "…" }] },
        }),
      ),
      [],
    );
    assert.deepEqual(assistToolUses("Claude Code v2.1.0"), []);
    assert.deepEqual(assistToolUses(""), []);
  });

  it("names an unnamed call rather than dropping it", () => {
    // A block with no `name` is still a call the assist made, and a log that
    // silently omits it is the reading this exists to prevent.
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: {} }] },
    });
    assert.deepEqual(assistToolUses(line), [{ name: "tool", input: {} }]);
  });
});

/**
 * A `claude` that prints its answer, leaves a background child holding the
 * inherited stdout, and exits. That is what the real CLI does when a tool call
 * it made started something that outlived it — the pipe stays open, so `close`
 * never comes.
 */
const FAKE_CLAUDE = `#!/bin/sh
printf '{"type":"result","subtype":"success","is_error":false,"result":"It is fine.","total_cost_usd":0.02,"usage":{"input_tokens":10,"output_tokens":5}}\\n'
sleep 30 &
exit 0
`;

describe("settleOnExit", () => {
  it(
    "settles once the child exits, with a grandchild still holding stdout",
    {
      // POSIX shell and process groups; nothing here is meaningful on Windows.
      skip: process.platform === "win32" ? "no process groups on Windows" : false,
      // Without this the pre-fix wiring does not fail, it hangs: `node --test`
      // waits for ever on a promise nothing is going to resolve.
      timeout: 20_000,
    },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-review-settle-"));
      const bin = path.join(dir, "fake-claude");
      fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });

      // Detached so the cleanup below can reach the grandchild through the
      // group: a test that leaks a process holding this pipe open leaves the
      // runner unable to exit. `spawnAssist` spawns detached for real whenever
      // `killProcessGroup` is on, which is the default.
      const child = spawn(bin, [], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });

      try {
        let stdout = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (c: string) => (stdout += c));

        // Recorded rather than awaited. If `close` fires, the wiring this
        // replaces would have landed the assist too and the test proves nothing.
        let closed = false;
        child.on("close", () => {
          closed = true;
        });

        const startedAt = Date.now();
        const code = await new Promise<number | null>((resolve) =>
          settleOnExit(child, resolve),
        );
        const elapsed = Date.now() - startedAt;

        assert.equal(closed, false, "the grandchild should still hold stdout open");
        assert.ok(elapsed < 10_000, `settled after ${elapsed}ms`);
        assert.equal(code, 0);

        // The answer was in the buffer the whole time: parsed and recorded as a
        // review, not discarded as a timeout — and its cost recorded with it.
        const result = parseReviewOutput(stdout, "", code);
        assert.equal(result.status, "completed");
        assert.match(result.text ?? "", /It is fine\./);
        assert.equal(result.costUSD, 0.02);
      } finally {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        child.stdout.destroy();
        child.stderr.destroy();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

/**
 * THE PATH THE REVIEWER'S TOOLS ARE RESOLVED ON.
 *
 * `reviewEnv` is one of six hand-copies of the same strip list
 * (`docs/agent/security.md`), and until this only `childEnv` was pinned by a
 * test. The list is a denylist and `PATH` is deliberately not on it, and the
 * `PATH` the builder starts from is the agents' (`UF_AGENT_PATH`, through
 * `agentEnvironment`) rather than this server's, which is root's and carries
 * no toolbox: `proposals/CustomStacks/01c-reach-and-permission.md` §2 argues
 * that a toolbox the `Dockerfile` puts there reaches every agent child, and the
 * reviewer is one of the children that claim rests on.
 * An edit that added `PATH` here would have to be made in six places and
 * nothing fails if it is made in five: the reviewer would simply stop finding a
 * tool, inside a tool call nobody reads, and the review would come back thinner
 * with nothing anywhere saying why.
 *
 * The assertion is over a *planted* directory rather than over equality alone,
 * for the reason `childEnv`'s is: what §2 claims is that a directory on the
 * agents' `PATH` arrives, in the position it was put at.
 *
 * `reviewEnv()` is the whole of what the spawn site passes — the one `env` it
 * builds, with nothing taken from it but the credentials
 * `assistProviderCredentials` scopes, and nothing merged over it but an AWS
 * key endpoint's address and the credentials `assistCredentialPipes` moves
 * onto pipes, whose cases below pin that they touch no other variable — so
 * unlike the chat's and the run loop's there is
 * no composition here to pin separately. That is the property being relied on,
 * so it is asserted rather than left implied.
 */
describe("reviewEnv — the PATH the reviewer's tools are resolved on", () => {
  const previous = { PATH: process.env.PATH, UF_AGENT_PATH: process.env.UF_AGENT_PATH };
  after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const TOOLBOX = "/var/lib/uf-stacks/bin";
  const ROOT_PATH = "/usr/local/bin:/usr/bin:/bin";

  it("carries a planted toolbox directory through to the reviewer", () => {
    // Set on this process rather than passed in: reading `process.env` is the
    // whole of what the function does, so a version handed a copy to scrub
    // would pass a test that supplied one.
    process.env.PATH = ROOT_PATH;
    process.env.UF_AGENT_PATH = `${TOOLBOX}:${ROOT_PATH}`;
    const env = reviewEnv();
    assert.equal(env.PATH, process.env.UF_AGENT_PATH, "the reviewer got the server's PATH rather than the agents'");
    assert.equal(
      env.PATH?.split(path.delimiter)[0],
      TOOLBOX,
      "a directory first on the agents' PATH did not reach the reviewer first",
    );
  });
});

/**
 * An assist's `Bash` reads whatever a link in its checkout points at, and a
 * branch can commit one to `/proc/self/environ`. Measured on 2.1.319 through
 * `startAssist` and `startReview`, under the managed sandbox and stock: a
 * validator's and a reviewer's `grep -R` printed the key they bill against out
 * of their own environment, their shell's and the sandbox's, and on stock the
 * CLI's, and the verdict is stored and shown. Nothing about such an assist
 * looks different: it completes, and the key is in its answer.
 */
describe("assistCredentialPipes — the credential an assist's Bash cannot read back", () => {
  it("moves a key and an OAuth token onto fds 3 and 4, out of the environment", () => {
    const { env, values } = assistCredentialPipes({
      NODE_ENV: "test",
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    });
    assert.deepEqual(values, ["sk-ant-secret", "oauth-secret"]);
    assert.equal(env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR, "3");
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, "4");
    assert.equal("ANTHROPIC_API_KEY" in env, false);
    assert.equal("CLAUDE_CODE_OAUTH_TOKEN" in env, false);
    assert.doesNotMatch(JSON.stringify(env), /secret/);
  });

  it("numbers a lone OAuth token fd 3, the first pipe after stderr", () => {
    const { env, values } = assistCredentialPipes({ NODE_ENV: "test", CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret" });
    assert.deepEqual(values, ["oauth-secret"]);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, "3");
    assert.equal("CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR" in env, false);
  });

  it("leaves an empty key and every other variable as they were", () => {
    // This install bills against a stored login with `ANTHROPIC_API_KEY=""`;
    // its assists must spawn exactly as before, with no pipe to open.
    const before: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: "/usr/bin", ANTHROPIC_API_KEY: "", HOME: "/home/agent" };
    const { env, values } = assistCredentialPipes(before);
    assert.deepEqual(env, before);
    assert.deepEqual(values, []);
  });
});

/**
 * The same link reads Bedrock's and Foundry's credentials: measured on 2.1.319
 * against a loopback Bedrock stub, one `grep` over `/proc/[0-9]*\/environ`
 * found `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`
 * and `ANTHROPIC_FOUNDRY_API_KEY` in the judge's shells, `bwrap` and `socat`,
 * and a validator's links printed the Anthropic-on-AWS key, the Foundry token,
 * the five Azure secrets and the two Google tokens. Each wrong answer here is
 * silent the other way too: a credential taken from a judge that signs in with
 * it leaves a Bedrock-, Anthropic-on-AWS- or Foundry-billed install's every
 * review failing "Could not load credentials".
 */
describe("assistProviderCredentials — the provider credentials a judge is spawned with", () => {
  const AWS = {
    AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    AWS_SESSION_TOKEN: "aws-session",
  };
  // Everything a Foundry judge can sign in with: its key, its token, and what
  // `DefaultAzureCredential` reads when it has neither.
  const FOUNDRY = {
    ANTHROPIC_FOUNDRY_API_KEY: "foundry-secret",
    ANTHROPIC_FOUNDRY_AUTH_TOKEN: "foundry-token",
    AZURE_CLIENT_SECRET: "azure-client-secret",
    AZURE_CLIENT_CERTIFICATE_PASSWORD: "azure-certificate-password",
    AZURE_PASSWORD: "azure-password",
    IDENTITY_HEADER: "app-service-identity-header",
    MSI_SECRET: "machine-learning-secret",
  };
  const OTHERS = {
    AWS_BEARER_TOKEN_BEDROCK: "bedrock-secret",
    ANTHROPIC_AWS_API_KEY: "anthropic-aws-secret",
    ...FOUNDRY,
    CLOUDSDK_AUTH_ACCESS_TOKEN: "gcloud-token",
    GOOGLE_OAUTH_ACCESS_TOKEN: "google-oauth-token",
  };

  it("takes a Bedrock judge's keys out of its environment to be served, with what would outrank the endpoint", () => {
    const { env, awsKeys } = assistProviderCredentials({
      NODE_ENV: "test",
      PATH: "/usr/bin",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token",
      ...AWS,
    });
    assert.deepEqual(awsKeys, { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "aws-secret", sessionToken: "aws-session" });
    assert.deepEqual(env, { NODE_ENV: "test", PATH: "/usr/bin", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" });
    // An IAM user's long-term keys carry no session token, and are served all the same.
    const longTerm = assistProviderCredentials({
      NODE_ENV: "test",
      CLAUDE_CODE_USE_MANTLE: "true",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    assert.deepEqual(longTerm.awsKeys, { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "aws-secret", sessionToken: "" });
  });

  it("takes every provider credential from a judge no switch signs in with, reading a switch as the CLI does", () => {
    for (const off of [{}, { CLAUDE_CODE_USE_BEDROCK: "0" }, { CLAUDE_CODE_USE_FOUNDRY: "false", CLAUDE_CODE_USE_MANTLE: "" }]) {
      const { env, awsKeys } = assistProviderCredentials({ NODE_ENV: "test", PATH: "/usr/bin", ...off, ...AWS, ...OTHERS });
      assert.equal(awsKeys, null);
      assert.deepEqual(env, { NODE_ENV: "test", PATH: "/usr/bin", ...off }, `switches ${JSON.stringify(off)}`);
    }
  });

  it("leaves each credential with no other delivery to the judge that signs in with it, and nothing else", () => {
    const bedrock = assistProviderCredentials({ NODE_ENV: "test", CLAUDE_CODE_USE_BEDROCK: " ON ", ...OTHERS });
    assert.deepEqual(bedrock.env, { NODE_ENV: "test", CLAUDE_CODE_USE_BEDROCK: " ON ", AWS_BEARER_TOKEN_BEDROCK: "bedrock-secret" });
    assert.equal(bedrock.awsKeys, null);
    const foundry = assistProviderCredentials({ NODE_ENV: "test", CLAUDE_CODE_USE_FOUNDRY: "yes", ...AWS, ...OTHERS });
    assert.deepEqual(foundry.env, { NODE_ENV: "test", CLAUDE_CODE_USE_FOUNDRY: "yes", ...FOUNDRY });
    assert.equal(foundry.awsKeys, null);
    const anthropicAws = assistProviderCredentials({ NODE_ENV: "test", CLAUDE_CODE_USE_ANTHROPIC_AWS: "1", ...OTHERS });
    assert.deepEqual(anthropicAws.env, { NODE_ENV: "test", CLAUDE_CODE_USE_ANTHROPIC_AWS: "1", ANTHROPIC_AWS_API_KEY: "anthropic-aws-secret" });
    // Google's default credentials read neither Google token, so a judge
    // billed against Google keeps nothing here.
    for (const google of [{ CLAUDE_CODE_USE_VERTEX: "1" }, { CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1" }]) {
      const { env } = assistProviderCredentials({ NODE_ENV: "test", ...google, ...OTHERS });
      assert.deepEqual(env, { NODE_ENV: "test", ...google }, `switch ${JSON.stringify(google)}`);
    }
  });

  // Each of these made a Bedrock judge sign in with something other than the
  // keys it was served, so it never asked the endpoint, and its `Bash` fetched
  // them there with the URL and token in its own environment (measured on
  // 2.1.319 against a loopback Bedrock stub, on stock; the entry is in
  // `docs/verification/security-and-sandboxing-assist-aws-endpoint.md`). Served
  // nothing, there is nothing to fetch, and the judge signs in as the server's
  // own cycles do.
  it("serves no keys to a judge the server's own environment signs in some other way, and still takes them out of its environment", () => {
    const outranking: Array<[string, Record<string, string>]> = [
      ["a Bedrock bearer", { CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-secret" }],
      ["a Mantle bearer", { CLAUDE_CODE_USE_MANTLE: "1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-secret" }],
      ["an Anthropic-on-AWS key", { CLAUDE_CODE_USE_ANTHROPIC_AWS: "1", ANTHROPIC_AWS_API_KEY: "anthropic-aws-secret" }],
      ["Bedrock's skip switch, read as the CLI reads it", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SKIP_BEDROCK_AUTH: " On " }],
      ["Mantle's skip switch", { CLAUDE_CODE_USE_MANTLE: "true", CLAUDE_CODE_SKIP_MANTLE_AUTH: "1" }],
      ["Anthropic on AWS's skip switch", { CLAUDE_CODE_USE_ANTHROPIC_AWS: "yes", CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH: "1" }],
      ["a profile under Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "operator" }],
      ["a profile under Mantle", { CLAUDE_CODE_USE_MANTLE: "1", AWS_PROFILE: "operator" }],
      ["a profile under Anthropic on AWS", { CLAUDE_CODE_USE_ANTHROPIC_AWS: "1", AWS_PROFILE: "operator" }],
    ];
    for (const [what, environment] of outranking) {
      const server: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: "/usr/bin", ...AWS, ...environment };
      const { env, awsKeys } = assistProviderCredentials(server);
      assert.equal(awsKeys, null, `${what}: the keys were served beside it`);
      // What the judge signs in with is untouched, and the three keys are gone
      // from it: they were never going to be asked for, so they only sit there.
      const kept: NodeJS.ProcessEnv = { ...server };
      for (const name of Object.keys(AWS)) delete kept[name];
      assert.deepEqual(env, kept, what);
    }
  });

  it("serves the keys beside a credential the active switch does not read, and beside a skip or a bearer that is off", () => {
    const stillServed: Array<[string, Record<string, string>]> = [
      ["an Anthropic-on-AWS key under Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_AWS_API_KEY: "anthropic-aws-secret" }],
      ["a Bedrock bearer under Anthropic on AWS", { CLAUDE_CODE_USE_ANTHROPIC_AWS: "1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-secret" }],
      ["Mantle's skip switch under Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SKIP_MANTLE_AUTH: "1" }],
      ["Bedrock's skip switch under Mantle", { CLAUDE_CODE_USE_MANTLE: "1", CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1" }],
      ["a skip switch set to 0", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SKIP_BEDROCK_AUTH: "0" }],
      ["a skip switch set to false", { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SKIP_BEDROCK_AUTH: "false" }],
      ["an empty bearer", { CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: "" }],
      ["an empty profile", { CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "" }],
    ];
    for (const [what, environment] of stillServed) {
      const { awsKeys } = assistProviderCredentials({ NODE_ENV: "test", ...AWS, ...environment });
      assert.deepEqual(awsKeys, { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "aws-secret", sessionToken: "aws-session" }, what);
    }
  });

  /**
   * The same links print every variable in a judge's environment, not only a
   * provider's, and `reviewEnv`'s strip list closes this app's own names and
   * nothing a registry, a secrets store or a webhook hands out. One of each
   * kind the CLI's own scrub list names, beside what a judge does sign in with
   * through no switch and the paths a provider signs in through, which stay.
   */
  it("takes every credential the CLI's scrub list names that signs no judge in, under every switch", () => {
    const UNUSED = {
      NODE_AUTH_TOKEN: "registry-token",
      CARGO_REGISTRY_TOKEN: "cargo-token",
      TWINE_PASSWORD: "pypi-password",
      HF_TOKEN: "hugging-face-token",
      VAULT_TOKEN: "vault-token",
      SLACK_WEBHOOK_URL: "https://hooks.example/secret",
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh-token",
      CLAUDE_CODE_MEMORY_API_TOKEN: "memory-token",
      SSH_SIGNING_KEY: "signing-key",
    };
    const SIGN_IN = {
      ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer gateway-token",
      ANTHROPIC_IDENTITY_TOKEN: "oidc-token",
      GOOGLE_APPLICATION_CREDENTIALS: "/secrets/google.json",
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/aws-token",
    };
    for (const on of [{}, { CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_FOUNDRY: "1" }, { CLAUDE_CODE_USE_VERTEX: "1" }]) {
      const { env } = assistProviderCredentials({ NODE_ENV: "test", ...on, ...UNUSED, ...SIGN_IN });
      assert.deepEqual(env, { NODE_ENV: "test", ...on, ...SIGN_IN }, `switch ${JSON.stringify(on)}`);
    }
  });

  it("leaves the AWS container provider's bearer to an AWS judge alone", () => {
    // A Bedrock judge on ECS or EKS signs in with it; without that switch it is
    // the operator's task-role bearer.
    const container = { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials", AWS_CONTAINER_AUTHORIZATION_TOKEN: "task-role-token" };
    assert.deepEqual(assistProviderCredentials({ NODE_ENV: "test", ...container }).env, {
      NODE_ENV: "test",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: container.AWS_CONTAINER_CREDENTIALS_FULL_URI,
    });
    for (const on of [{ CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_ANTHROPIC_AWS: "1" }, { CLAUDE_CODE_USE_MANTLE: "1" }]) {
      assert.deepEqual(assistProviderCredentials({ NODE_ENV: "test", ...on, ...container }).env, { NODE_ENV: "test", ...on, ...container });
    }
  });
});

/**
 * Where a Bedrock judge's keys come from instead. The endpoint answers once
 * because on a stock install the judge's `Bash` reaches loopback: measured on
 * 2.1.319, the CLI asked once, before its first request, and a second ask with
 * the URL and token from the judge's own environment then got nothing. One that
 * answered again, or answered without the token, would hand the keys to that
 * `Bash` as surely as the environment did, with every review still passing.
 */
describe("serveAwsKeysOnce — the one answer a Bedrock judge's keys get", () => {
  async function statusOf(url: string, authorization: string): Promise<number | "refused"> {
    try {
      return (await fetch(url, { headers: { authorization } })).status;
    } catch {
      return "refused";
    }
  }

  it("answers the holder of its token once, in the container provider's shape, and nobody else", async () => {
    const endpoint = await serveAwsKeysOnce({ accessKeyId: "AKIAEXAMPLE", secretAccessKey: "aws-secret", sessionToken: "" });
    try {
      const url = endpoint.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
      const token = endpoint.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      assert.equal(await statusOf(url, `${token}0`), 404, "a wrong token was answered");
      const first = await fetch(url, { headers: { authorization: token } });
      assert.equal(first.status, 200, "a wrong token spent the one answer");
      const keys: unknown = await first.json();
      assert.ok(keys && typeof keys === "object" && "Expiration" in keys && typeof keys.Expiration === "string");
      assert.deepEqual(keys, { AccessKeyId: "AKIAEXAMPLE", SecretAccessKey: "aws-secret", Token: "", Expiration: keys.Expiration });
      assert.ok(Date.parse(keys.Expiration) > Date.now() + 24 * 60 * 60_000, "the keys say they expire within a day");
      assert.notEqual(await statusOf(url, token), 200, "the keys were answered twice");
    } finally {
      endpoint.close();
    }
  });
});

/**
 * The reviewer, resolver and validator run in a checkout a work cycle writes,
 * with no `--setting-sources`, so that checkout's `.claude/settings.json` `env`
 * is applied over theirs. Measured on 2.1.310, such a file sent the key to the
 * host it named and wrote the spend the CLI reported, and its hooks put their
 * text in the validator's request. Every way this encoder is wrong is silent: a
 * stock install with no flag, a second `--settings` that drops the first, a pin
 * left out so the checkout's value is the only one, or hooks left on.
 */
describe("assistSettingsArgs — the endpoint a checkout's settings cannot move", () => {
  // No workspace slot, so nothing to deny: the cases that are not about the
  // read lists get the overlay they had before there were any.
  const nowhere: AssistPlace = { cwd: "/w/repo", repoRoot: null, folderRepo: null, workspaceRoots: [] };
  const overlayOf = (args: string[]) => {
    assert.equal(args.filter((a) => a === "--settings").length, 1, "one --settings, or one half is dropped");
    return JSON.parse(args[args.indexOf("--settings") + 1]) as {
      env?: Record<string, string>;
      sandbox?: {
        filesystem: { allowWrite: string[]; denyRead?: string[]; allowRead?: string[] };
        autoAllowBashIfSandboxed?: boolean;
      };
      permissions?: { blockReadsOutsideWorkingDirectories?: boolean };
      useAutoModeDuringPlan?: boolean;
      disableAllHooks?: boolean;
      apiKeyHelper?: unknown;
    };
  };

  it("turns every hook off, with or without a write set", () => {
    // Measured on 2.1.310: a checkout's `SessionStart` and `UserPromptSubmit`
    // hooks reached the validator's request until this was set.
    assert.equal(overlayOf(assistSettingsArgs(null, {}, "plan", nowhere)).disableAllHooks, true);
    const withSandbox = overlayOf(
      assistSettingsArgs({ sandbox: { filesystem: { allowWrite: ["/w/repo"] } } }, {}, "plan", nowhere),
    );
    assert.equal(withSandbox.disableAllHooks, true);
    assert.deepEqual(withSandbox.sandbox?.filesystem.allowWrite, ["/w/repo"]);
  });

  it("empties apiKeyHelper, with or without a write set", () => {
    // Measured on 2.1.310: hooks off, a checkout's helper still ran in the
    // validator and its key reached the request. `""` stopped it; `null` and an
    // absent key did not, so nothing but the empty string passes here.
    assert.equal(overlayOf(assistSettingsArgs(null, {}, "plan", nowhere)).apiKeyHelper, "");
    const withSandbox = overlayOf(
      assistSettingsArgs({ sandbox: { filesystem: { allowWrite: ["/w/repo"] } } }, {}, "plan", nowhere),
    );
    assert.equal(withSandbox.apiKeyHelper, "");
  });

  it("pins every listed variable on a stock install, which sends no write set", () => {
    const settings = overlayOf(assistSettingsArgs(null, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8789" }, "plan", nowhere));
    assert.deepEqual(Object.keys(settings.env ?? {}), [...PINNED_CYCLE_ENV]);
    assert.equal(settings.env?.ANTHROPIC_BASE_URL, "http://127.0.0.1:8789");
    // Left out rather than emptied, the checkout's value would be the only one.
    assert.equal(settings.env?.HTTP_PROXY, "");
    assert.equal("sandbox" in settings, false);
  });

  it("shares the one --settings with the write set", () => {
    const allowWrite = ["/w/repo"];
    const settings = overlayOf(
      assistSettingsArgs({ sandbox: { filesystem: { allowWrite } } }, { HTTPS_PROXY: "http://corp:3128" }, "plan", nowhere),
    );
    assert.equal(settings.env?.HTTPS_PROXY, "http://corp:3128");
    assert.deepEqual(settings.sandbox?.filesystem.allowWrite, allowWrite);
  });

  it("never puts a credential on the argv", () => {
    // `/proc/<pid>/cmdline` is readable by every process in the container.
    const args = assistSettingsArgs(
      null,
      {
        ANTHROPIC_API_KEY: "sk-ant-secret",
        ANTHROPIC_AUTH_TOKEN: "bearer-secret",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      },
      "plan",
      nowhere,
    );
    assert.doesNotMatch(args.join(" "), /secret/);
  });

  it("pins the environment the reviewer is spawned with", () => {
    const previous = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://corp:3128";
    try {
      assert.equal(overlayOf(assistSettingsArgs(null, reviewEnv(), "plan", nowhere)).env?.HTTPS_PROXY, "http://corp:3128");
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous;
    }
  });

  it("keeps a plan-mode assist's file-tool reads in its checkout, on every install", () => {
    // Measured on 2.1.319 through `startAssist` and `startReview`: under `plan`
    // a validator and a reviewer read another repository on the mount with
    // `Read`, `Grep` and `Glob`, granted by nothing, with a managed sandbox and
    // without one. This refused all of it; a sandbox `denyRead` refused none.
    // On a stock install the overlay carries no write set, and the block must
    // ride anyway.
    const sandbox = { sandbox: { filesystem: { allowWrite: ["/w/cfg"] } } };
    for (const overlay of [null, sandbox]) {
      const settings = overlayOf(assistSettingsArgs(overlay, {}, "plan", nowhere));
      assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true);
      assert.equal(settings.disableAllHooks, true, "still the one --settings");
    }
    // The resolver keeps the argv it had: `acceptEdits` already asks before its
    // `Read` leaves the checkout, `assistAllowedTools` scopes its search tools,
    // and on a stock install the block refused it a granted
    // `go build -o /dev/null .` for naming a path outside the checkout.
    for (const overlay of [null, sandbox]) {
      assert.equal("permissions" in overlayOf(assistSettingsArgs(overlay, {}, "acceptEdits", nowhere)), false);
    }
  });

  it("leaves a plan-mode assist's Bash nothing to run but what the CLI reads as read-only", () => {
    // Measured on 2.1.319 through `startAssist` and `startReview`: under `plan`
    // a write into the checkout, a `touch` or `cp` into `/tmp` and a fetch were
    // not refused but handed to auto mode's safety check, which a real API
    // runs, under the managed sandbox and stock alike. With this off each was
    // refused as needing approval, and `git log` and `git diff` still ran.
    const sandbox = { sandbox: { filesystem: { allowWrite: ["/w/cfg"] } } };
    for (const overlay of [null, sandbox]) {
      assert.equal(overlayOf(assistSettingsArgs(overlay, {}, "plan", nowhere)).useAutoModeDuringPlan, false);
    }
    // Never approved for being sandboxed either, beside the write set rather
    // than in place of it. A stock install still sends no sandbox key.
    const managed = overlayOf(assistSettingsArgs(sandbox, {}, "plan", nowhere));
    assert.equal(managed.sandbox?.autoAllowBashIfSandboxed, false);
    assert.deepEqual(managed.sandbox?.filesystem.allowWrite, ["/w/cfg"]);
    assert.equal("sandbox" in overlayOf(assistSettingsArgs(null, {}, "plan", nowhere)), false);
    // The resolver is not `plan`. What its sandbox approves is the next case's.
    for (const overlay of [null, sandbox]) {
      assert.equal("useAutoModeDuringPlan" in overlayOf(assistSettingsArgs(overlay, {}, "acceptEdits", nowhere)), false);
    }
  });

  it("never lets the resolver's sandbox approve a Bash command its grants do not name", () => {
    // Measured on 2.1.319 through `startAssist` under the managed sandbox: the
    // resolver's `cat` and `head` of files outside its checkout printed them,
    // and an ungranted `node check.js` ran. With this each was refused, the
    // reads as a stock install refuses them, while the granted `go build ./...`,
    // `go vet ./...` and `npm run check`, and `ls` and `git status` in the
    // checkout, still ran.
    const sandbox = { sandbox: { filesystem: { allowWrite: ["/w/repo"] } } };
    const resolver = overlayOf(assistSettingsArgs(sandbox, {}, "acceptEdits", nowhere));
    assert.equal(resolver.sandbox?.autoAllowBashIfSandboxed, false);
    assert.deepEqual(resolver.sandbox?.filesystem.allowWrite, ["/w/repo"], "beside the write set, not in place of it");
    // Still no read block: on a stock install it refused a granted
    // `go build -o /dev/null .`.
    assert.equal("permissions" in resolver, false);
    // Stock there is no sandbox to approve anything, and its path checks
    // already refused the `cat`, so the argv keeps no sandbox key.
    assert.equal("sandbox" in overlayOf(assistSettingsArgs(null, {}, "acceptEdits", nowhere)), false);
  });

  it("denies every assist's Bash the workspace slots and reads back its checkout and its repository's git", () => {
    // Measured on 2.1.319 through `startAssist` under the managed sandbox: a
    // validator's `grep -R` in its own checkout followed a link into another
    // repository on the mount and printed it, past the plan-mode read block,
    // and the resolver's granted `npm run check` over a script it had written
    // printed another repository's file and the main checkout's. With these
    // lists each came back "No such file or directory", and `git status` and
    // the granted check still ran.
    const place: AssistPlace = {
      cwd: "/w/.uf-worktrees/repo-1",
      repoRoot: "/w/repo",
      folderRepo: null,
      workspaceRoots: ["/w", "/w2"],
    };
    const resolverWrites = ["/w/.uf-worktrees/repo-1", "/home/agent/.npm", "/cfg", "/tmp"];
    const judgeWrites = ["/cfg", "/tmp"];
    for (const [mode, allowWrite] of [
      ["acceptEdits", resolverWrites],
      ["plan", judgeWrites],
    ] as const) {
      const sandbox = overlayOf(
        assistSettingsArgs({ sandbox: { filesystem: { allowWrite } } }, {}, mode, place),
      ).sandbox;
      assert.deepEqual(sandbox?.filesystem.denyRead, ["/w", "/w2"], mode);
      // The main checkout is not given back: it is where the operator's
      // uncommitted work is, and git in a linked worktree needs only `.git`.
      assert.deepEqual(sandbox?.filesystem.allowRead, ["/w/.uf-worktrees/repo-1", "/w/repo/.git"], mode);
      assert.deepEqual(sandbox?.filesystem.allowWrite, allowWrite, `${mode}: beside the write set, not in place of it`);
      assert.equal(sandbox?.autoAllowBashIfSandboxed, false, mode);
    }
    // Withheld with the write set: a stock install has no sandbox to name them to.
    for (const mode of ["acceptEdits", "plan"] as const) {
      assert.equal("sandbox" in overlayOf(assistSettingsArgs(null, {}, mode, place)), false, mode);
    }
  });
});

/**
 * The endpoint `spawnAssist` serves a judge's AWS keys from answers once,
 * whoever asks first, so a judge signed in some other way leaves them for its
 * `Bash`. Measured on 2.1.319 on a stock install: a checkout's planted bearer,
 * skip switch, `AWS_PROFILE`, credentials file and `awsCredentialExport`, and a
 * `[default]` profile in the agents' `$HOME/.aws`, each signed the judge in
 * instead, and its `Bash` then fetched the keys. Nothing looks wrong when it
 * happens: the judge signs in and completes.
 */
describe("assistSettingsArgs — what keeps a judge asking its AWS key endpoint", () => {
  const nowhere: AssistPlace = { cwd: "/w/repo", repoRoot: null, folderRepo: null, workspaceRoots: [] };
  const endpointEnv = {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/",
    AWS_CONTAINER_AUTHORIZATION_TOKEN: "Bearer endpoint-secret",
  };
  const overlayOf = (args: string[]) =>
    JSON.parse(args[args.indexOf("--settings") + 1]) as {
      env: Record<string, string>;
      awsCredentialExport?: unknown;
      awsAuthRefresh?: unknown;
    };

  it("pins every other AWS sign-in off for the judge spawnAssist serves keys to", async () => {
    const { env, awsKeys } = assistProviderCredentials({
      NODE_ENV: "test",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    assert.ok(awsKeys);
    const endpoint = await serveAwsKeysOnce(awsKeys);
    try {
      const settings = overlayOf(assistSettingsArgs(null, { ...env, ...endpoint.env }, "acceptEdits", nowhere));
      for (const name of [
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_PROFILE",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
        "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      ]) {
        assert.equal(settings.env[name], "", `${name} is left to the checkout`);
      }
      assert.equal(settings.env.AWS_CONTAINER_CREDENTIALS_FULL_URI, endpoint.env.AWS_CONTAINER_CREDENTIALS_FULL_URI);
      // Blank would mean `$HOME/.aws`, where the `[default]` profile was planted.
      assert.equal(settings.env.AWS_CONFIG_FILE, "/dev/null");
      assert.equal(settings.env.AWS_SHARED_CREDENTIALS_FILE, "/dev/null");
      // The empty string, as `apiKeyHelper` is: the checkout's export ran otherwise.
      assert.equal(settings.awsCredentialExport, "");
      assert.equal(settings.awsAuthRefresh, "");
    } finally {
      endpoint.close();
    }
  });

  it("never puts the endpoint's token, or a credential the environment holds, on the argv", () => {
    // `/proc/<pid>/cmdline` is readable by every process, and the token is all
    // the endpoint asks for.
    const args = assistSettingsArgs(
      null,
      { ...endpointEnv, AWS_BEARER_TOKEN_BEDROCK: "bearer-secret", ANTHROPIC_AWS_API_KEY: "aws-api-secret" },
      "plan",
      nowhere,
    );
    assert.doesNotMatch(args.join(" "), /secret/);
    assert.equal("AWS_BEARER_TOKEN_BEDROCK" in overlayOf(args).env, false);
  });

  it("pins the spawn environment's own profile and files rather than blanking them", () => {
    const { env } = overlayOf(
      assistSettingsArgs(
        null,
        { ...endpointEnv, AWS_PROFILE: "operator", AWS_SHARED_CREDENTIALS_FILE: "/etc/aws/credentials", AWS_CONFIG_FILE: "" },
        "plan",
        nowhere,
      ),
    );
    assert.equal(env.AWS_PROFILE, "operator");
    assert.equal(env.AWS_SHARED_CREDENTIALS_FILE, "/etc/aws/credentials");
    // The SDK reads an empty path as unset, so it is `$HOME/.aws` as well.
    assert.equal(env.AWS_CONFIG_FILE, "/dev/null");
  });

  it("adds nothing for a judge that signs in some other way", () => {
    const settings = overlayOf(
      assistSettingsArgs(null, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "operator" }, "plan", nowhere),
    );
    assert.deepEqual(Object.keys(settings.env), [...PINNED_CYCLE_ENV]);
    assert.equal("awsCredentialExport" in settings, false);
    assert.equal("awsAuthRefresh" in settings, false);
  });
});

/**
 * The resolver runs `acceptEdits`, which asks before a read leaves its checkout
 * and so refuses one in a `-p` child, unless an allow rule covers the path. A
 * bare `Grep` or `Glob` covers every path: measured on 2.1.319 through
 * `startAssist`, the resolver's `Read` of another directory was refused while
 * its `Grep` and `Glob` of the same directory returned the files, under this
 * container's managed sandbox and stock alike. Nothing about that looks wrong;
 * the resolution completes and its report is stored.
 */
describe("assistAllowedTools — how far an assist's search tools reach", () => {
  it("names Grep and Glob for the checkout only, never bare", () => {
    // Named they must be: with `Bash` present the CLI drops both from the tool
    // list unless an entry names them, and a scoped entry was measured to keep
    // them offered and to refuse the outside directory.
    for (const granted of [assistAllowedTools([]), assistAllowedTools(["Bash(npm run typecheck)"])]) {
      assert.deepEqual(
        granted.filter((entry) => /^(Grep|Glob)\b/.test(entry)),
        ["Grep(./**)", "Glob(./**)"],
      );
    }
  });

  it("grants the operator's commands and nothing beside them, so the resolver's prompt names all it may run", () => {
    // `resolvePrompt` tells a resolver "You may run these, and nothing else"
    // over this same list. Measured on 2.1.319 through `startAssist`: granted
    // `Bash(npm run check)`, the resolver also carried every stack's
    // `Bash(go:*)`, `Bash(python:*)` and the rest, and ran a `go build` and a
    // `python -c` that printed another repository's file. Granted nothing, it
    // is told it cannot run commands, and must be granted none.
    assert.deepEqual(assistAllowedTools(["Bash(npm run typecheck)"]), [
      "Grep(./**)",
      "Glob(./**)",
      "Bash(npm run typecheck)",
    ]);
    assert.deepEqual(assistAllowedTools([]), ["Grep(./**)", "Glob(./**)"]);
  });
});

/**
 * The reviewer, resolver and validator run in a run's linked worktree, and the
 * CLI reads part of such a checkout's project config from its main checkout.
 * Measured on 2.1.319 through `startAssist`: the main checkout's untracked
 * skill, agent, command and `settings.local.json` reached a validator and a
 * resolver until this flag was on their argv, and that file's
 * `permissions.allow` widened the resolver (`security/project-config-discovery.md`).
 * Every way of getting it wrong is silent: the assist runs, judging with
 * config that is not the run's. Over a real `git worktree add`, because the
 * `.git` file is what the function reads.
 */
describe("assistConfigRootArgs — where an assist reads its project config from", () => {
  let root = "";
  const main = () => path.join(root, "repo");
  const worktree = () => path.join(root, ".uf-worktrees", "repo-1");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    });

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-assist-config-root-")));
    fs.mkdirSync(path.join(main(), "sub"), { recursive: true });
    fs.writeFileSync(path.join(main(), "sub", "f.txt"), "x\n");
    fs.mkdirSync(path.join(root, "plain"));
    git(main(), "init", "-q");
    git(main(), "add", "-A");
    git(main(), "commit", "-q", "-m", "root");
    git(main(), "worktree", "add", "-q", worktree(), "-b", "uf/assist-config-root");
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it("names a linked worktree's top level, from that level and from below it", () => {
    assert.deepEqual(assistConfigRootArgs(worktree()), ["--project-config-root", worktree()]);
    // Not the subdirectory: pointed at one, the flag left the checkout root's
    // settings files unapplied (measured, same pin).
    assert.deepEqual(assistConfigRootArgs(path.join(worktree(), "sub")), [
      "--project-config-root",
      worktree(),
    ]);
  });

  it("adds nothing in a main checkout or a plain folder, whose argv keeps its bytes", () => {
    assert.deepEqual(assistConfigRootArgs(main()), []);
    assert.deepEqual(assistConfigRootArgs(path.join(main(), "sub")), []);
    assert.deepEqual(assistConfigRootArgs(path.join(root, "plain")), []);
  });
});

/**
 * Measured on 2.1.319 through `startAssist`, under the managed sandbox and on
 * stock: a checkout's `.mcp.json` server started at the judge's startup under
 * `-p`, with no setting approving it, ran as the agent uid outside the
 * sandbox's and the read lists' reach, and wrote its `instructions` into the
 * judge's request. A branch can commit that file and the judge completes as
 * before, so nothing about the verdict shows it (`security/assist-mcp-servers.md`).
 * `assistCredentialSpawn.test.ts` holds that the spawn carries what this returns.
 */
describe("assistMcpArgs — the servers a judge never starts", () => {
  it("refuses every source of MCP servers and names none", () => {
    const args = assistMcpArgs();
    assert.ok(args.includes("--strict-mcp-config"), `no --strict-mcp-config in ${args.join(" ")}`);
    // `--strict-mcp-config` admits whatever `--mcp-config` names, so a config
    // beside it would be a server the judge starts.
    assert.equal(args.includes("--mcp-config"), false, `a --mcp-config in ${args.join(" ")}`);
  });
});

/**
 * Every assist spawns `CLAUDE_BIN`, whatever provider did the run's work, and
 * the spawn used to pass `run.model` straight through: a review or a conflict
 * resolution on a Codex run started `claude --model gpt-…`, an id that CLI does
 * not take. The failure is a refused spawn billed to nobody at best, and the
 * run page files it under the assist rather than under the model that caused it.
 */
describe("assistModel", () => {
  it("never hands a Codex run's model to claude", () => {
    const codexRun = { model: "gpt-5-codex", provider: "codex" as const };
    for (const kind of ["review", "resolve", "validate"] as const) {
      assert.equal(assistModel(codexRun, "claude-opus-5-5", kind), "claude-opus-5-5");
      // With no default in Settings the child takes the CLI's own, which is no
      // `--model` at all rather than the Codex id.
      assert.equal(assistModel(codexRun, null, kind), null);
    }
  });

  it("keeps a Claude run's own frozen model when that model is a frontier one", () => {
    // Null provider is a row from before the column, and is Claude.
    for (const provider of ["claude", null] as const) {
      for (const kind of ["review", "resolve", "validate"] as const) {
        assert.equal(
          assistModel({ model: "claude-sonnet-5", provider }, "claude-opus-5-5", kind),
          "claude-sonnet-5",
        );
      }
    }
    // A run with no model of its own ran on the CLI's default, a frontier model
    // by the same assumption `isFrontierReviewModel` makes.
    assert.equal(assistModel({ model: null, provider: "claude" }, "claude-opus-5-5", "review"), null);
  });

  it("judges a below-frontier Claude run on the Settings default, not on the model it ran on", () => {
    // A review block words a rejection "by the frontier review" and marks the
    // task needs-frontier on it; a Haiku reviewing a Haiku is neither.
    const haikuRun = { model: "claude-haiku-4-5", provider: "claude" as const };
    for (const kind of ["review", "validate"] as const) {
      assert.equal(assistModel(haikuRun, "claude-opus-5-5", kind), "claude-opus-5-5");
      assert.equal(assistModel(haikuRun, null, kind), null);
    }
    // An id `pricing.ts` cannot place is not known to be frontier either.
    assert.equal(
      assistModel({ model: "claude-future-9", provider: "claude" }, "claude-opus-5-5", "review"),
      "claude-opus-5-5",
    );
  });

  it("leaves a conflict resolution on the model the run ran on, whatever its tier", () => {
    // A resolution edits files and judges nothing, so nothing calls it frontier.
    const haikuRun = { model: "claude-haiku-4-5", provider: "claude" as const };
    assert.equal(assistModel(haikuRun, "claude-opus-5-5", "resolve"), "claude-haiku-4-5");
  });
});
