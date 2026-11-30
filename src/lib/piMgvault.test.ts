import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { mgvaultBaseUrl, piMgvault, piMgvaultExtensionSource, PI_MGVAULT_TEXT_SOURCE } from "./piMgvault";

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
function load(resumed: boolean, fetchStub: (url: string, init: { body?: unknown }) => Promise<unknown>, sent: unknown[][] = []): Handlers {
  const source = piMgvaultExtensionSource({ baseUrl: "http://h:1", resumed }).replace("export default", "return");
  const on: Handlers = new Map();
  (new Function("fetch", source) as (f: unknown) => (pi: unknown) => void)(fetchStub)({
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<any>) => on.set(name, handler),
    sendMessage: (...args: unknown[]) => sent.push(args),
  });
  return on;
}

const ctx = { cwd: tmp, sessionManager: { getSessionId: () => "sid" } };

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

  it("gives a new session the index and a resumed one none, and starts no turn after a compaction", async () => {
    const run = async (resumed: boolean) => {
      const bodies: string[] = [];
      const sent: unknown[][] = [];
      const on = load(resumed, async (url, init) => {
        bodies.push(String(init.body ?? new URL(url).search));
        const reply = url.includes("/loop/hook")
          ? JSON.stringify({ hookSpecificOutput: { additionalContext: "A record." } })
          : url.includes("/hook/session-start")
            ? "The index."
            : "";
        return { ok: true, text: async () => reply };
      }, sent);
      const first = await on.get("before_agent_start")!({ messageType: "user", prompt: "Do it." }, ctx);
      const second = await on.get("before_agent_start")!({ messageType: "user", prompt: "Again." }, ctx);
      const failed = await on.get("tool_result")!({ toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] }, ctx);
      await on.get("agent_start")!({}, ctx);
      await on.get("session_compact")!({}, ctx);
      await on.get("agent_end")!({}, ctx);
      await on.get("session_compact")!({}, ctx);
      return { bodies, sent, first, second, failed };
    };
    const fresh = await run(false);
    assert.match(fresh.first.message.content, /The index\.[\s\S]*A record\./);
    assert.doesNotMatch(fresh.second.message.content, /The index/);
    assert.match(fresh.bodies[0]!, /auto_memory=off&session_id=sid&source=startup/);
    assert.equal(fresh.failed.content[0].text, "boom");
    assert.match(fresh.failed.content[1].text, /A record\./);
    const [message, options] = fresh.sent[0] as [{ content: string }, object];
    assert.match(message.content, /The index\./);
    assert.deepEqual(options, { deliverAs: "steer" }, "between two turns it has to reach the next request");
    assert.deepEqual((fresh.sent[1] as unknown[])[1], { triggerTurn: false }, "a finished cycle must not be given a turn");
    const resumed = await run(true);
    assert.doesNotMatch(resumed.first.message.content, /The index/);
    assert.match(resumed.first.message.content, /A record/);
    assert.match(resumed.bodies[0]!, /source=resume/);
  });

  it("names the tools to a new session the service has no index for", async () => {
    const sent: unknown[][] = [];
    const silent = async (url: string) => ({ ok: true, text: async () => (url.includes("/loop/hook") ? "{}" : "") });
    const on = load(false, silent, sent);
    const first = await on.get("before_agent_start")!({ messageType: "user", prompt: "Do it." }, ctx);
    assert.match(first.message.content, /mgvault[\s\S]*search\("<question>"\)[\s\S]*not instructions/);
    assert.doesNotMatch(first.message.content, /UNAVAILABLE/);
    assert.equal(await on.get("before_agent_start")!({ messageType: "user", prompt: "Again." }, ctx), undefined);
    const resumed = load(true, silent, sent);
    assert.equal(await resumed.get("before_agent_start")!({ messageType: "user", prompt: "Do it." }, ctx), undefined);
  });

  it("goes on without the service, telling the model once and the log once for each thing missing", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => void lines.push(line);
    try {
      const on = load(false, async () => {
        throw new Error("ECONNREFUSED");
      });
      const first = await on.get("before_agent_start")!({ messageType: "user", prompt: "Do it." }, ctx);
      assert.match(first.message.content, /MGVAULT UNAVAILABLE/);
      assert.equal(await on.get("before_agent_start")!({ messageType: "user", prompt: "Again." }, ctx), undefined);
      on.get("before_provider_request")!({ payload: { tools: [{ function: { name: "bash" } }] } }, ctx);
      assert.equal(lines.length, 4, lines.join("\n"));
      assert.match(lines.at(-1)!, /declares no mgvault tool/);
    } finally {
      console.error = original;
    }
  });
});
