import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";

/**
 * A local cycle's Pi, everything this app builds around it. Every function here
 * fails silently: a credential left in the environment is one the agent prints,
 * a token written as `${VAR}` is in every shell command's environment, a sandbox
 * bind in the wrong order is a write set that is not there, and a session looked
 * up by prefix resumes somebody else's conversation. None of them throws.
 *
 * Its own `CLAUDE_CONFIG_DIR` before the first import, because `config.ts` is
 * read at load and `PI_HOME` — where `preparePiCycleDir` writes — is its sibling.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-pi-cycle-")));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
fs.mkdirSync(path.join(tmp, "claude", "rules"), { recursive: true });
fs.writeFileSync(path.join(tmp, "claude", "CLAUDE.md"), "Operator memory.");
fs.writeFileSync(path.join(tmp, "claude", "rules", "b-style.md"), "Rule B.");
fs.writeFileSync(path.join(tmp, "claude", "rules", "a-coding.md"), "Rule A.");
fs.writeFileSync(path.join(tmp, "claude", "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"x"}}');

let mod: typeof import("./piCycle");
let config: typeof import("./config");

before(async () => {
  config = await import("./config");
  assert.equal(config.PI_HOME, path.join(tmp, ".pi-local"), "config was loaded by another test file first");
  mod = await import("./piCycle");
});

const signIn: { baseUrl: string; token: string | null; contextTokens: number | null } = {
  baseUrl: "http://192.168.0.190:8000",
  token: "srv-token",
  contextTokens: 262_144,
};

describe("piModelsJson", () => {
  const provider = (s = signIn) =>
    (mod.piModelsJson(s, "qwen3", "local-provider") as { providers: Record<string, any> }).providers;

  it("names the sign-in's server as the one provider, under an id no built-in provider has", () => {
    const providers = provider();
    assert.deepEqual(Object.keys(providers), [mod.PI_PROVIDER_ID]);
    const p = providers[mod.PI_PROVIDER_ID];
    assert.equal(p.baseUrl, "http://192.168.0.190:8000/v1");
    assert.equal(p.api, "openai-completions");
    assert.deepEqual(p.models.map((m: { id: string }) => m.id), ["qwen3"]);
  });

  it("carries the key as a literal, the placeholder when the server wants none", () => {
    assert.equal(provider()[mod.PI_PROVIDER_ID].apiKey, "srv-token");
    const none = provider({ ...signIn, token: null })[mod.PI_PROVIDER_ID].apiKey;
    assert.equal(none, "local-provider");
    // Pi runs a `!command` key and expands `${VAR}`; neither may ever be written.
    for (const key of [provider()[mod.PI_PROVIDER_ID].apiKey, none]) assert.doesNotMatch(key, /^!|\$\{/);
  });

  it("declares reasoning, so the effort setting reaches the server rather than being clamped away", () => {
    const model = provider()[mod.PI_PROVIDER_ID].models[0];
    assert.equal(model.reasoning, true);
    assert.equal(model.thinkingLevelMap.xhigh, "xhigh");
    assert.equal(model.thinkingLevelMap.medium, "medium");
    assert.equal(model.thinkingLevelMap.off, "none");
  });

  it("compacts against the sign-in's window, and states the default when it names none", () => {
    assert.equal(provider()[mod.PI_PROVIDER_ID].models[0].contextWindow, 262_144);
    const unsized = provider({ ...signIn, contextTokens: null })[mod.PI_PROVIDER_ID].models[0];
    assert.equal(unsized.contextWindow, mod.PI_DEFAULT_CONTEXT_TOKENS);
    assert.deepEqual(unsized.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("piSettingsJson and piMcpJson", () => {
  it("waits as long for a byte as a local prefill takes, and warms no cache", () => {
    const settings = mod.piSettingsJson() as Record<string, unknown>;
    assert.ok((settings.httpIdleTimeoutMs as number) >= 900_000);
    assert.equal(settings.cacheWarming, "off");
    assert.equal(settings.defaultProjectTrust, "never");
  });

  it("declares the board's tools directly, with the token as a literal header", () => {
    const server = (mod.piMcpJson("cap-token") as { mcpServers: Record<string, any> }).mcpServers.uf;
    assert.equal(server.url, config.MCP_SELF_URL);
    assert.equal(server.exposure, "direct");
    assert.deepEqual(server.headers, { Authorization: "Bearer cap-token" });
    assert.doesNotMatch(JSON.stringify(server), /\$\{|"!/);
  });
});

describe("piInstructions", () => {
  it("puts the operator's CLAUDE.md first and every rule after it, in name order", () => {
    const text = mod.piInstructions("Memory.", [
      { name: "z.md", text: "Zed." },
      { name: "a.md", text: "Ay." },
    ]);
    assert.ok(text.indexOf("Memory.") < text.indexOf("Ay.") && text.indexOf("Ay.") < text.indexOf("Zed."));
    assert.match(text, /rules\/a\.md/);
    assert.equal(mod.piInstructions(null, []), "");
  });
});

describe("piGatePatterns", () => {
  const blocks = (command: string) =>
    mod.piGatePatterns(["Bash(pkill:*)", "Bash(killall:*)", "Bash(git push --force)", "Edit(//vault/**)"]).some((p) =>
      new RegExp(p, "m").test(command),
    );

  it("refuses the command wherever a shell would start it", () => {
    for (const c of ["pkill -f next-server", "FOO=1 pkill node", "cd /w && pkill x", "echo hi; killall node", "env pkill x", "ls\npkill x", "(pkill x)", "git push --force"]) {
      assert.equal(blocks(c), true, c);
    }
  });

  it("leaves a command that only mentions the name alone", () => {
    for (const c of ["echo pkill", "grep -r killall src", "mypkill", "git push --force-with-lease", "git push"]) {
      assert.equal(blocks(c), false, c);
    }
  });

  it("drops every rule that is not a Bash rule, and inlines the rest in the extension", () => {
    assert.deepEqual(mod.piGatePatterns(["Edit(//vault/**)", "Read(./secret)"]), []);
    const patterns = mod.piGatePatterns(["Bash(pkill:*)"]);
    const source = mod.piGateExtensionSource(patterns);
    assert.ok(source.includes(JSON.stringify(patterns)));
    assert.match(source, /event\.toolName !== "bash"/);
    assert.match(source, /block: true/);
  });
});

describe("piSandboxArgs", () => {
  it("binds the root read-only, covers the denials, binds the write set back, then reads back the rest", () => {
    const args = mod.piSandboxArgs({
      denyRead: [{ path: "/workspace/.uf-worktrees", directory: true }, { path: "/w/secret.env", directory: false }],
      hideFiles: ["/home/node/.claude/.credentials.json"],
      writable: ["/workspace/.uf-worktrees/slot-1", "/tmp"],
      allowRead: ["/workspace/.uf-worktrees/slot-1", "/workspace/repo/.git"],
      readOnly: ["/vault"],
      piDirs: ["/pi/cycles/abc", "/pi/sessions"],
    });
    const at = (...needle: string[]) => args.findIndex((_, i) => needle.every((n, j) => args[i + j] === n));
    assert.deepEqual(args.slice(0, 7), ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
    assert.ok(at("--tmpfs", "/workspace/.uf-worktrees") > 0);
    assert.ok(at("--ro-bind-try", "/dev/null", "/w/secret.env") > 0);
    assert.ok(at("--ro-bind-try", "/dev/null", "/home/node/.claude/.credentials.json") > 0);
    const slot = at("--bind-try", "/workspace/.uf-worktrees/slot-1", "/workspace/.uf-worktrees/slot-1");
    assert.ok(slot > at("--tmpfs", "/workspace/.uf-worktrees"), "a write bound before the tmpfs is hidden by it");
    assert.ok(at("--bind-try", "/pi/sessions", "/pi/sessions") > 0);
    // Read back only what the write set did not bring back: a read-only bind
    // over the slot would take its write away.
    assert.equal(at("--ro-bind-try", "/workspace/.uf-worktrees/slot-1", "/workspace/.uf-worktrees/slot-1"), -1);
    assert.ok(at("--ro-bind-try", "/workspace/repo/.git", "/workspace/repo/.git") > slot);
    assert.ok(at("--ro-bind-try", "/vault", "/vault") > slot);
    // A write into a covered tree fails rather than landing in memory, and the
    // remount comes after the binds made inside it.
    const remount = at("--remount-ro", "/workspace/.uf-worktrees");
    assert.ok(remount > slot, "a remount before the binds inside it would refuse to make their mount points");
    assert.equal(at("--remount-ro", "/w/secret.env"), -1, "a file is covered by a read-only bind already");
    assert.equal(args.at(-1), "--");
    assert.ok(args.includes("--die-with-parent"));
  });
});

describe("piSandboxArgs — a covered tree inside the write set", () => {
  it("does not remount a covered path a writable bind sits over", () => {
    const args = mod.piSandboxArgs({
      denyRead: [{ path: "/tmp/other-run", directory: true }],
      hideFiles: [],
      writable: ["/tmp"],
      allowRead: [],
      readOnly: [],
      piDirs: [],
    });
    assert.equal(args.includes("--remount-ro"), false);
  });
});

describe("piSandboxPolicy", () => {
  const base = {
    writableRoots: ["/w/slot", "/w/repo/.git", "/tmp", "/home/node/.claude", "/home/node/.claude/projects"],
    readBoundary: { denyRead: ["/workspace/.uf-worktrees", "/gone"], allowRead: ["/w/slot"] },
    vault: { vaultPath: "/vault" },
    readsOnly: false,
    managed: { denyRead: ["/data"], denyWrite: ["/etc/claude-code"], credentialFiles: ["/home/node/.claude/.credentials.json"] },
    piDirs: ["/pi/cycles/abc", "/pi/sessions"],
    claudeConfigDir: "/home/node/.claude",
    isDirectory: (p: string) => (p === "/gone" ? null : true),
  };

  it("takes the operator's ~/.claude out of the write set, and drops a denial with nothing there", () => {
    const policy = mod.piSandboxPolicy(base);
    assert.deepEqual(policy.writable, ["/w/slot", "/w/repo/.git", "/tmp"]);
    assert.deepEqual(policy.denyRead.map((d) => d.path), ["/workspace/.uf-worktrees", "/data"]);
    assert.deepEqual(policy.hideFiles, ["/home/node/.claude/.credentials.json"]);
  });

  it("binds a read-only vault and the managed write denials read-only, and a writable vault not", () => {
    assert.deepEqual(mod.piSandboxPolicy(base).readOnly, ["/vault", "/etc/claude-code"]);
    assert.deepEqual(mod.piSandboxPolicy({ ...base, vault: { vaultPath: "/vault", writable: true } }).readOnly, ["/etc/claude-code"]);
  });

  it("writes nothing but Pi's own directories in a mode that may not edit", () => {
    const policy = mod.piSandboxPolicy({ ...base, readsOnly: true });
    assert.deepEqual(policy.writable, []);
    assert.deepEqual(policy.piDirs, ["/pi/cycles/abc", "/pi/sessions"]);
  });
});

describe("piSandboxRefusal", () => {
  it("refuses an install that cannot confine a cycle, and nothing else", () => {
    for (const confinement of ["none", "empty", "unknown"] as const) {
      assert.match(mod.piSandboxRefusal({ confinement, restrictsEgress: false, writableRoots: ["/w"] }) ?? "", /UF_SANDBOX=1/);
    }
    assert.match(mod.piSandboxRefusal({ confinement: "on", restrictsEgress: true, writableRoots: ["/w"] }) ?? "", /domains/);
    assert.match(mod.piSandboxRefusal({ confinement: "on", restrictsEgress: false, writableRoots: null }) ?? "", /write set/);
    assert.equal(mod.piSandboxRefusal({ confinement: "on", restrictsEgress: false, writableRoots: ["/w"] }), null);
  });
});

describe("piCycleEnv", () => {
  it("strips every Anthropic credential, telemetry and Pi config variable, and the policy's own", () => {
    const env = mod.piCycleEnv(
      {
        NODE_ENV: "test",
        PATH: "/usr/bin",
        GH_TOKEN: "gh",
        ANTHROPIC_API_KEY: "sk-ant",
        ANTHROPIC_OAUTH_TOKEN: "oauth",
        ANTHROPIC_FEDERATION_RULE_ID: "rule",
        CLAUDE_CODE_OAUTH_TOKEN: "cc",
        OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer ingest",
        PI_CODING_AGENT_DIR: "/home/node/.pi/agent",
        AWS_SECRET: "aws",
      },
      ["AWS_SECRET"],
    );
    assert.deepEqual(Object.keys(env).sort(), ["GH_TOKEN", "NODE_ENV", "PATH", "PI_OFFLINE"]);
    assert.equal(env.PI_OFFLINE, "1");
  });
});

describe("piSessionFileIn", () => {
  const entries = [
    "2026-11-28T13-03-36-109Z_01a22241-04ad-73c8-af64-11062d00194e.jsonl",
    "2026-11-28T13-03-57-114Z_01a22241-56ba-7459-80bf-2502c3b5edce.jsonl",
  ];

  it("finds a session by its whole id, never by a prefix of another", () => {
    assert.equal(
      mod.piSessionFileIn("/s", "01a22241-04ad-73c8-af64-11062d00194e", entries),
      path.join("/s", entries[0]!),
    );
    assert.equal(mod.piSessionFileIn("/s", "01a22241", entries), null);
    assert.equal(mod.piSessionFileIn("/s", "missing", entries), null);
  });

  it("refuses an id that is not one Pi's header could have named", () => {
    for (const id of ["../x", "*", "", "a b", "-x"]) assert.equal(mod.piSessionFileIn("/s", id, entries), null, id);
  });
});

describe("preparePiCycleDir", () => {
  it("writes a fresh directory of root's files, opened to the agent last, and removes it whole", () => {
    const dir = mod.preparePiCycleDir({
      signIn,
      model: "qwen3",
      placeholderToken: "local-provider",
      mcpToken: "cap-token",
      appendedPrompt: "Notices.",
      gatePatterns: mod.piGatePatterns(["Bash(pkill:*)"]),
    });
    assert.equal(path.dirname(dir.dir), mod.PI_CYCLES_DIR);
    assert.equal(fs.statSync(dir.dir).mode & 0o7777, 0o1777);
    assert.equal(fs.statSync(mod.PI_CYCLES_DIR).mode & 0o777, 0o711);
    for (const name of ["models.json", "settings.json", "mcp.json", "append-system-prompt.md", "uf-gate.js"]) {
      assert.equal(fs.statSync(path.join(dir.dir, name)).mode & 0o777, 0o644, name);
    }
    assert.equal(dir.mcp, true);
    assert.equal(dir.appendFile, path.join(dir.dir, "append-system-prompt.md"));
    assert.equal(mod.releasePiCycleDir(dir.dir), null);
    assert.equal(fs.existsSync(dir.dir), false);
  });

  // Pi names a context file by its path in the system prompt, and this
  // directory's path is new every cycle: an `AGENTS.md` here made every resumed
  // cycle append another copy of the rules to the conversation as a new system
  // message. So the rules ride the appended prompt, in order, and two cycles
  // append the same bytes.
  it("appends the operator's rules in order rather than writing them where Pi would name the path", () => {
    const prepare = () =>
      mod.preparePiCycleDir({
        signIn,
        model: "qwen3",
        placeholderToken: "local-provider",
        mcpToken: "cap-token",
        appendedPrompt: "Notices.",
        gatePatterns: [],
      });
    const first = prepare();
    const second = prepare();
    try {
      assert.notEqual(first.dir, second.dir);
      assert.equal(fs.existsSync(path.join(first.dir, "AGENTS.md")), false);
      const text = fs.readFileSync(first.appendFile!, "utf8");
      assert.equal(text, fs.readFileSync(second.appendFile!, "utf8"));
      const order = ["Operator memory.", "Rule A.", "Rule B.", "Notices."].map((s) => text.indexOf(s));
      assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), JSON.stringify(order));
      assert.doesNotMatch(text, /ANTHROPIC_BASE_URL/);
      assert.doesNotMatch(text, new RegExp(first.dir));
    } finally {
      mod.releasePiCycleDir(first.dir);
      mod.releasePiCycleDir(second.dir);
    }
  });

  it("writes no capability and no gate when the cycle has neither", () => {
    const dir = mod.preparePiCycleDir({
      signIn,
      model: "qwen3",
      placeholderToken: "local-provider",
      mcpToken: null,
      appendedPrompt: "",
      gatePatterns: [],
    });
    assert.equal(fs.existsSync(path.join(dir.dir, "mcp.json")), false);
    assert.equal(dir.mcp, false);
    assert.equal(dir.gateFile, null);
    // The operator's rules alone, with no notices beside them.
    assert.equal(fs.readFileSync(dir.appendFile!, "utf8").startsWith("Operator memory."), true);
    mod.releasePiCycleDir(dir.dir);
  });
});
