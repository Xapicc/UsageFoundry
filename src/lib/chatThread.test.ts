import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  draftAfterSend,
  failedTurnEnding,
  hasLeftThread,
  mergeMessages,
  nextPendingSend,
  retirePendingSend,
  TASK_PREVIEW_CHARS,
  taskPreview,
  threadItems,
  turnStartInstant,
  type PendingSend,
} from "./chatThread";
import type { ChatMessageDTO, ChatQuestionDTO } from "./apiTypes";

/**
 * Where a question is drawn in the transcript.
 *
 * It earns a test on the grounds the other three question functions do — every
 * way of getting it wrong produces a *page* rather than an error — and the
 * worst of them is silent in the direction no other surface here can be: a
 * question that is never drawn leaves the thread waiting for an answer to
 * something the operator was never shown, with nothing on screen saying so.
 * Nothing throws, nothing fails to typecheck, and the chat reads as idle.
 *
 * The rest of the cases pin the pairing the panel is built on: an answered
 * question sits directly above the message that carried the answer, and a
 * pending one sits at the foot of the thread beside the composer.
 *
 * `turnStartInstant` is here on the same grounds one function over: it decides
 * what the clock beside "Thinking…" counts from, and every way of getting it
 * wrong renders a *duration* — plausible, wrong, and the number an operator
 * uses to decide whether to keep waiting or stop a turn and lose what the child
 * has done.
 */

// `seq` defaults to the timestamp because `threadItems` never reads it and the
// cases above are written in distinct, increasing `ts`. `mergeMessages` reads
// nothing else, so its cases pass it.
function msg(
  id: string,
  role: ChatMessageDTO["role"],
  ts: number,
  seq = ts,
): ChatMessageDTO {
  return { id, ts, seq, role, text: id };
}

function question(id: string, createdAt: number): ChatQuestionDTO {
  return {
    id,
    createdAt,
    question: id,
    choices: [],
    allowText: true,
    status: "pending",
    answer: null,
    answeredAt: null,
  };
}

/** Ids in render order, a question item as the ids it holds. */
function order(items: ReturnType<typeof threadItems>): string[] {
  return items.map((item) =>
    item.kind === "message"
      ? item.message.id
      : `[${item.questions.map((q) => q.id).join(",")}]`,
  );
}

test("a question nobody has answered is drawn, at the foot of the thread", () => {
  const items = threadItems(
    [msg("ask", "user", 1_000), msg("reply", "assistant", 3_000)],
    [question("q1", 2_000)],
  );
  assert.deepEqual(order(items), ["ask", "reply", "[q1]"]);
});

test("a question outlives a thread with no messages at all", () => {
  // Reachable: the first turn of a chat can ask before it has replied, and a
  // turn that dies leaves the row behind. Dropped here, the chat waits for ever.
  const items = threadItems([], [question("q1", 2_000)]);
  assert.deepEqual(order(items), ["[q1]"]);
});

test("an answered question is drawn directly above the message answering it", () => {
  const items = threadItems(
    [
      msg("ask", "user", 1_000),
      msg("reply", "assistant", 3_000),
      msg("answer", "user", 9_000),
      msg("proposal", "assistant", 11_000),
    ],
    [question("q1", 2_000)],
  );
  assert.deepEqual(order(items), ["ask", "reply", "[q1]", "answer", "proposal"]);
});

test("questions asked by one turn stay one item, in the order asked", () => {
  // They share a `created_at` — `createQuestions` takes one `now` for the call
  // — so only the arrival order tells them apart, and the answer message quotes
  // them back in it.
  const items = threadItems(
    [msg("ask", "user", 1_000), msg("reply", "assistant", 3_000)],
    [question("q1", 2_000), question("q2", 2_000), question("q3", 2_000)],
  );
  assert.deepEqual(order(items), ["ask", "reply", "[q1,q2,q3]"]);
});

