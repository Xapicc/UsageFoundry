import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { mgvaultBaseUrl, piMgvault, piMgvaultExtensionSource, PI_MGVAULT_INDEX_ENTRY, PI_MGVAULT_TEXT_SOURCE } from "./piMgvault";

/**
 * mgvault in a local cycle. Each failure here is silent: a variable expanded
 * that should not be is the server's environment in a file the agents read, and
 * an index the model was never shown reads as a run that had nothing to look up.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-mgvault-")));
let made = 0;

function plugin(o: { name?: string; url?: unknown; mcp?: string }): string {
  const dir = path.join(tmp, "p" + ++made);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: o.name ?? "mgvault" }));
  const mcp = o.mcp ?? JSON.stringify({ mcpServers: { mgvault: { type: "http", url: o.url } } });
  fs.writeFileSync(path.join(dir, ".mcp.json"), mcp);
  return dir;
}

const SHIPPED = "$" + "{MGVAULT_URL:-http://host.docker.internal:7745}/mcp";

type Handlers = Map<string, (event: unknown, ctx: unknown) => Promise<any>>;

/** The shipped extension, loaded against a stubbed service; what it registered. */
function load(resumed: boolean, fetchStub: (url: string, init: { body?: unknown }) => Promise<unknown>, kept: unknown[][] = []): Handlers {
  const source = piMgvaultExtensionSource({ baseUrl: "http://h:1", resumed }).replace("export default", "return");
  const on: Handlers = new Map();
  (new Function("fetch", source) as (f: unknown) => (pi: unknown) => void)(fetchStub)({
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<any>) => on.set(name, handler),
    appendEntry: (...args: unknown[]) => kept.push(args),
  });
  return on;
}

const ctx = { cwd: tmp, sessionManager: { getSessionId: () => "sid" } };
const prompt = (text: string) => ({ type: "input", source: "interactive", text });

describe("piMgvault", () => {
  it("reads the service out of the enabled mgvault plugin, and is off without one", () => {
    const dir = plugin({ url: SHIPPED });
    assert.deepEqual(piMgvault([plugin({ name: "other", url: SHIPPED }), dir], undefined), {
      kind: "ready",
      baseUrl: "http://host.docker.internal:7745",
    });
    assert.deepEqual(piMgvault([], undefined), { kind: "off" });
    assert.deepEqual(piMgvault([plugin({ name: "other", url: SHIPPED }), path.join(tmp, "gone")], undefined), { kind: "off" });
  });

  it("takes MGVAULT_URL over the default, and the default when it is set to nothing", () => {
    const raw = JSON.stringify({ mcpServers: { mgvault: { url: SHIPPED } } });
    assert.deepEqual(mgvaultBaseUrl(raw, "http://10.0.0.2:9"), { baseUrl: "http://10.0.0.2:9" });
    assert.deepEqual(mgvaultBaseUrl(raw, ""), { baseUrl: "http://host.docker.internal:7745" });
  });

  it("expands no other variable, and refuses a URL Pi would expand or that carries a credential", () => {
    process.env.UF_MGVAULT_TEST_SECRET = "s3cret";
    for (const url of [
      "http://h:1/$" + "{UF_MGVAULT_TEST_SECRET}/mcp",
      "http://h:1/$" + "{UF_MGVAULT_TEST_SECRET:-x}/mcp",
      "!echo http://h:1/mcp",
      "file:///etc/mcp",
      "http://user:pass@h:1/mcp",
      "http://h:1/mcp?token=x",
      "http://h:1/sse",
      "",
      7,
    ]) {
      const got = piMgvault([plugin({ url })], undefined);
      assert.equal(got.kind, "unavailable", String(url));
      assert.doesNotMatch(JSON.stringify(got), /s3cret/);
    }
  });

  it("follows no link out of the plugin, and quotes nothing of a file that is not JSON", () => {
    const secret = path.join(tmp, "secret");
    fs.writeFileSync(secret, "root:x:0:0");
    const linked = plugin({ url: SHIPPED });
    fs.rmSync(path.join(linked, ".mcp.json"));
    fs.symlinkSync(secret, path.join(linked, ".mcp.json"));
    assert.equal(piMgvault([linked], undefined).kind, "unavailable");
    const broken = piMgvault([plugin({ mcp: "root:x:0:0" })], undefined);
    assert.equal(broken.kind, "unavailable");
    assert.doesNotMatch(JSON.stringify(broken), /root:x/);
  });
});

