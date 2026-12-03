import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ReviewItemDTO } from "./apiTypes";
import {
  checkSentence,
  emissionSentence,
  reviewBlockHasCounts,
  reviewCheckCounts,
} from "./instanceSentences";

const aside = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    taskId: `t${i}`,
    taskTitle: null,
    decision: "needs-operator" as const,
    reason: "too vague",
  }));

const block = (over: Partial<Parameters<typeof emissionSentence>[0]> = {}) => ({
  status: "emitted" as const,
  emitted: 0,
  started: 0,
  decided: true,
  setAside: [],
  workComplete: null,
  ...over,
});

test("a block that started what it decided reads as before", () => {
  assert.equal(emissionSentence(block({ emitted: 2, started: 2 })), "started 2 run(s)");
  assert.equal(
    emissionSentence(block({ emitted: 3, started: 2 })),
    "decided on 3 run(s), started 2",
  );
  assert.equal(
    emissionSentence(block({ emitted: 3, started: 0 })),
    "decided on 3 run(s), none could be started",
  );
});

test("set-asides with no runs say nothing was to start and not that it failed", () => {
  assert.equal(
    emissionSentence(block({ setAside: aside(2) })),
    "set 2 task(s) aside; nothing to start",
  );
});

test("a completion with no runs carries the planner's sentence", () => {
  assert.equal(
    emissionSentence(block({ workComplete: "every open task has a landed branch" })),
    "reported the work complete: every open task has a landed branch",
  );
});

test("a plain empty emission still says there was nothing to start", () => {
  assert.equal(emissionSentence(block()), "decided there was nothing to start");
});

test("a block that never decided has no sentence of its own", () => {
  assert.equal(emissionSentence(block({ decided: false })), null);
});

test("a block that did not end emitted reads no stored decision", () => {
  // A restart-closed block keeps the `plan_notes` its turn wrote before it died.
  assert.equal(
    emissionSentence(block({ status: "failed", workComplete: "Checked." })),
    null,
  );
  assert.equal(emissionSentence(block({ status: "failed", setAside: aside(2) })), null);
  assert.equal(emissionSentence(block({ status: "failed" })), null);
  assert.equal(
    emissionSentence(block({ status: "failed", emitted: 2, started: 2, setAside: aside(1) })),
    "started 2 run(s)",
  );
});

test("runs and set-asides together name both", () => {
  assert.equal(
    emissionSentence(block({ emitted: 2, started: 2, setAside: aside(1) })),
    "started 2 run(s); set 1 task(s) aside",
  );
  assert.equal(
    emissionSentence(block({ emitted: 3, started: 2, setAside: aside(1) })),
    "decided on 3 run(s), started 2; set 1 task(s) aside",
  );
});

const check = (over: Partial<NonNullable<ReviewItemDTO["check"]>> = {}) => ({
  headSha: "abc",
  command: "npm test",
  ran: true,
  passed: true,
  ending: "exit 0",
  reason: "",
  at: 0,
  ...over,
});

const item = (
  c: ReviewItemDTO["check"] | undefined,
  outsideFiles: number | null = null,
): ReviewItemDTO => ({
  originRunId: "o",
  runId: "r",
  status: "approved",
  round: 0,
  note: null,
  reviewId: "rev",
  check: c,
  outsideFiles,
});

test("a check line says passed, failed or could not run, with the reason", () => {
  assert.equal(checkSentence(check()), "npm test: passed");
  assert.equal(
    checkSentence(check({ passed: false, reason: "exit 1" })),
    "npm test: failed — exit 1",
  );
  assert.equal(
    checkSentence(check({ ran: false, passed: false, reason: "no checkout" })),
    "npm test: could not run — no checkout",
  );
});

test("the counts treat a check that did not run and a missing one alike, and count outside files", () => {
  assert.deepEqual(
    reviewCheckCounts([
      item(check()),
      item(check({ ran: false, passed: false })),
      item(null),
      item(undefined),
      item(check(), 3),
      item(check(), 0),
      item(null, 2),
    ]),
    { total: 7, withoutResult: 4, outsideSlice: 2 },
  );
});

test("the counts leave out an item no model has reviewed, as the block's summary does", () => {
  const unreviewed = (c: ReviewItemDTO["check"]): ReviewItemDTO => ({ ...item(c), reviewId: null });
  assert.deepEqual(
    reviewCheckCounts([
      item(check()),
      item(null),
      unreviewed(null),
      unreviewed(check({ ran: false, passed: false })),
      { ...unreviewed(check()), outsideFiles: 2 },
    ]),
    { total: 2, withoutResult: 1, outsideSlice: 0 },
  );
});

test("a block draws the counts only when some item stored a check or a slice comparison", () => {
  assert.equal(reviewBlockHasCounts([item(null), item(undefined)]), false);
  assert.equal(reviewBlockHasCounts([item(null), item(check({ ran: false, passed: false }))]), true);
  assert.equal(reviewBlockHasCounts([item(null), item(null, 0)]), true);
});