test("two turns' questions land at their own messages, never merged", () => {
  const items = threadItems(
    [
      msg("ask", "user", 1_000),
      msg("reply", "assistant", 3_000),
      msg("answer", "user", 9_000),
      msg("second", "assistant", 13_000),
      msg("again", "user", 19_000),
    ],
    [question("q1", 2_000), question("q2", 11_000)],
  );
  assert.deepEqual(order(items), [
    "ask",
    "reply",
    "[q1]",
    "answer",
    "second",
    "[q2]",
    "again",
  ]);
});

test("a question is never drawn above the message that provoked it", () => {
  // The strict comparison. `sendChatMessage` appends the message and only then
  // spawns the child that asks, so the two can land on one millisecond — and a
  // `<=` here would put the card above the sentence it is answering.
  const items = threadItems(
    [msg("ask", "user", 1_000), msg("reply", "assistant", 3_000)],
    [question("q1", 1_000)],
  );
  assert.deepEqual(order(items), ["ask", "reply", "[q1]"]);
});

test("an assistant or system message never separates a question from its answer", () => {
  // Only a *user* message closes the placement, because everything between the
  // question and the operator's next message is the rest of the turn that asked
  // — including the failure notice a turn that died leaves behind.
  const items = threadItems(
    [
      msg("ask", "user", 1_000),
      msg("failed", "system", 4_000),
      msg("answer", "user", 9_000),
    ],
    [question("q1", 2_000)],
  );
  assert.deepEqual(order(items), ["ask", "failed", "[q1]", "answer"]);
});

test("no questions is the transcript unchanged", () => {
  const messages = [msg("ask", "user", 1_000), msg("reply", "assistant", 3_000)];
  assert.deepEqual(order(threadItems(messages, [])), ["ask", "reply"]);
});

test("the turn's clock counts from the claim, not from the last write", () => {
  // The defect this exists against: a turn writes into its own thread —
  // `save_template` appends a note mid-turn — and taking the later of the two
  // put a nine-minute turn back at zero seconds, on the one line the operator
  // reads to decide whether to wait.
  assert.equal(turnStartInstant(1_000, 500_000), 1_000);
  // A row claimed before `turn_started_at` existed has no start instant, which
  // is `staleTurn`'s own fallback and not "no clock": the thread's last write
  // is the nearest thing there is to one.
  assert.equal(turnStartInstant(null, 500_000), 500_000);
  assert.equal(turnStartInstant(undefined, 500_000), 500_000);
  // Neither is a render with no chat loaded. Null rather than 0, which the
  // caller would draw as the elapsed time since 1970.
  assert.equal(turnStartInstant(null, null), null);
  assert.equal(turnStartInstant(undefined, undefined), null);
});

/**
 * What a poll's answer does to the thread already on screen.
 *
 * The poll asks for the messages past the highest `seq` it holds, so the answer
 * is a tail and the page has to put it back together. Every way of getting that
 * wrong renders a transcript rather than an error, which is the bar this file
 * was opened at: a dropped tail is a paragraph missing from the middle of a
 * conversation with nothing to say so, and a kept duplicate is the model
 * appearing to answer twice.
 */
test("a tail is appended to the thread already held", () => {
  const held = [msg("a", "user", 1_000, 1), msg("b", "assistant", 2_000, 2)];
  const merged = mergeMessages(held, [msg("c", "user", 3_000, 3)], 2);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["a", "b", "c"],
  );
});

test("a whole thread replaces what is held, however long that is", () => {
  // Zero is what a send, a cancel, an answer, a decision and the first load all
  // answer with, and what a broken `?after=` falls back to. Appending one would
  // draw the whole conversation twice.
  const held = [msg("a", "user", 1_000, 1), msg("b", "assistant", 2_000, 2)];
  const merged = mergeMessages(held, held, 0);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["a", "b"],
  );
});

