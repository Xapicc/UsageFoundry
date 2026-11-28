import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * The local provider's sign-in form, its probe, and the effort a local cycle
 * gets. What a cycle is spawned with — its environment, config directory and
 * sandbox — is `piCycle.ts`'s and tested there.
 *
 * The probe is pinned on what it must refuse: a server that answers a model list
 * and not `/v1/chat/completions` would fail every cycle of every run started on
 * it, and a 200 that is not a chat completion is not something Pi can read.
 *
 * Its own `DATA_DIR` before the first import, `runOrigin.test.ts`'s reason:
 * `localProvider.ts` imports `db.ts`, and `config.ts` is read at load.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-local-provider-")));
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");

let mod: typeof import("./localProvider");

before(async () => {
  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  mod = await import("./localProvider");
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("parseLocalSignIn", () => {
  it("keeps a LAN address and drops a trailing slash", () => {
    const res = mod.parseLocalSignIn({
      baseUrl: " http://192.168.0.190:1234/ ",
      model: "qwen3-coder-30b",
      token: "",
    });
    assert.deepEqual(res, {
      ok: true,
      value: {
        baseUrl: "http://192.168.0.190:1234",
        token: null,
        model: "qwen3-coder-30b",
        contextTokens: null,
      },
    });
  });

  it("refuses a base URL Claude Code would append a second /v1 to", () => {
    const res = mod.parseLocalSignIn({ baseUrl: "http://host:1234/v1/", model: "m" });
    assert.equal(res.ok, false);
    assert.match(res.ok ? "" : res.error, /Leave \/v1 off/);
  });

  it("refuses a credential in the URL, another scheme, and a query string", () => {
    for (const baseUrl of [
      "http://user:secret@host:1234",
      "ftp://host",
      "http://host:1234?key=x",
      "not a url",
      "",
    ]) {
      assert.equal(mod.parseLocalSignIn({ baseUrl, model: "m" }).ok, false, baseUrl);
    }
  });

  it("refuses a model id that would not survive argv", () => {
    for (const model of ["", "--dangerously-skip-permissions", "two words", "a\nb"]) {
      assert.equal(mod.parseLocalSignIn({ baseUrl: "http://h", model }).ok, false, model);
    }
  });

  it("reads the context window as a whole number, and blank as none", () => {
    const at = (contextTokens: unknown) => {
      const res = mod.parseLocalSignIn({ baseUrl: "http://h", model: "m", contextTokens });
      return res.ok ? res.value.contextTokens : res.error;
    };
    assert.equal(at(" 131072 "), 131072);
    assert.equal(at(131072), 131072);
    assert.equal(at(""), null);
    assert.equal(at(undefined), null);
  });

  it("refuses a window the CLI would compact inside every turn, or could not use", () => {
    // 65,535 is one under the floor: 33,000 short of it is below a local
    // cycle's first request.
    for (const contextTokens of ["65535", "1000001", "128k", "131072.5", "-1", "abc"]) {
      const res = mod.parseLocalSignIn({ baseUrl: "http://h", model: "m", contextTokens });
      assert.equal(res.ok, false, contextTokens);
    }
  });
});

describe("probeLocalEndpoint", () => {
  const signIn = { baseUrl: "http://h:1234", token: "tok", model: "m", contextTokens: null };
  const answering =
    (status: number, body: string, seen?: { url?: string; auth?: string | null }) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      if (seen) {
        seen.url = String(url);
        seen.auth = new Headers(init?.headers).get("authorization");
      }
      return new Response(body, { status });
    }) as typeof fetch;

  it("accepts a chat completion from /v1/chat/completions, asked the way a cycle asks", async () => {
    const seen: { url?: string; auth?: string | null } = {};
    const res = await mod.probeLocalEndpoint(
      signIn,
      answering(200, JSON.stringify({ object: "chat.completion", choices: [] }), seen),
    );
    assert.equal(res, null);
    assert.equal(seen.url, "http://h:1234/v1/chat/completions");
    assert.equal(seen.auth, "Bearer tok");
  });

  it("refuses a 200 that is not a chat completion", async () => {
    const anthropicShaped = JSON.stringify({ type: "message", content: [] });
    assert.match((await mod.probeLocalEndpoint(signIn, answering(200, anthropicShaped))) ?? "", /not with a chat completion/);
    assert.match((await mod.probeLocalEndpoint(signIn, answering(200, "<html>"))) ?? "", /not JSON/);
  });

  it("names the status and the server's own words on a refusal", async () => {
    const res = await mod.probeLocalEndpoint(signIn, answering(404, "Unexpected endpoint"));
    assert.match(res ?? "", /answered 404: Unexpected endpoint/);
  });

  it("names the network error when nothing answers", async () => {
    const unreachable = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "EHOSTUNREACH" } });
    }) as typeof fetch;
    assert.match((await mod.probeLocalEndpoint(signIn, unreachable)) ?? "", /EHOSTUNREACH/);
  });
});

describe("cycleEffort", () => {
  const settings = { runEffort: "xhigh", localRunEffort: "medium" } as const;

  it("gives a local cycle the local level, never the one set for Claude", () => {
    assert.equal(mod.cycleEffort("local", settings), "medium");
    assert.equal(mod.cycleEffort("local", { ...settings, localRunEffort: null }), null);
  });

  it("gives every other cycle the install's level", () => {
    assert.equal(mod.cycleEffort(null, settings), "xhigh");
    assert.equal(mod.cycleEffort("claude", settings), "xhigh");
  });
});
