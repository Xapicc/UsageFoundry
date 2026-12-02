import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PI_PROMPT_ENTRY, PI_TASK_MAX_CHARS, PI_TASK_TEXT_SOURCE, piTaskExtensionSource } from "./piTask";

/**
 * The run's prompts after a compaction. Each failure here is silent: a run
 * that lost its rules goes on working, and only its diff says which.
 */

// The shipped source, evaluated, for the gate's reason.
const text = new Function("PROMPT_ENTRY", PI_TASK_TEXT_SOURCE + "\nreturn { promptsOf, taskText };")(PI_PROMPT_ENTRY) as {
  promptsOf: (branch: object[]) => string[];
  taskText: (prompts: string[], max: number) => string;
};

const recorded = (prompt: string) => ({ type: "custom", customType: PI_PROMPT_ENTRY, data: { text: prompt } });
const user = (prompt: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } });
const compaction = { type: "compaction", id: "c1", summary: "S" };

describe("the prompts a session was given", () => {
  it("are the recorded ones, once each and in order, whatever else the branch holds", () => {
    const branch = [
      recorded("Task."),
      user("Task.\n\n<mgvault>\nindex\n</mgvault>"),
      { type: "message", message: { role: "assistant", content: [] } },
      recorded("Continue."),
      user("Continue."),
      compaction,
      recorded("Fix the review."),
      recorded("Continue."),
      { type: "custom", customType: "other", data: { text: "no" } },
      recorded("   "),
    ];
    assert.deepEqual(text.promptsOf(branch), ["Task.", "Continue.", "Fix the review."]);
  });

  it("are the user messages of a session begun before any was recorded", () => {
    const plain = { type: "message", message: { role: "user", content: "Old task." } };
    assert.deepEqual(text.promptsOf([plain, user("Old follow-up."), recorded("New."), user("New.")]), [
      "Old task.",
      "Old follow-up.",
      "New.",
    ]);
    assert.deepEqual(text.promptsOf([]), []);
  });
});

describe("what is given back", () => {
  it("is every prompt word for word, and nothing when there is none", () => {
    assert.equal(text.taskText([], 100), "");
    const out = text.taskText(["Never `git stash`.", "Fix the review."], 100);
    assert.match(out, /<run-prompt>\nNever `git stash`\.\n<\/run-prompt>\n\n<run-prompt>\nFix the review\.\n<\/run-prompt>$/);
    assert.doesNotMatch(out, /TRUNCATED/);
  });

  it("keeps the first prompt and the newest, and says how many it left out between", () => {
    const out = text.taskText(["first", "m".repeat(50), "n".repeat(20), "newest"], 35);
    assert.match(out, /<run-prompt>\nfirst\n/);
    assert.match(out, /TRUNCATED: 1 prompt\(s\)/);
    assert.doesNotMatch(out, /mmm/);
    assert.match(out, /nnnn[\s\S]*newest/);
  });

  it("cuts a task that is too long for the budget alone, and says by how much", () => {
    assert.match(text.taskText(["x".repeat(12)], 10), /x{10}\nTRUNCATED: 2 further character\(s\) omitted\./);
  });
});

describe("the task extension", () => {
  type Handler = (event: any, ctx?: any) => unknown;
  const load = () => {
    const on = new Map<string, Handler>();
    const entries: unknown[][] = [];
    (new Function(piTaskExtensionSource().replace("export default", "return"))() as (pi: unknown) => void)({
      on: (name: string, handler: Handler) => on.set(name, handler),
      appendEntry: (...args: unknown[]) => entries.push(args),
    });
    return { on, entries };
  };
  const ctx = (branch: object[]) => ({ sessionManager: { getBranch: () => branch } });

  it("records the prompt a person or the server sent, and not one an extension put in", () => {
    const { on, entries } = load();
    const input = on.get("input")!;
    assert.equal(input({ source: "interactive", text: "Task." }), undefined);
    input({ source: "extension", text: "mine" });
    input({ source: "interactive", text: "queued", streamingBehavior: "steer" });
    assert.deepEqual(entries, [[PI_PROMPT_ENTRY, { text: "Task." }]]);
  });

  // In place and the same message: a changed list makes Pi fold its
  // mid-conversation system messages into the head, and a message of its own
  // starts a turn the next compaction splits at.
  it("adds the prompts to the compaction's summary, in place, and to nothing before one", () => {
    const { on } = load();
    const branch = [recorded("Task."), user("Task."), compaction];
    const before = [{ role: "user", content: "Task." }];
    assert.equal(on.get("context")!({ messages: before }, ctx(branch)), undefined);
    assert.deepEqual(before, [{ role: "user", content: "Task." }]);
    const summary = { role: "compactionSummary", summary: "S" };
    const messages = [summary, { role: "assistant", content: [] }];
    const snapshot = [...messages];
    assert.equal(on.get("context")!({ messages }, ctx(branch)), undefined);
    assert.deepEqual(messages, snapshot);
    assert.ok(messages[0] === summary && summary.summary.startsWith("S\n\nThe prompts this run was given"));
    assert.match(summary.summary, /<run-prompt>\nTask\.\n<\/run-prompt>$/);
    // A later cycle's prompt is in the conversation, and on the summary it would
    // move the prefix the server has cached.
    const next = { role: "compactionSummary", summary: "S" };
    on.get("context")!({ messages: [next] }, ctx([...branch, recorded("Continue."), user("Continue.")]));
    assert.equal(next.summary, summary.summary);
  });

  it("bounds what it gives back", () => {
    const { on } = load();
    const summary = { role: "compactionSummary", summary: "S" };
    on.get("context")!({ messages: [summary] }, ctx([recorded("x".repeat(PI_TASK_MAX_CHARS * 2)), compaction]));
    assert.ok(summary.summary.length < PI_TASK_MAX_CHARS + 1_000);
  });
});