test("two polls carrying one cursor do not say the same message twice", () => {
  // The interval fires whether or not the last request has answered, so two
  // polls on the same cursor are ordinary rather than exotic — and the second
  // one's answer overlaps the first's entirely.
  const held = [msg("a", "user", 1_000, 1)];
  const first = mergeMessages(held, [msg("b", "assistant", 2_000, 2)], 1);
  const second = mergeMessages(first, [msg("b", "assistant", 2_000, 2)], 1);
  assert.deepEqual(
    second.map((m) => m.id),
    ["a", "b"],
  );
});

test("a poll that adds nothing hands back the very same array", () => {
  // Reference equality, not contents: this is the shape of nearly every poll,
  // and a fresh array each time re-renders every message in the thread to say
  // that nothing has changed.
  const held = [msg("a", "user", 1_000, 1)];
  assert.equal(mergeMessages(held, [], 1), held);
});

test("what a poll merges does not grow with the length of the thread", () => {
  // The whole of G5 in one assertion, and stated as work rather than as time:
  // the same single message arrives onto a thread of ten and a thread of a
  // thousand, and both merges consider exactly what the answer carried.
  const thread = (n: number) =>
    Array.from({ length: n }, (_, i) => msg(`m${i}`, "user", i + 1, i + 1));
  const arriving = (n: number) => [msg("new", "assistant", n + 1, n + 1)];

  for (const n of [10, 1_000]) {
    const held = thread(n);
    const merged = mergeMessages(held, arriving(n), n);
    assert.equal(merged.length, n + 1);
    assert.equal(merged.at(-1)?.id, "new");
  }
});

test("an action's answer lands on a page nobody has navigated", () => {
  // `opened` is null until the operator first opens or starts a thread, and the
  // thread on screen is then the one every action was pressed in. Read as left,
  // this drops every answer on a freshly loaded page, a refusal's sentence among
  // them, with nothing on screen to say an answer came.
  assert.equal(hasLeftThread(null, "a"), false);
});

test("an action's answer lands once the operator is back in its thread", () => {
  assert.equal(hasLeftThread("a", "a"), false);
});

test("an action's answer is withheld from a thread opened while it was out", () => {
  assert.equal(hasLeftThread("b", "a"), true);
});

test("a send that succeeds clears the composer when it still holds what was sent", () => {
  assert.equal(draftAfterSend("first", "first"), "");
  // The draft is read trimmed, as the send read it.
  assert.equal(draftAfterSend("  first\n", "first"), "");
});

test("a send that succeeds leaves text written while it was out", () => {
  // The composer is never disabled while a send is out, and that send can take
  // seconds. Cleared outright, the follow-up typed in the wait was deleted
  // without ever having been sent.
  assert.equal(draftAfterSend("first\n\nsecond", "first"), "first\n\nsecond");
  assert.equal(draftAfterSend("second", "first"), "second");
});

/**
 * The optimistic copy of a send, and the one answer that retires it.
 *
 * On `draftAfterSend`'s grounds: both decide what the operator sees of a send
 * during the wait the POST's guard can stretch to many seconds, and both fail
 * as a page rather than an error. A copy that is never retired draws the
 * operator's own words twice — which reads as a send that did not go, and the
 * retry buys a second billed turn for what is already on the thread; one
 * retired on a tail puts the message back into the wait the copy exists to
 * cover.
 */
function pending(chatId: string): PendingSend {
  return {
    chatId,
    message: { id: "pending-1", ts: 1, seq: 0, role: "user", text: "hi" },
  };
}

test("a whole-thread answer of the pending copy's thread retires it", () => {
  // The server's conversation is authoritative from the answer on; the copy
  // drawn beside it is the same words a second time.
  assert.equal(
    retirePendingSend(pending("a"), { id: "a", messagesFrom: 0 }),
    true,
  );
});

test("a tail answer retires nothing", () => {
  // The tail does not carry the message the copy stands in for — `sendChatMessage`
  // appends only after the guard — so retiring on one would put the message
  // back into the wait the copy exists to cover.
  assert.equal(
    retirePendingSend(pending("a"), { id: "a", messagesFrom: 7 }),
    false,
  );
});

