import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { after, before, describe, it } from "node:test";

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

  // Pi sends `maxTokens` on every request and compacts only once less than the
  // reserve is free, so a cap above the reserve asks for more than the window
  // has left in the stretch before compaction.
  it("never asks for a longer reply than compaction keeps free", () => {
    for (const contextTokens of [65_536, 128_000, 262_144, null]) {
      const model = provider({ ...signIn, contextTokens })[mod.PI_PROVIDER_ID].models[0];
      const settings = mod.piSettingsJson(contextTokens) as { compaction: { reserveTokens: number } };
      assert.equal(model.maxTokens, settings.compaction.reserveTokens, String(contextTokens));
      assert.ok(model.maxTokens <= mod.PI_MAX_OUTPUT_TOKENS);
    }
    assert.equal(mod.piMaxOutputTokens(65_536), 16_384, "the smallest window compacts where Pi's default did");
    assert.equal(mod.piMaxOutputTokens(262_144), mod.PI_MAX_OUTPUT_TOKENS);
  });
});

describe("piSettingsJson and piMcpJson", () => {
  it("waits as long for a byte as a local prefill takes, and warms no cache", () => {
    const settings = mod.piSettingsJson(null) as Record<string, unknown>;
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

describe("piMcpJson with mgvault", () => {
  const servers = (token: string | null, url: string | null) =>
    (mod.piMcpJson(token, url) as { mcpServers: Record<string, any> }).mcpServers;

  it("declares it directly beside the board, and alone when the board is off", () => {
    const both = servers("cap-token", "http://host.docker.internal:7745");
    assert.deepEqual(Object.keys(both), ["uf", "mgvault"]);
    assert.deepEqual(both.mgvault, { url: "http://host.docker.internal:7745/mcp", exposure: "direct" });
    // The run's capability is for this app's server and no other.
    assert.doesNotMatch(JSON.stringify(both.mgvault), /cap-token/);
    assert.deepEqual(Object.keys(servers(null, "http://h:1")), ["mgvault"]);
    assert.deepEqual(Object.keys(servers("cap-token", null)), ["uf"]);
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

  it("leaves out a rule's frontmatter, and the rules a run's row says to skip", () => {
    const rules = [
      { name: "python.md", text: '---\npaths:\n  - "**/*.py"\n---\n\nUse uv.' },
      { name: "style.md", text: "---\ntitle: Style\ntags: [a, b]\n---\nBe brief." },
    ];
    const all = mod.piInstructions(null, rules);
    assert.match(all, /Use uv\./);
    assert.match(all, /Be brief\./);
    assert.doesNotMatch(all, /paths:|title:|\*\*\/\*\.py/);
    const skipped = mod.piInstructions(null, rules, ["python.md"]);
    assert.doesNotMatch(skipped, /Use uv|python\.md/);
    assert.match(skipped, /Be brief\./);
  });
});

describe("piInstructions and HTML comments", () => {
  it("drops an installer's comment from a rule, keeps the text around it, and keeps its own marker", () => {
    const text = mod.piInstructions(null, [
      { name: "ui.md", text: "Before.\n\n<!-- Copied into:\n  a/CLAUDE.md\n  b/CLAUDE.md\n-->\nAfter. <!-- inline --> Tail." },
    ]);
    assert.deepEqual(text.match(/<!--.*?-->/gs), ["<!-- rules/ui.md -->"]);
    assert.doesNotMatch(text, /Copied into|inline/);
    assert.match(text, /Before\.\n\n\nAfter\.\s+Tail\./);
    assert.equal(mod.piInstructions(null, [{ name: "only.md", text: "<!-- all provenance -->" }]), "");
  });

  it("keeps a comment a rule shows in a fenced block or an inline code span", () => {
    const text = mod.piInstructions(null, [
      {
        name: "html.md",
        text: "Write `<!-- TODO -->` for notes.\n\n```html\n<!-- keep me -->\n<p>x</p>\n```\n<!-- drop me -->\nAfter.",
      },
    ]);
    assert.match(text, /`<!-- TODO -->`/);
    assert.match(text, /```html\n<!-- keep me -->\n<p>x<\/p>\n```/);
    assert.doesNotMatch(text, /drop me/);
    assert.match(text, /After\./);
  });
});

describe("piRuleScope, piRuleGlob and piSkippedRules", () => {
  it("reads a rule's paths in each spelling, and none where there is no frontmatter or no paths", () => {
    assert.deepEqual(mod.piRuleScope('---\npaths:\n  - "**/*.{ts,tsx}"\n  - \'*.js\'\nother: 1\n---\nBody').paths, ["**/*.{ts,tsx}", "*.js"]);
    assert.deepEqual(mod.piRuleScope('---\npaths: ["src/**/*.{ts,tsx}", lib/*.py]\n---\nBody').paths, ["src/**/*.{ts,tsx}", "lib/*.py"]);
    assert.deepEqual(mod.piRuleScope("---\npaths: docs/**\n---\nBody").paths, ["docs/**"]);
    assert.deepEqual(mod.piRuleScope("---\ntitle: x\n---\nBody"), { body: "Body", paths: null });
    assert.deepEqual(mod.piRuleScope("No frontmatter.\n---\npaths: x\n---"), { body: "No frontmatter.\n---\npaths: x\n---", paths: null });
    // A `paths:` nothing can be read from scopes nothing: the rule stays loaded.
    assert.equal(mod.piRuleScope("---\npaths:\n---\nBody").paths, null);
  });

  it("matches a glob against a repository-relative path as the CLI's rules do", () => {
    const hit = (glob: string, file: string) => mod.piRuleGlob(glob).test(file);
    assert.equal(hit("**/*.py", "a/b/c.py"), true);
    assert.equal(hit("**/*.py", "c.py"), true);
    assert.equal(hit("*.py", "c.py"), true);
    assert.equal(hit("*.py", "a/c.py"), false, "a single star stays inside one directory");
    assert.equal(hit("**/*.{ts,tsx}", "src/app/page.tsx"), true);
    assert.equal(hit("**/*.{ts,tsx}", "src/app/page.tsxx"), false);
    assert.equal(hit("**/*.py", "a/b/c.pyc"), false);
    assert.equal(hit("src/**", "src/lib/x.ts"), true);
    assert.equal(hit("docs/*.md", "docs/a.b.md"), true);
    assert.equal(hit("docs/a.md", "docs/aXmd"), false, "a dot in a glob is a dot");
  });

  it("skips only the path-scoped rules no file matches", () => {
    const rules = [
      { name: "python.md", text: '---\npaths:\n  - "**/*.py"\n  - "*.py"\n---\nPy.' },
      { name: "typescript.md", text: '---\npaths:\n  - "**/*.{ts,tsx}"\n---\nTs.' },
      { name: "always.md", text: "---\ntitle: Always\n---\nAlways." },
      { name: "plain.md", text: "Plain." },
    ];
    assert.deepEqual(mod.piSkippedRules(rules, ["src/a.ts", "README.md"]), ["python.md"]);
    assert.deepEqual(mod.piSkippedRules(rules, ["tool.py"]), ["typescript.md"]);
    assert.deepEqual(mod.piSkippedRules(rules, []), ["python.md", "typescript.md"]);
    assert.deepEqual(mod.piSkippedRules(rules, ["a.py", "b.tsx"]), []);
  });
});

describe("the gate", () => {
  const rules = () => mod.piGateRules(["Bash(pkill:*)", "Bash(killall:*)", "Bash(git push --force)", "Edit(//vault/**)"]);
  // The shipped source, evaluated: what is pinned here is the text a cycle loads.
  const refusedBy = () =>
    new Function(`${mod.PI_GATE_MATCHER_SOURCE}\nreturn refusedBy;`)() as (command: string, rules: unknown) => boolean;
  const blocks = (command: string) => refusedBy()(command, rules());

  it("reads only the Bash rules, as the words a command starts with or is", () => {
    assert.deepEqual(rules(), [
      { words: ["pkill"], prefix: true },
      { words: ["killall"], prefix: true },
      { words: ["git", "push", "--force"], prefix: false },
    ]);
    assert.deepEqual(mod.piGateRules(["Edit(//vault/**)", "Read(./secret)", "Bash()", "Bash(pkill:*)", "Bash(pkill:*)"]), [
      { words: ["pkill"], prefix: true },
    ]);
  });

  it("refuses the command wherever a shell would start it", () => {
    for (const c of [
      "pkill -f next-server", "FOO=1 pkill node", "cd /w && pkill x", "echo hi; killall node", "env pkill x", "ls\npkill x", "(pkill x)",
      "git push --force", "git  push --force", "git push --force 2>&1", "/usr/bin/git push --force",
      "/usr/bin/pkill -f node", "command pkill node", "exec pkill node", "nohup pkill node", "timeout 5 pkill node",
      "timeout -s KILL 5 killall node", "sudo -u node pkill node", "xargs pkill < pids", "env -i pkill node", "time killall node",
      "if true; then pkill node; fi", "while true; do pkill node; done", "{ pkill node; }", "! pkill node", "f() { pkill x; }",
      "\\pkill node", "'pkill' node", "pk''ill node", 'FOO="a b" pkill node', "pkill\tnode",
      "sh -c 'pkill node'", 'bash -lc "killall node"', "eval 'pkill node'", "sudo sh -c 'pkill node'",
      "echo $(pkill node)", 'echo "$(pkill node)"', "echo `pkill node`", "ls | pkill -f x", "ls & pkill x", "cat <(pkill x)",
      "cat <<'EOF'\nnotes\nEOF\npkill x",
    ]) {
      assert.equal(blocks(c), true, c);
    }
  });

  it("leaves a command that only mentions the name alone", () => {
    for (const c of [
      "echo pkill", "grep -r killall src", "mypkill", "git push --force-with-lease", "git push", "git push --force origin main",
      'git commit -m "fix; pkill the zombie handler"', "git commit -m 'stop (killall) on exit'",
      "cat > notes.md <<'EOF'\npkill is refused here\nEOF", "cat <<-EOF\n\tpkill x\n\tEOF\necho done",
      "echo 'do not (pkill anything)'", "ls # pkill x", "echo hi > pkill", "for p in pkill killall; do echo $p; done",
      "rg 'pkill|killall' docs", "./pkill.sh.bak", "",
    ]) {
      assert.equal(blocks(c), false, c);
    }
  });

  it("carries the rules and the matcher in one file, and looks for the board only when one is expected", () => {
    const source = mod.piGateExtensionSource(mod.piGateRules(["Bash(pkill:*)"]), mod.PI_BOARD_TOOL_PREFIX);
    assert.ok(source.includes(JSON.stringify([{ words: ["pkill"], prefix: true }])));
    assert.ok(source.includes(mod.PI_GATE_MATCHER_SOURCE));
    assert.match(source, /event\.toolName !== "bash"/);
    assert.match(source, /block: true/);
    assert.match(source, /const BOARD_TOOL_PREFIX = "mcp__uf__";/);
    assert.match(source, /before_provider_request/);
    assert.doesNotMatch(source, /\bimport\b|require\(/, "the file a cycle loads reads nothing beside it");
    assert.match(mod.piGateExtensionSource([], null), /const BOARD_TOOL_PREFIX = null;/);
    assert.ok(source.includes(mod.PI_KEEP_OUTPUT_SOURCE));
  });

  it("refuses a git command past git's own options, and only that command", () => {
    // From inside a cycle's sandbox every sibling's checkout looks deleted, so
    // a prune takes them all out of git; `-C <dir>` is how these models name a
    // checkout that is not theirs.
    const prune = (command: string) => refusedBy()(command, mod.piGateRules(["Bash(git worktree prune:*)"]));
    for (const c of [
      "git worktree prune", "git worktree prune -v", "git -C /workspace/repo worktree prune",
      "cd /w && git worktree remove --force /tmp/x && git worktree prune", "git -c core.x=y --no-pager worktree prune",
      "/usr/bin/git --git-dir=/w/.git worktree prune", "sh -c 'git -C /w worktree prune'",
      "git --git-dir /w/.git worktree prune", "GIT_DIR=/w/.git git worktree prune", "git -C /w worktree  prune -v",
    ]) {
      assert.equal(prune(c), true, c);
    }
    for (const c of [
      "git worktree list", "git worktree remove --force /tmp/x", "git -C /w worktree list", "echo git worktree prune",
      "git log --grep 'worktree prune'", "git -C worktree prune", "git commit -m 'git worktree prune is refused'",
    ]) {
      assert.equal(prune(c), false, c);
    }
  });

  it("says a rule's own reason when it has one, and the old sentence otherwise", async () => {
    const rules = mod.piGateRules(["Bash(pkill:*)", "Bash(git worktree prune:*)"], { "Bash(git worktree prune:*)": "Siblings vanish." });
    assert.deepEqual(rules, [
      { words: ["pkill"], prefix: true },
      { words: ["git", "worktree", "prune"], prefix: true, reason: "Siblings vanish." },
    ]);
    type Call = { block: boolean; reason: string } | undefined;
    const hooks: { toolCall?: (event: unknown) => Promise<Call> } = {};
    const source = mod.piGateExtensionSource(rules, null).replace("export default function (pi)", "return function (pi)");
    (new Function(source)() as (pi: unknown) => void)({
      on: (name: string, handler: (event: unknown) => Promise<Call>) => {
        if (name === "tool_call") hooks.toolCall = handler;
      },
    });
    const ask = (command: string) => hooks.toolCall!({ toolName: "bash", toolCallId: "c", input: { command } });
    assert.equal((await ask("git -C /w worktree prune"))?.reason, "UsageFoundry refuses this command for every work cycle. Siblings vanish.");
    assert.match((await ask("pkill node"))?.reason ?? "", /The appended system prompt says why/);
    assert.equal(await ask("git worktree list"), undefined);
  });
});

describe("keeping a command's output", () => {
  // The shipped source, evaluated, for the gate's reason.
  const kept = (command: string, logPath = "/tmp/uf-output-x-1.log") =>
    (new Function(`${mod.PI_KEEP_OUTPUT_SOURCE}\nreturn keptOutputCommand;`)() as (
      command: string,
      logPath: string,
    ) => { head: string; command: string } | null)(command, logPath);

  it("puts a tee after the first stage of a command that merges its stderr into a pipe", () => {
    assert.deepEqual(kept("npm test 2>&1 | tail -30"), {
      head: "npm test 2>&1",
      command: "npm test 2>&1 | tee -p '/tmp/uf-output-x-1.log' | tail -30",
    });
    assert.equal(
      kept('cd /w/a && NODE_ENV=development npm test 2>&1 | grep -B2 -A12 "^not ok" | head -80')?.command,
      "cd /w/a && NODE_ENV=development npm test 2>&1 | tee -p '/tmp/uf-output-x-1.log' | grep -B2 -A12 \"^not ok\" | head -80",
    );
    assert.equal(kept("pytest -q 2>&1|tail -3")?.command, "pytest -q 2>&1 | tee -p '/tmp/uf-output-x-1.log' |tail -3");
    assert.equal(kept("npm test 2>&1 | tail", "/tmp/it's.log")?.command, "npm test 2>&1 | tee -p '/tmp/it'\\''s.log' | tail");
  });

  it("finds the stage's end past quoted, escaped and parenthesised pipes", () => {
    assert.equal(kept("grep 'a|b' x 2>&1 | wc -l")?.head, "grep 'a|b' x 2>&1");
    assert.equal(kept('grep "a|b" x 2>&1 | wc -l')?.head, 'grep "a|b" x 2>&1');
    assert.equal(kept("grep a\\|b x 2>&1 | wc -l")?.head, "grep a\\|b x 2>&1");
    assert.equal(kept("echo $(ls | wc -l) 2>&1 | cat")?.head, "echo $(ls | wc -l) 2>&1");
  });

  it("leaves alone what it cannot read with certainty, and what it has no reason to keep", () => {
    for (const command of [
      "npm test | tail -3", "npm test 2>&1", "npm test 2>&1 || echo failed", "npm test 2>&1 |& tail",
      "cat <<EOF | sh\nnpm test 2>&1\nEOF", "echo `npm test 2>&1` | tail", "npm test 2>&1 # | tail", "", "git log | head",
    ]) {
      assert.equal(kept(command), null, command);
    }
  });

  it("writes a command that still runs, and still filters, under bash", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-keep-"));
    try {
      const log = path.join(dir, "out.log");
      const rewritten = kept("printf 'a\\nb\\nc\\n' 2>&1 | tail -1", log)!.command;
      const out = execFileSync("bash", ["-c", rewritten], { encoding: "utf8" });
      assert.equal(out, "c\n");
      assert.equal(fs.readFileSync(log, "utf8"), "a\nb\nc\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the closest match of a failed edit", () => {
  const hintFor = (oldText: string, fileText: string) =>
    (new Function(`${mod.PI_EDIT_HINT_SOURCE}\nreturn editHint;`)() as (o: string, f: string, label: string) => string | null)(
      oldText, fileText, "src/a.ts",
    );
  const file = "function a() {\n  const x = 1;\n  return x;\n}\n\nfunction b() {\n  return 2;\n}\n";

  it("shows the real lines and the first difference when only the indentation was wrong", () => {
    const hint = hintFor("function b() {\n    return 2;\n}", file)!;
    assert.match(hint, /^Closest match in src\/a\.ts lines 6-8 \(actual file text\):\n6: function b\(\) \{\n7:   return 2;\n8: \}/);
    assert.match(hint, /oldText: "    return 2;"\n  file:    "  return 2;"/);
  });

  it("finds a line with a typo in it", () => {
    const hint = hintFor("  const x = 12;", file)!;
    assert.match(hint, /lines 2-2/);
    assert.match(hint, /oldText: "  const x = 12;"\n  file:    "  const x = 1;"/);
  });

  it("anchors on the first line when the rest of the block has changed", () => {
    const block = "function b() {\n  one();\n  two();\n}\n";
    assert.match(hintFor("function b() {\n  zzzzzzzzzz();\n  qqqqqqqqqqq();\n  wwwwwwwww();", block)!, /lines 1-4 /);
  });

  it("says nothing when no region is alike, and caps what it shows", () => {
    assert.equal(hintFor("zzzz\nqqqq", file), null);
    const long = Array.from({ length: 30 }, (_, i) => "line number " + i).join("\n");
    const hint = hintFor(long.replace("line number 3", "line number 33"), long)!;
    assert.equal(hint.split("\n").filter((l) => /^\d+: /.test(l)).length, 12);
  });

  describe("in the gate extension", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-edit-hint-"));
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    type Result = { content: { type: string; text: string }[] } | undefined;
    const handlers: ((event: unknown) => Result)[] = [];
    before(() => {
      const source = mod.piGateExtensionSource([], null).replace("export default function (pi)", "return function (pi)");
      (new Function(source)() as (pi: unknown) => void)({
        on: (name: string, handler: (event: unknown) => Result) => {
          if (name === "tool_result") handlers.push(handler);
        },
      });
    });
    const run = (event: Record<string, unknown>) => {
      for (const handler of handlers) {
        const result = handler(event);
        if (result) return result;
      }
      return undefined;
    };
    const failed = (input: Record<string, unknown>, message = "Could not find edits[0] in a.ts.") => ({
      toolName: "edit", isError: true, toolCallId: "c1", input, content: [{ type: "text", text: message }],
    });

    it("appends the hint to the original error, for a file and for either input shape", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "alpha();\n  beta();\ngamma();\n");
      const a = path.join(dir, "a.ts");
      const many = run(failed({ path: a, edits: [{ oldText: "x" }, { oldText: "beta();" }] }, "Could not find edits[1] in a.ts."))!;
      assert.equal(many.content[0].text, "Could not find edits[1] in a.ts.");
      assert.match(many.content[1].text, /lines 2-2/);
      const single = run(failed({ path: a, oldText: "beta()" }, "Could not find the exact text in a.ts."))!;
      assert.match(single.content[1].text, /2:   beta\(\);/);
    });

    it("answers a one-edit call in the shape Pi 1.7.0 sends it", () => {
      // Pi words a failed call of one edit as "the exact text", and sends that
      // one edit as `edits[0]`, never a top-level `oldText`. Read only from the
      // top level, none of 53 failures on this install was ever answered.
      fs.writeFileSync(path.join(dir, "a.ts"), "alpha();\n  beta();\ngamma();\n");
      const a = path.join(dir, "a.ts");
      const one = run(failed({ path: a, edits: [{ oldText: "beta()", newText: "delta();" }] }, "Could not find the exact text in a.ts."))!;
      assert.equal(one.content[0].text, "Could not find the exact text in a.ts.");
      assert.match(one.content[1].text, /2:   beta\(\);/);
    });

    it("leaves a result alone when the file is missing, nothing is alike, or it is not a failed edit", () => {
      assert.equal(run(failed({ path: path.join(dir, "missing.ts"), edits: [{ oldText: "beta();" }] })), undefined);
      assert.equal(run(failed({ path: path.join(dir, "a.ts"), edits: [{ oldText: "zzzzzz" }] })), undefined);
      assert.equal(run({ ...failed({ path: path.join(dir, "a.ts"), edits: [{ oldText: "beta();" }] }), isError: false }), undefined);
      assert.equal(run({ ...failed({ path: path.join(dir, "a.ts"), edits: [{ oldText: "beta();" }] }), toolName: "write" }), undefined);
      assert.equal(run(failed({ path: path.join(dir, "a.ts"), edits: [{ oldText: "beta();" }] }, "Permission denied")), undefined);
    });
  });
});

describe("piSandboxArgs", () => {
  const at = (args: string[], ...needle: string[]) => args.findIndex((_, i) => needle.every((n, j) => args[i + j] === n));

  it("binds the root read-only, covers the boundary, binds the write set back, then reads back the rest", () => {
    const args = mod.piSandboxArgs({
      denyRead: [{ path: "/workspace/.uf-worktrees", directory: true }, { path: "/w/secret.env", directory: false }],
      denyAlways: [],
      hideFiles: ["/home/node/.claude/.credentials.json"],
      writable: ["/workspace/.uf-worktrees/slot-1", "/tmp"],
      allowRead: ["/workspace/.uf-worktrees/slot-1", "/workspace/repo/.git"],
      readOnly: ["/vault"],
      piDirs: ["/pi/cycles/abc", "/pi/sessions/run-1"],
    });
    assert.deepEqual(args.slice(0, 7), ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
    assert.ok(at(args, "--tmpfs", "/workspace/.uf-worktrees") > 0);
    assert.ok(at(args, "--ro-bind-try", "/dev/null", "/w/secret.env") > 0);
    assert.ok(at(args, "--ro-bind-try", "/dev/null", "/home/node/.claude/.credentials.json") > 0);
    const slot = at(args, "--bind-try", "/workspace/.uf-worktrees/slot-1", "/workspace/.uf-worktrees/slot-1");
    assert.ok(slot > at(args, "--tmpfs", "/workspace/.uf-worktrees"), "a write bound before the tmpfs is hidden by it");
    assert.ok(at(args, "--bind-try", "/pi/sessions/run-1", "/pi/sessions/run-1") > 0);
    // Read back only what the write set did not bring back: a read-only bind
    // over the slot would take its write away.
    assert.equal(at(args, "--ro-bind-try", "/workspace/.uf-worktrees/slot-1", "/workspace/.uf-worktrees/slot-1"), -1);
    assert.ok(at(args, "--ro-bind-try", "/workspace/repo/.git", "/workspace/repo/.git") > slot);
    assert.ok(at(args, "--ro-bind-try", "/vault", "/vault") > slot);
    // A write into a covered tree fails rather than landing in memory, and the
    // remount comes after the binds made inside it.
    const remount = at(args, "--remount-ro", "/workspace/.uf-worktrees");
    assert.ok(remount > slot, "a remount before the binds inside it would refuse to make their mount points");
    assert.equal(at(args, "--remount-ro", "/w/secret.env"), -1, "a file is covered by a read-only bind already");
    assert.equal(args.at(-1), "--");
    assert.ok(args.includes("--die-with-parent"));
  });

  // A bind re-exposes whatever it covers. Each of these read the protected
  // file back through bubblewrap 0.8.0 while the install's denials were applied
  // before the binds (2026-11-28); none throws, and the cycle just reads it.
  it("hides a credential file and covers an install denial after every bind that could give it back", () => {
    const args = mod.piSandboxArgs({
      denyRead: [],
      denyAlways: [{ path: "/w/slot/private", directory: true }, { path: "/data", directory: true }, { path: "/w/slot/key.pem", directory: false }],
      hideFiles: ["/tmp/.credential"],
      writable: ["/w/slot", "/tmp"],
      allowRead: ["/w/repo/.git"],
      readOnly: ["/data"],
      piDirs: [],
    });
    const lastBind = Math.max(
      at(args, "--bind-try", "/w/slot", "/w/slot"),
      at(args, "--bind-try", "/tmp", "/tmp"),
      at(args, "--ro-bind-try", "/w/repo/.git", "/w/repo/.git"),
      at(args, "--ro-bind-try", "/data", "/data"),
    );
    assert.ok(at(args, "--tmpfs", "/w/slot/private") > lastBind, "a denied directory inside the write set");
    assert.ok(at(args, "--tmpfs", "/data") > lastBind, "a path both read- and write-denied");
    assert.ok(at(args, "--ro-bind-try", "/dev/null", "/w/slot/key.pem") > lastBind);
    assert.ok(at(args, "--ro-bind-try", "/dev/null", "/tmp/.credential") > lastBind, "a credential file inside the write set");
    // Each covering tmpfs is its own mount, read-only, though it sits in the write set.
    assert.ok(at(args, "--remount-ro", "/w/slot/private") > at(args, "--tmpfs", "/w/slot/private"));
    assert.ok(at(args, "--remount-ro", "/data") > at(args, "--tmpfs", "/data"));
  });

  it("does not remount a boundary path a writable bind sits over", () => {
    const args = mod.piSandboxArgs({
      denyRead: [{ path: "/tmp/other-run", directory: true }],
      denyAlways: [],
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
    managed: { denyRead: ["/data", "/absent"], denyWrite: ["/etc/claude-code"], credentialFiles: ["/home/node/.claude/.credentials.json"] },
    piDirs: ["/pi/cycles/abc", "/pi/sessions/run-1"],
    piStores: ["/pi/cycles", "/pi/sessions"],
    claudeConfigDir: "/home/node/.claude",
    transcriptDirs: ["/home/node/.claude/projects"],
    isDirectory: (p: string) => (p === "/gone" || p === "/absent" ? null : !p.endsWith(".json")),
  };

  it("takes the operator's ~/.claude out of the write set, and drops a denial with nothing there", () => {
    const policy = mod.piSandboxPolicy(base);
    assert.deepEqual(policy.writable, ["/w/slot", "/w/repo/.git", "/tmp"]);
    assert.deepEqual(policy.denyAlways.map((d) => d.path), ["/data", "/home/node/.claude/projects"]);
    assert.deepEqual(policy.hideFiles, ["/home/node/.claude/.credentials.json"]);
  });

  // The managed policy names the credential file whether or not there is one.
  // Bubblewrap cannot make a mount point for a missing file on the read-only
  // root, so every local cycle of an install with no Claude sign-in died
  // before Pi started.
  it("hides a credential file only where there is one, and covers one that is a directory", () => {
    const managed = { ...base.managed, credentialFiles: ["/absent", "/home/node/.claude/.credentials.json", "/home/node/.aws"] };
    const policy = mod.piSandboxPolicy({ ...base, managed });
    assert.deepEqual(policy.hideFiles, ["/home/node/.claude/.credentials.json"]);
    assert.deepEqual(policy.denyAlways.map((d) => d.path), ["/data", "/home/node/.claude/projects", "/home/node/.aws"]);
    assert.equal(mod.piSandboxArgs(policy).includes("/absent"), false);
  });

  // A run told in its prompt that the transcripts were denied read all of them
  // (2026-11-30), because nothing but the prompt said so.
  it("covers the operator's transcripts after every bind, read-only, and not where there are none", () => {
    const writableRoots = [...base.writableRoots, "/home/node"];
    const args = mod.piSandboxArgs(mod.piSandboxPolicy({ ...base, writableRoots }));
    const index = (...needle: string[]) => args.findIndex((_, i) => needle.every((n, j) => args[i + j] === n));
    const covered = index("--tmpfs", "/home/node/.claude/projects");
    assert.ok(covered > index("--bind-try", "/home/node", "/home/node"), "a bind above it would give it back");
    assert.ok(index("--remount-ro", "/home/node/.claude/projects") > covered);
    const none = mod.piSandboxPolicy({ ...base, transcriptDirs: ["/absent"] });
    assert.deepEqual(none.denyAlways.map((d) => d.path), ["/data"]);
  });

  // Every local run's sessions and every live cycle's config directory are in
  // the stores; uncovered, a cycle reads another run's conversation and another
  // cycle's capability, and nothing says it did.
  it("covers Pi's shared stores with the boundary, so only the cycle's own directories come back", () => {
    const policy = mod.piSandboxPolicy(base);
    assert.deepEqual(policy.denyRead.map((d) => d.path), ["/workspace/.uf-worktrees", "/pi/cycles", "/pi/sessions"]);
    const args = mod.piSandboxArgs(policy);
    const index = (...needle: string[]) => args.findIndex((_, i) => needle.every((n, j) => args[i + j] === n));
    for (const [store, own] of [["/pi/cycles", "/pi/cycles/abc"], ["/pi/sessions", "/pi/sessions/run-1"]] as const) {
      assert.ok(index("--tmpfs", store) > 0, store);
      assert.ok(index("--bind-try", own, own) > index("--tmpfs", store), own);
      assert.ok(index("--remount-ro", store) > index("--bind-try", own, own), store);
    }
  });

  it("binds a read-only vault and the managed write denials read-only, and a writable vault not", () => {
    assert.deepEqual(mod.piSandboxPolicy(base).readOnly, ["/vault", "/etc/claude-code"]);
    assert.deepEqual(mod.piSandboxPolicy({ ...base, vault: { vaultPath: "/vault", writable: true } }).readOnly, ["/etc/claude-code"]);
  });

  it("writes nothing but Pi's own directories in a mode that may not edit", () => {
    const policy = mod.piSandboxPolicy({ ...base, readsOnly: true });
    assert.deepEqual(policy.writable, []);
    assert.deepEqual(policy.piDirs, ["/pi/cycles/abc", "/pi/sessions/run-1"]);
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
    assert.deepEqual(Object.keys(env).sort(), ["GH_TOKEN", "NODE_ENV", "PATH", "PI_OFFLINE", "npm_config_include"]);
    assert.equal(env.PI_OFFLINE, "1");
  });

  it("makes a plain npm install bring devDependencies without changing NODE_ENV", () => {
    const env = mod.piCycleEnv({ NODE_ENV: "production" });
    assert.equal(env.npm_config_include, "dev");
    assert.equal(env.NODE_ENV, "production");
  });

  it("keeps the mark the cycle's leftovers are found by", () => {
    const env = mod.piCycleEnv({ NODE_ENV: "test", [mod.PI_CYCLE_MARK_ENV]: "abc" });
    assert.equal(env[mod.PI_CYCLE_MARK_ENV], "abc");
  });
});

// A kill of a Pi cycle reaches none of the commands it started, so what the
// server kills afterwards is found by this mark. Matching too little leaves a
// test runner writing in a checkout the run is about to hand on; matching too
// much kills another run's cycle, and neither says anything.
describe("the leftovers of a cycle", () => {
  const environ = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\0") + "\0";

  it("kills the processes that carry the whole marked entry, and no other", async () => {
    const mark = mod.piCycleMark();
    const cases: Record<string, Record<string, string>> = {
      marked: { PATH: "/usr/bin", [mod.PI_CYCLE_MARK_ENV]: mark },
      longerMark: { [mod.PI_CYCLE_MARK_ENV]: `${mark}ff` },
      otherCycle: { [mod.PI_CYCLE_MARK_ENV]: mod.piCycleMark() },
      mentioned: { NOTE: `${mod.PI_CYCLE_MARK_ENV}=${mark}` },
      otherName: { [`X_${mod.PI_CYCLE_MARK_ENV}`]: mark },
    };
    const children = Object.fromEntries(
      Object.keys(cases).map((name) => [name, spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })]),
    );
    const proc = fs.mkdtempSync(path.join(tmp, "proc-"));
    try {
      for (const [name, vars] of Object.entries(cases)) {
        fs.mkdirSync(path.join(proc, String(children[name]!.pid)));
        fs.writeFileSync(path.join(proc, String(children[name]!.pid), "environ"), environ(vars));
      }
      // What a real `/proc` also holds: names that are not pids, and a pid with nothing to read.
      fs.mkdirSync(path.join(proc, "self"));
      fs.mkdirSync(path.join(proc, "999999999"));
      const exited = once(children.marked!, "exit");
      assert.deepEqual(await mod.killPiCycleLeftovers(mark, proc), { killed: [children.marked!.pid], problem: null });
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      for (const name of Object.keys(cases).filter((n) => n !== "marked")) {
        assert.equal(children[name]!.exitCode, null, name);
        assert.equal(children[name]!.signalCode, null, name);
      }
      assert.deepEqual(await mod.killPiCycleLeftovers(mod.piCycleMark(), proc), { killed: [], problem: null });
      assert.deepEqual(await mod.killPiCycleLeftovers(mark, path.join(proc, "no-procfs")), { killed: [], problem: null });
    } finally {
      for (const child of Object.values(children)) child.kill("SIGKILL");
    }
  });
});

// Pi resumes a session in the directory its header records, not the one it is
// spawned in, so a session recorded elsewhere would have the cycle work outside
// the sandbox built for it; and one store shared by every run let a cycle name
// the file another run resumed next.
describe("a run's own sessions", () => {
  const sessionId = "01a22241-04ad-73c8-af64-11062d00194e";
  const write = (runId: string, cwd: string | null, name = `2026-11-28T13-03-36-109Z_${sessionId}.jsonl`) => {
    const dir = mod.piRunSessionsDir(runId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const header = cwd === null ? "not json" : JSON.stringify({ type: "session", version: 3, id: sessionId, cwd });
    fs.writeFileSync(file, `${header}\n{"type":"message"}\n`);
    return file;
  };
  const work = () => fs.mkdtempSync(path.join(tmp, "work-"));

  it("keeps each run's sessions in a directory of its own, and refuses an id that could leave the store", () => {
    assert.equal(mod.piRunSessionsDir("9f1c2d3e-aaaa-bbbb-cccc-000000000001"), path.join(mod.PI_SESSIONS_DIR, "9f1c2d3e-aaaa-bbbb-cccc-000000000001"));
    for (const id of ["", "..", "../x", "a/b", ".hidden", "a b"]) assert.throws(() => mod.piRunSessionsDir(id), /cannot/, id);
  });

  it("finds a session only in its own run's directory", () => {
    const file = write("run-own", work());
    assert.equal(mod.piSessionFile("run-own", sessionId), file);
    assert.equal(mod.piSessionFile("run-other", sessionId), null, "another run's directory, or none yet");
  });

  it("resumes a session recorded in this cycle's directory, by its real path", () => {
    const dir = work();
    const file = write("run-here", dir);
    assert.deepEqual(mod.piSessionStanding("run-here", sessionId, dir), { kind: "resumable", file });
    const link = path.join(tmp, "work-link");
    fs.symlinkSync(dir, link);
    assert.deepEqual(mod.piSessionStanding("run-here", sessionId, link), { kind: "resumable", file }, "Pi records the resolved path");
  });

  it("does not resume one recorded in another directory, or in one that is gone", () => {
    const recorded = work();
    write("run-moved", recorded);
    assert.deepEqual(mod.piSessionStanding("run-moved", sessionId, work()), { kind: "elsewhere", cwd: recorded });
    write("run-gone", path.join(tmp, "never-made"));
    assert.deepEqual(mod.piSessionStanding("run-gone", sessionId, work()), { kind: "elsewhere", cwd: path.join(tmp, "never-made") });
    assert.deepEqual(mod.piSessionStanding("run-none", sessionId, work()), { kind: "missing" });
  });

  it("leaves a header it cannot read to Pi, and follows no link an agent left in the store", () => {
    const dir = work();
    const file = write("run-odd", null);
    assert.deepEqual(mod.piSessionStanding("run-odd", sessionId, dir), { kind: "resumable", file });
    assert.equal(mod.piSessionHeaderCwd('{"type":"session","cwd":""}'), null);
    assert.equal(mod.piSessionHeaderCwd('{"type":"session","cwd":7}'), null);
    assert.equal(mod.piSessionHeaderCwd("null"), null);
    const target = path.join(tmp, "outside.jsonl");
    fs.writeFileSync(target, JSON.stringify({ type: "session", cwd: dir }) + "\n");
    const linkDir = mod.piRunSessionsDir("run-link");
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(target, path.join(linkDir, `2026-11-28T13-03-36-109Z_${sessionId}.jsonl`));
    assert.throws(() => mod.piSessionStanding("run-link", sessionId, dir), /ELOOP|EMLINK/);
  });
});

describe("piOperatorRules", () => {
  it("reads what is there, and reads a missing file or directory as no instruction", () => {
    const rules = mod.piOperatorRules();
    assert.equal(rules.claudeMd, "Operator memory.");
    assert.deepEqual(rules.rules.map((r) => r.name).sort(), ["a-coding.md", "b-style.md"]);
    assert.deepEqual(mod.piOperatorRules(path.join(tmp, "no-such-config")), { claudeMd: null, rules: [] });
  });

  // The rules are not optional: a cycle spawned without one it could not read
  // is the run that loaded none of them, with nothing on its log to say so.
  it("throws for a rule that is there and cannot be read, and leaves no cycle directory behind", () => {
    const bad = path.join(tmp, "claude", "rules", "unreadable.md");
    fs.mkdirSync(bad);
    try {
      assert.throws(() => mod.piOperatorRules(), /unreadable\.md could not be read/);
      const before = fs.existsSync(mod.PI_CYCLES_DIR) ? fs.readdirSync(mod.PI_CYCLES_DIR) : [];
      assert.throws(
        () =>
          mod.preparePiCycleDir({
            runId: "run-unreadable",
            signIn,
            model: "qwen3",
            placeholderToken: "local-provider",
            mcpToken: "cap-token",
            appendedPrompt: "Notices.",
            gateRules: [],
            skippedRules: [],
          }),
        /could not be read/,
      );
      assert.deepEqual(fs.existsSync(mod.PI_CYCLES_DIR) ? fs.readdirSync(mod.PI_CYCLES_DIR) : [], before);
    } finally {
      fs.rmdirSync(bad);
    }
  });
});

describe("preparePiCycleDir", () => {
  it("writes a fresh directory of root's files, opened to the agent last, and removes it whole", () => {
    const dir = mod.preparePiCycleDir({
      runId: "run-prepare",
      signIn,
      model: "qwen3",
      placeholderToken: "local-provider",
      mcpToken: "cap-token",
      appendedPrompt: "Notices.",
      gateRules: mod.piGateRules(["Bash(pkill:*)"]),
      skippedRules: [],
    });
    assert.equal(path.dirname(dir.dir), mod.PI_CYCLES_DIR);
    assert.equal(fs.statSync(dir.dir).mode & 0o7777, 0o1777);
    assert.equal(fs.statSync(mod.PI_CYCLES_DIR).mode & 0o777, 0o711);
    for (const name of ["models.json", "settings.json", "mcp.json", "append-system-prompt.md", "uf-gate.js", "uf-task.js"]) {
      assert.equal(fs.statSync(path.join(dir.dir, name)).mode & 0o777, 0o644, name);
    }
    assert.equal(dir.mcp, true);
    assert.equal(dir.appendFile, path.join(dir.dir, "append-system-prompt.md"));
    assert.equal(dir.sessionDir, mod.piRunSessionsDir("run-prepare"));
    assert.equal(fs.statSync(dir.sessionDir).mode & 0o777, 0o700);
    assert.equal(mod.releasePiCycleDir(dir.dir), null);
    assert.equal(fs.existsSync(dir.dir), false);
    assert.equal(fs.existsSync(dir.sessionDir), true, "the sessions outlive the cycle");
  });

  // Pi names a context file by its path in the system prompt, and this
  // directory's path is new every cycle: an `AGENTS.md` here made every resumed
  // cycle append another copy of the rules to the conversation as a new system
  // message. So the rules ride the appended prompt, in order, and two cycles
  // append the same bytes.
  it("appends the operator's rules in order rather than writing them where Pi would name the path", () => {
    const prepare = (skippedRules: string[] = []) =>
      mod.preparePiCycleDir({
        runId: "run-prepare",
        signIn,
        model: "qwen3",
        placeholderToken: "local-provider",
        mcpToken: "cap-token",
        appendedPrompt: "Notices.",
        gateRules: [],
        skippedRules,
      });
    const first = prepare();
    const second = prepare();
    const without = prepare(["a-coding.md"]);
    try {
      assert.notEqual(first.dir, second.dir);
      assert.equal(fs.existsSync(path.join(first.dir, "AGENTS.md")), false);
      const text = fs.readFileSync(first.appendFile!, "utf8");
      assert.equal(text, fs.readFileSync(second.appendFile!, "utf8"));
      const order = ["Operator memory.", "Rule A.", "Rule B.", "Notices."].map((s) => text.indexOf(s));
      assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), JSON.stringify(order));
      assert.doesNotMatch(text, /ANTHROPIC_BASE_URL/);
      assert.doesNotMatch(text, new RegExp(first.dir));
      const skipped = fs.readFileSync(without.appendFile!, "utf8");
      assert.doesNotMatch(skipped, /Rule A\./);
      assert.match(skipped, /Rule B\./);
      // No rule to refuse, and still a gate: it is what says the board is missing.
      assert.match(fs.readFileSync(first.gateFile!, "utf8"), /const BOARD_TOOL_PREFIX = "mcp__uf__";/);
    } finally {
      for (const made of [first, second, without]) mod.releasePiCycleDir(made.dir);
    }
  });

  it("writes mgvault's server and extension when its plugin is on, the board off or on", () => {
    for (const mcpToken of [null, "cap-token"]) {
      const made = mod.preparePiCycleDir({
        runId: "run-prepare",
        signIn,
        model: "qwen3",
        placeholderToken: "local-provider",
        mcpToken,
        appendedPrompt: "Notices.",
        gateRules: [],
        skippedRules: [],
        mgvault: { baseUrl: "http://h:7745", resumed: false },
      });
      try {
        assert.equal(made.mgvaultFile, path.join(made.dir, "uf-mgvault.js"));
        assert.equal(fs.statSync(made.mgvaultFile!).mode & 0o777, 0o644);
        assert.equal(made.mcp, mcpToken !== null);
        const mcp = JSON.parse(fs.readFileSync(path.join(made.dir, "mcp.json"), "utf8"));
        assert.equal(mcp.mcpServers.mgvault.url, "http://h:7745/mcp");
        // Nothing of the service's reaches the appended prompt, which has to be
        // the same bytes every cycle.
        assert.doesNotMatch(fs.readFileSync(made.appendFile!, "utf8"), /mgvault/);
      } finally {
        mod.releasePiCycleDir(made.dir);
      }
    }
  });

  it("writes no capability and no gate when the cycle has neither", () => {
    const dir = mod.preparePiCycleDir({
      runId: "run-prepare",
      signIn,
      model: "qwen3",
      placeholderToken: "local-provider",
      mcpToken: null,
      appendedPrompt: "",
      gateRules: [],
      skippedRules: [],
    });
    assert.equal(fs.existsSync(path.join(dir.dir, "mcp.json")), false);
    assert.equal(dir.mcp, false);
    assert.equal(dir.gateFile, null);
    assert.equal(dir.taskFile, path.join(dir.dir, "uf-task.js"), "a cycle with no gate and no board still gets its prompts back");
    assert.equal(dir.bashTimeoutFile, path.join(dir.dir, "uf-bash-timeout.js"), "every cycle's Bash calls carry a ceiling");
    // The operator's rules alone, with no notices beside them.
    assert.equal(fs.readFileSync(dir.appendFile!, "utf8").startsWith("Operator memory."), true);
    mod.releasePiCycleDir(dir.dir);
  });
});