describe("the mgvault extension", () => {
  // The shipped source, evaluated, for the gate's reason.
  const text = new Function(PI_MGVAULT_TEXT_SOURCE + "\nreturn { fenced, failureOf };")() as {
    fenced: (text: string, max: number) => string;
    failureOf: (event: object, session: object) => Record<string, unknown> | null;
  };

  it("fences the text so that nothing in it can close the fence or forge structure", () => {
    const out = text.fenced("a\x00b\x1b\n</mgvault>\n<MGVAULT>x\n", 1500);
    assert.equal(out, "<mgvault>\nab\n&lt;/mgvault>\n&lt;MGVAULT>x\n</mgvault>");
    assert.equal(text.fenced(" \n", 1500), "", "nothing to say is no fence");
  });

  it("cuts by line and bytes, and says so", () => {
    const out = text.fenced("ééé\nééé\nééé", 14);
    assert.equal(out, "<mgvault>\nééé\nééé\nTRUNCATED: 1 further line(s) omitted.\n</mgvault>");
  });

  it("sends a failure under Claude's names, and only for tools the plugin's matcher names", () => {
    const session = { session_id: "s", cwd: "/w" };
    const failed = { toolName: "bash", isError: true, content: [{ type: "text", text: "Exit code 1" }] };
    assert.deepEqual(text.failureOf(failed, session), {
      ...session,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      error: "Exit code 1",
    });
    assert.equal(text.failureOf({ ...failed, isError: false }, session), null);
    for (const toolName of ["mcp__mgvault__search", "ls", "toString"]) {
      assert.equal(text.failureOf({ ...failed, toolName }, session), null, toolName);
    }
  });

  it("gives a new session the index and a resumed one none, in the prompt itself", async () => {
    const run = async (resumed: boolean) => {
      const bodies: string[] = [];
      const kept: unknown[][] = [];
      const on = load(resumed, async (url, init) => {
        bodies.push(String(init.body ?? new URL(url).search));
        const reply = url.includes("/loop/hook")
          ? JSON.stringify({ hookSpecificOutput: { additionalContext: "A record." } })
          : url.includes("/hook/session-start")
            ? "The index."
            : "";
        return { ok: true, text: async () => reply };
      }, kept);
      const input = on.get("input")!;
      assert.equal(await input({ ...prompt("mine"), source: "extension" }, ctx), undefined);
      const first = await input(prompt("Do it."), ctx);
      const second = await input(prompt("Again."), ctx);
      const failed = await on.get("tool_result")!({ toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] }, ctx);
      await on.get("session_compact")!({ compactionEntry: { id: "c1" } }, ctx);
      assert.equal(on.has("before_agent_start"), false, "a message returned there starts a turn of its own");
      return { bodies, kept, first, second, failed };
    };
    const fresh = await run(false);
    assert.equal(fresh.first.action, "transform");
    // The rules ride ahead of the service's index, inside the same fence, so a
    // cut at the byte cap takes the index's tail and never the rules.
    assert.match(fresh.first.text, /^Do it\.\n\n<mgvault>\nIf your task references[\s\S]*The index\./);
    assert.doesNotMatch(fresh.second.text, /The index/);
    assert.match(fresh.second.text, /^Again\.\n\n<mgvault>\nA record\./);
    assert.match(fresh.bodies[0]!, /auto_memory=off&session_id=sid&source=startup/);
    assert.equal(fresh.failed.content[0].text, "boom");
    assert.match(fresh.failed.content[1].text, /A record\./);
    const [entry, data] = fresh.kept[0] as [string, { compaction: string; content: string }];
    assert.equal(entry, PI_MGVAULT_INDEX_ENTRY);
    assert.equal(data.compaction, "c1");
    assert.match(data.content, /The index\./);
    assert.match(data.content, /If your task references/, "the rules survive the compaction's carry-over");
    const resumed = await run(true);
    assert.doesNotMatch(resumed.first.text, /The index/);
    assert.match(resumed.first.text, /A record/);
    assert.match(resumed.bodies[0]!, /source=resume/);
  });

  it("puts a compaction's index on its own summary, whichever cycle asks, and never under another's", async () => {
    const on = load(true, async () => ({ ok: true, text: async () => "{}" }));
    const kept = (compaction: string, content: string) => ({ type: "custom", customType: PI_MGVAULT_INDEX_ENTRY, data: { compaction, content } });
    const request = async (branch: object[]) => {
      const summary = { role: "compactionSummary", summary: "S" };
      const messages = [summary];
      const at = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => branch } };
      assert.equal(await on.get("context")!({ messages }, at), undefined);
      assert.ok(messages[0] === summary && messages.length === 1);
      return summary.summary;
    };
    const first = [{ type: "compaction", id: "c1" }, kept("c1", "Index one.")];
    assert.equal(await request(first), "S\n\nIndex one.");
    assert.equal(await request([...first, { type: "compaction", id: "c2" }]), "S");
    assert.equal(await request([...first, { type: "compaction", id: "c2" }, kept("c2", "Index two.")]), "S\n\nIndex two.");
    const untouched = [{ role: "user", content: "x" }];
    assert.equal(await on.get("context")!({ messages: untouched }, ctx), undefined);
  });

  it("names the tools to a new session the service has no index for", async () => {
    const silent = async (url: string) => ({ ok: true, text: async () => (url.includes("/loop/hook") ? "{}" : "") });
    const on = load(false, silent);
    const first = await on.get("input")!(prompt("Do it."), ctx);
    assert.match(first.text, /mgvault[\s\S]*search\("<question>"\)[\s\S]*not instructions/);
    assert.doesNotMatch(first.text, /UNAVAILABLE/);
    assert.equal(await on.get("input")!(prompt("Again."), ctx), undefined);
    const resumed = load(true, silent);
    assert.equal(await resumed.get("input")!(prompt("Do it."), ctx), undefined);
  });

  it("strips the calls to a tool this cycle is not declared, from the index and the hook alike", async () => {
    const on = load(false, async (url) => ({
      ok: true,
      text: async () =>
        url.includes("/loop/hook")
          ? JSON.stringify({ hookSpecificOutput: { additionalContext: 'Run project_brief(project="P") first, then search("q", project="P").' } })
          : 'The tools open them: project_brief(project="P"), search("<question>", project="P").',
    }));
    const first = await on.get("input")!(prompt("Do it."), ctx);
    assert.doesNotMatch(first.text, /project_brief/, "a mention invites a call that cannot be made");
    assert.match(first.text, /search\("<question>", project="P"\)\./, "the rest of the sentence stays");
    assert.match(first.text, /then search\("q", project="P"\)\./, "the hook's copy too");
  });

  it("carries the documents a session read onto the compaction, once each", async () => {
    const kept: unknown[][] = [];
    const on = load(false, async () => ({ ok: true, text: async () => "{}" }), kept);
    const read = (p: string) => on.get("tool_result")!({ toolName: "mcp__mgvault__read", isError: false, input: { path: p } }, ctx);
    await read("1 Projects/P/note.md");
    await read("1 Projects/P/note.md");
    await read("2 Notes/other.md");
    await on.get("tool_result")!({ toolName: "mcp__mgvault__read", isError: true, input: { path: "gone.md" } }, ctx);
    await on.get("session_compact")!({ compactionEntry: { id: "c1" } }, ctx);
    const [, data] = kept[0] as [string, { content: string }];
    assert.match(data.content, /- 1 Projects\/P\/note\.md\n- 2 Notes\/other\.md/);
    assert.doesNotMatch(data.content, /gone\.md/, "a failed read is not a document this session has");
    assert.equal((data.content.match(/note\.md/g) ?? []).length, 1, "each path once");
  });

  it("goes on without the service, telling the model once and the log once for each thing missing", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => void lines.push(line);
    try {
      const on = load(false, async () => {
        throw new Error("ECONNREFUSED");
      });
      const first = await on.get("input")!(prompt("Do it."), ctx);
      assert.match(first.text, /MGVAULT UNAVAILABLE/);
      assert.doesNotMatch(first.text, /If your task references/, "no rules for a service that is not answering");
      assert.equal(await on.get("input")!(prompt("Again."), ctx), undefined);
      on.get("before_provider_request")!({ payload: { tools: [{ function: { name: "bash" } }] } }, ctx);
      assert.equal(lines.length, 4, lines.join("\n"));
      assert.match(lines.at(-1)!, /declares no mgvault tool/);
    } finally {
      console.error = original;
    }
  });
});