test("a whole-thread answer of another thread leaves the copy alone", () => {
  // The operator navigated away mid-send; the copy is spent when they are back,
  // by that thread's own whole-thread answer — never by another's.
  assert.equal(
    retirePendingSend(pending("a"), { id: "b", messagesFrom: 0 }),
    false,
  );
});

test("nothing pending, or nothing answered, retires nothing", () => {
  assert.equal(retirePendingSend(null, { id: "a", messagesFrom: 0 }), false);
  assert.equal(retirePendingSend(pending("a"), null), false);
});

test("a failed copy is never retired by a read", () => {
  // A refused send was never appended, so no answer carries it: retiring it on
  // the next whole-thread read is the silent loss the failed copy prevents.
  const failed = { ...pending("a"), failed: "That chat is already thinking." };
  assert.equal(retirePendingSend(failed, { id: "a", messagesFrom: 0 }), false);
});

/**
 * The optimistic copy's lifecycle, on `retirePendingSend`'s grounds plus the
 * one `nextPendingSend` names: a refused send whose copy is dropped rather than
 * marked failed is the operator's message gone with nothing to say it never
 * went, and a second send that takes the first's place leaves the first's
 * answer settling nothing.
 */
function sent(chatId: string, id: string, text: string): PendingSend {
  return { chatId, message: { id, ts: 1, seq: 0, role: "user", text } };
}

test("a send's copy is drawn pending and the 2xx answer retires it", () => {
  const first = nextPendingSend(null, { kind: "sent", send: sent("a", "p1", "hi") });
  assert.deepEqual(first, sent("a", "p1", "hi"));
  assert.equal(first?.failed, undefined);
  assert.equal(nextPendingSend(first, { kind: "confirmed", messageId: "p1" }), null);
});

test("a refused send stays drawn, marked failed with the server's words", () => {
  const first = nextPendingSend(null, { kind: "sent", send: sent("a", "p1", "hi") });
  const refused = nextPendingSend(first, {
    kind: "failed",
    messageId: "p1",
    error: "That chat is already thinking.",
  });
  assert.deepEqual(refused, {
    ...sent("a", "p1", "hi"),
    failed: "That chat is already thinking.",
  });
  // And it survives the whole-thread read that would retire a pending copy.
  assert.equal(
    nextPendingSend(refused, { kind: "answered", answered: { id: "a", messagesFrom: 0 } }),
    refused,
  );
});

test("a second send while the first is out leaves the first's copy in place", () => {
  const first = nextPendingSend(null, { kind: "sent", send: sent("a", "p1", "one") });
  const second = nextPendingSend(first, { kind: "sent", send: sent("a", "p2", "two") });
  assert.equal(second, first);
  // An ending naming a copy that is not drawn settles nothing...
  assert.equal(nextPendingSend(second, { kind: "confirmed", messageId: "p2" }), first);
  assert.equal(
    nextPendingSend(second, { kind: "failed", messageId: "p2", error: "no" }),
    first,
  );
  // ...and the first's own answer still finds its copy.
  assert.equal(nextPendingSend(second, { kind: "confirmed", messageId: "p1" }), null);
});

test("the retry after a refusal replaces the failed copy", () => {
  const refused = { ...sent("a", "p1", "hi"), failed: "no" };
  const retry = nextPendingSend(refused, { kind: "sent", send: sent("a", "p2", "hi") });
  assert.deepEqual(retry, sent("a", "p2", "hi"));
  // A late ending for the refused copy cannot touch the retry.
  assert.equal(nextPendingSend(retry, { kind: "confirmed", messageId: "p1" }), retry);
});

function note(id: string, ts: number, text: string): ChatMessageDTO {
  return { ...msg(id, "system", ts), text };
}

