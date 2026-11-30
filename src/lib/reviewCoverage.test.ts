import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseUnreadPaths, readSpan, unreadClause, unreadPaths, type ReadSpan } from "./reviewCoverage";

/**
 * Which lines a reviewer read, out of its own stream.
 *
 * Wrong in the lax direction, this certifies a file nobody opened, and Land
 * merges it with nothing thrown. Every case here is a way of counting a read
 * that did not happen.
 */

const ROOT = "/repo";

const readEvent = (over: { file?: object; event?: object; result?: object } = {}) =>
  JSON.stringify({
    type: "user",
    parent_tool_use_id: null,
    tool_use_result: {
      type: "text",
      file: { filePath: "/repo/src/a.ts", startLine: 10, numLines: 5, totalLines: 90, ...over.file },
      ...over.result,
    },
    ...over.event,
  });

describe("readSpan", () => {
  it("takes the lines the result says were returned", () => {
    assert.deepEqual(readSpan(readEvent(), ROOT), { path: "src/a.ts", start: 10, end: 14 });
  });

  it("counts nothing for a read that failed, whose result is a sentence", () => {
    // 2.1.319's own shape for a missing file and for one over its size limit.
    const failed = readEvent({ event: { tool_use_result: "Error: File does not exist." } });
    assert.equal(readSpan(failed, ROOT), null);
  });

  it("counts nothing for the call, a sub-agent's read, or a result that returned no text", () => {
    assert.equal(readSpan(readEvent({ event: { type: "assistant" } }), ROOT), null);
    assert.equal(readSpan(readEvent({ event: { parent_tool_use_id: "toolu_1" } }), ROOT), null);
    assert.equal(readSpan(readEvent({ result: { type: "file_unchanged" } }), ROOT), null);
    assert.equal(readSpan(readEvent({ file: { numLines: 0 } }), ROOT), null);
    assert.equal(readSpan("not json", ROOT), null);
  });

  it("counts nothing outside the checkout, however it is spelled", () => {
    for (const filePath of ["/repo-2/src/a.ts", "/other/src/a.ts", "/repo/../other/a.ts", "/repo/x/../src/a.ts", "src/a.ts"]) {
      assert.equal(readSpan(readEvent({ file: { filePath } }), ROOT), null, filePath);
    }
  });
});

describe("unreadPaths", () => {
  const span = (start: number, end: number, path = "a.ts"): ReadSpan => ({ path, start, end });
  const needs = new Map([["a.ts", [{ start: 1, end: 100 }]]]);

  it("leaves a file unread on the head of it", () => {
    assert.deepEqual(unreadPaths(["a.ts"], needs, [span(1, 45)]), ["a.ts"]);
  });

  it("joins reads that meet or overlap, in any order, and not ones that leave a gap", () => {
    assert.deepEqual(unreadPaths(["a.ts"], needs, [span(51, 100), span(1, 50)]), []);
    assert.deepEqual(unreadPaths(["a.ts"], needs, [span(1, 60), span(40, 120)]), []);
    assert.deepEqual(unreadPaths(["a.ts"], needs, [span(1, 49), span(51, 100)]), ["a.ts"]);
  });

  it("asks for the changed lines alone, and for every hunk of them", () => {
    const hunks = new Map([["a.ts", [{ start: 10, end: 12 }, { start: 500, end: 501 }]]]);
    assert.deepEqual(unreadPaths(["a.ts"], hunks, [span(5, 20), span(490, 510)]), []);
    assert.deepEqual(unreadPaths(["a.ts"], hunks, [span(5, 20)]), ["a.ts"]);
  });

  it("does not count another file's lines", () => {
    assert.deepEqual(unreadPaths(["a.ts"], needs, [span(1, 100, "b.ts")]), ["a.ts"]);
  });

  it("asks nothing of a deletion, and takes an unknown for everything unread", () => {
    assert.deepEqual(unreadPaths(["gone.ts"], new Map([["gone.ts", []]]), []), []);
    assert.deepEqual(unreadPaths(["a.ts"], null, [span(1, 100)]), ["a.ts"]);
  });
});

describe("parseUnreadPaths", () => {
  it("tells not measured from none, and an unreadable value from either", () => {
    assert.equal(parseUnreadPaths(null), null);
    assert.deepEqual(parseUnreadPaths("[]"), []);
    assert.equal(parseUnreadPaths("{}"), null);
    assert.equal(parseUnreadPaths("[1]"), null);
    assert.equal(unreadClause({ truncated: true, unread: parseUnreadPaths("nonsense") }) === null, false);
  });
});
