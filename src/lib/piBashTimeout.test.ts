import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PI_BASH_DEFAULT_TIMEOUT_SECONDS, piBashDefaultTimeoutSeconds, piBashTimeoutExtensionSource } from "./piBashTimeout";

/**
 * The ceiling under an agent's Bash calls. Each failure here is silent in a
 * run — the cycle simply never returns — which is the whole reason the module
 * exists, so the shipped source is evaluated here rather than described.
 */

// The shipped source, evaluated, for piTask.test.ts's reason.
const loadToolCall = (seconds: number) => {
  const handlers: Record<string, (event: { toolName: string; input?: unknown }) => unknown> = {};
  const source = piBashTimeoutExtensionSource(seconds).replace("export default", "return");
  (new Function(source)() as (pi: unknown) => void)({
    on: (name: string, handler: (event: { toolName: string; input?: unknown }) => unknown) => {
      handlers[name] = handler;
    },
  });
  const toolCall = handlers.tool_call;
  assert.equal(typeof toolCall, "function", "the extension registers a tool_call handler");
  return toolCall!;
};

describe("the Bash ceiling a cycle's calls get", () => {
  it("puts the default under a call that names no timeout, in place", () => {
    const toolCall = loadToolCall(PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    const input = { command: "./t" };
    assert.equal(toolCall({ toolName: "bash", input }), undefined);
    assert.deepEqual(input, { command: "./t", timeout: PI_BASH_DEFAULT_TIMEOUT_SECONDS });
  });

  it("keeps a timeout the agent set, whatever its length", () => {
    const toolCall = loadToolCall(PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    for (const set of [0.5, 3600, 60_000]) {
      const input = { command: "cargo test --release", timeout: set };
      toolCall({ toolName: "bash", input });
      assert.equal(input.timeout, set, `a timeout of ${set} was overwritten`);
    }
  });

  it("leaves every other tool alone", () => {
    const toolCall = loadToolCall(PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    const input = { path: "src/lib/orchestrator.ts" };
    toolCall({ toolName: "read", input });
    assert.deepEqual(input, { path: "src/lib/orchestrator.ts" });
  });

  it("survives an input that is not an object", () => {
    const toolCall = loadToolCall(PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    for (const input of [null, undefined, "bash", 7]) {
      assert.equal(toolCall({ toolName: "bash", input }), undefined);
    }
  });

  it("fills a call with no input object without throwing", () => {
    const toolCall = loadToolCall(PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    assert.equal(toolCall({ toolName: "bash" }), undefined);
  });
});

describe("the seconds the ceiling reads", () => {
  it("is the default with no environment", () => {
    assert.equal(piBashDefaultTimeoutSeconds(undefined), PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    assert.equal(piBashDefaultTimeoutSeconds(""), PI_BASH_DEFAULT_TIMEOUT_SECONDS);
  });

  it("takes a positive whole number of seconds", () => {
    assert.equal(piBashDefaultTimeoutSeconds("1800"), 1800);
    assert.equal(piBashDefaultTimeoutSeconds(" 90 "), 90);
  });

  it("falls back rather than refusing a cycle on a typo", () => {
    for (const raw of ["0", "-5", "600.5", "ten minutes", "NaN", "Infinity"]) {
      assert.equal(
        piBashDefaultTimeoutSeconds(raw),
        PI_BASH_DEFAULT_TIMEOUT_SECONDS,
        `${raw} should fall back`,
      );
    }
  });

  it("writes the seconds it was given into the source", () => {
    assert.match(piBashTimeoutExtensionSource(90), /const DEFAULT_TIMEOUT_SECONDS = 90;/);
    assert.match(piBashTimeoutExtensionSource(), new RegExp(`const DEFAULT_TIMEOUT_SECONDS = ${PI_BASH_DEFAULT_TIMEOUT_SECONDS};`));
  });
});