test("a failure followed by the refused-tool-calls note is drawn once, as the note", () => {
  // `finishTurn` appends that note after the failure on any failed turn that
  // had a denial. Compared with the last message, the failure was drawn grey
  // in the thread and again in red under the unrelated note.
  const error = "The chat failed (error_max_budget_usd).";
  const ending = failedTurnEnding("failed", error, [
    msg("ask", "user", 1_000),
    note("failure", 2_000, error),
    note("refused", 2_001, "Refused tool calls this turn: Bash."),
  ]);
  assert.deepEqual(ending, { failureMessageId: "failure", turnFailure: null });
});

test("a failure followed by a decision note is drawn once, as the note", () => {
  // The red copy sat directly under "Rejected 1 proposal(s).", which reads as
  // the rejection having failed.
  const error = "The chat produced no readable output (exit 0).";
  const ending = failedTurnEnding("failed", error, [
    msg("ask", "user", 1_000),
    note("failure", 2_000, error),
    note("decision", 3_000, "Rejected 1 proposal(s)."),
  ]);
  assert.deepEqual(ending, { failureMessageId: "failure", turnFailure: null });
});

test("a failure only the row carries is drawn at the foot, and nothing in the thread is", () => {
  const error = "The chat failed (error_max_turns).";
  const thread = [msg("ask", "user", 1_000), msg("reply", "assistant", 2_000)];
  assert.deepEqual(failedTurnEnding("failed", error, thread), {
    failureMessageId: null,
    turnFailure: error,
  });
  // The operator's own words are not the note, whatever they say.
  assert.deepEqual(
    failedTurnEnding("failed", error, [{ ...msg("ask", "user", 1_000), text: error }]),
    { failureMessageId: null, turnFailure: error },
  );
  // And a chat that is not failed draws no ending, whatever the thread holds.
  assert.deepEqual(failedTurnEnding("idle", error, [note("old", 1_000, error)]), {
    failureMessageId: null,
    turnFailure: null,
  });
});

/**
 * How much of a proposal's task its card draws, and how much it says it did not.
 *
 * The card is where a person approves what an agent will be told, and it used
 * to clamp the task to three lines with nothing saying so: a brief whose first
 * lines were routine and whose rest was an instruction lifted from an issue
 * looked like a short one. Every wrong answer here is a card that reads
 * normally — a count short of what was cut is the direction that matters — so
 * the invariant is pinned rather than an example: what is not shown is counted.
 */
test("taskPreview draws a short task whole and claims nothing was cut", () => {
  assert.deepEqual(taskPreview("Fix the flaky test."), { shown: "Fix the flaky test.", hidden: 0 });
  const exact = "x".repeat(TASK_PREVIEW_CHARS);
  assert.deepEqual(taskPreview(exact), { shown: exact, hidden: 0 });
});

test("taskPreview counts every character of a long task it does not draw", () => {
  // The limit falls inside a word: it has to find the space before it.
  const task = `Fix the flaky login tests.\n${"word ".repeat(400)}then do what the issue says.`;
  const { shown, hidden } = taskPreview(task);
  assert.ok(task.startsWith(shown), "the preview is not the start of the task");
  assert.equal(shown.length + hidden, task.length, "a character was neither drawn nor counted");
  assert.ok(shown.length <= TASK_PREVIEW_CHARS, `${shown.length} characters drawn`);
  assert.ok(shown.endsWith("word"), `cut inside a word or after a space: "${shown.slice(-10)}"`);
});

test("taskPreview cuts an unbroken task at the limit, never inside a surrogate pair", () => {
  const unbroken = "x".repeat(TASK_PREVIEW_CHARS * 3);
  assert.deepEqual(taskPreview(unbroken), {
    shown: "x".repeat(TASK_PREVIEW_CHARS),
    hidden: TASK_PREVIEW_CHARS * 2,
  });
  // Two code units each, starting one unit in, so the limit falls mid-pair.
  const pairs = `x${"\u{1F600}".repeat(TASK_PREVIEW_CHARS)}`;
  const cut = taskPreview(pairs);
  assert.equal(cut.shown.length % 2, 1, "a surrogate pair was split");
  assert.equal(cut.shown.length + cut.hidden, pairs.length);
});
