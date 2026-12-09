import type { ChatDTO, ChatMessageDTO, ChatQuestionDTO } from "./apiTypes";

/**
 * One thing the chat page draws in the transcript.
 *
 * A questions item holds every question asked by one turn, in the order the
 * model wrote them, because that is how they are asked and how they are
 * settled — `answerChatQuestions` sends one message for the set and supersedes
 * whatever it did not name.
 */
export type ThreadItem =
  | { kind: "message"; message: ChatMessageDTO }
  | { kind: "questions"; questions: ChatQuestionDTO[] };

/**
 * The transcript with the chat's questions put back where they were asked.
 *
 * Pure and unit-tested, and the failure it exists against is silent in the
 * worst direction there is: a question the page never draws is a thread that
 * sits waiting for an operator who was never shown anything to answer, on a
 * page that looks entirely normal — no error, no empty state, nothing in the
 * console. The tail append is what makes that unreachable, and it is what the
 * test pins first.
 *
 * **A question is drawn before the operator's next message, not at its own
 * timestamp.** `ask_operator` records the row *during* the turn, so the
 * question's `createdAt` is minutes earlier than the reply that turn ends with
 * — placed by timestamp alone the card would sit above the sentence explaining
 * why it was being asked. Everything between the question and the operator's
 * next message is the rest of that turn, so the operator's next message is the
 * boundary: a pending question lands at the foot of the thread where the
 * composer is, and an answered one lands directly above the message that
 * carried the answer, which is what makes the pair read as asked-and-answered
 * rather than as a card that vanished.
 *
 * The comparison is **strict**, and that is the one part of this worth stating.
 * A question created in the same millisecond as a user message is the one that
 * message provoked — `sendChatMessage` appends the message and only then spawns
 * the child that asks — so `<=` would draw a question above the message that
 * caused it every time the two landed on one tick.
 *
 * `questions` must arrive oldest first, which is what `listQuestions` orders by
 * and what the DTO carries; nothing here re-sorts, because a page that sorted
 * would be a second opinion about an order the database already decides.
 */
export function threadItems(
  messages: readonly ChatMessageDTO[],
  questions: readonly ChatQuestionDTO[],
): ThreadItem[] {
  const items: ThreadItem[] = [];
  let next = 0;

  for (const message of messages) {
    if (message.role === "user") {
      const asked: ChatQuestionDTO[] = [];
      while (next < questions.length && questions[next].createdAt < message.ts) {
        asked.push(questions[next]);
        next += 1;
      }
      if (asked.length > 0) items.push({ kind: "questions", questions: asked });
    }
    items.push({ kind: "message", message });
  }

  // Everything still open, and everything a turn asked after the last message
  // the operator sent. Never dropped: this is the branch that runs on the only
  // shape that matters, a question nobody has answered yet.
  if (next < questions.length) {
    items.push({ kind: "questions", questions: questions.slice(next) });
  }
  return items;
}

/**
 * The thread the page holds, brought up to date by what a poll answered with.
 *
 * The poll asks for the messages past the highest `seq` it holds, so what comes
 * back is a tail rather than a conversation — see `messagesFrom` on `ChatDTO`.
 * That field is the whole switch: above zero the answer is a tail and is
 * appended, at zero it is the thread and replaces what was there, which is what
 * a send, a cancel, an answer, a decision and the first load all return.
 *
 * Pure and unit-tested on `threadItems`' grounds, and against a failure of the
 * same kind: a merge that drops a message loses a paragraph out of the middle of
 * a conversation with nothing on the page to say so, and one that keeps a
 * duplicate says the model answered twice. Both look exactly like a normal
 * transcript.
 *
 * **The tail is filtered rather than trusted.** The interval fires whether or
 * not the last poll has answered, so two requests carrying the same cursor are
 * ordinary — the second one's answer overlaps the first's and everything at or
 * below what is already held has to go. That is also what makes the cursor safe
 * to advance only here: it moves when a message is merged and never when one is
 * merely asked for, so a slow answer that lands out of order cannot leave a hole
 * behind it.
 */
export function mergeMessages(
  held: ChatMessageDTO[],
  answer: readonly ChatMessageDTO[],
  messagesFrom: number,
): ChatMessageDTO[] {
  if (messagesFrom <= 0) return [...answer];
  const highest = held.length > 0 ? held[held.length - 1].seq : 0;
  const arrived = answer.filter((m) => m.seq > highest);
  // The same array back where nothing arrived, which is most polls: a new one
  // would re-render every message in the thread to say that nothing changed.
  return arrived.length === 0 ? held : [...held, ...arrived];
}

/**
 * The instant the turn in flight began, which is what its clock counts from.
 *
 * Pure and unit-tested on `threadItems`' grounds: every way of getting it wrong
 * draws a *duration* rather than an error — plausible, wrong, and on the one
 * line of the page an operator uses to decide whether to keep waiting or press
 * Stop and lose what the child has done. `turnStartedAt` is what `claimTurn`
 * wrote and what `staleTurn` measures the ten-minute deadline against, so
 * reading anything else here puts the elapsed time and the limit beside it on
 * two different turns. The thread was that anything else: a turn writes into it
 * — `save_template` appends a note mid-turn — and each write restarted the
 * clock at zero.
 *
 * `lastWrite` is `staleTurn`'s own fallback (`chat.ts:1671`) and is here for
 * its reason: a row claimed before the column existed carries no start instant,
 * and the last thing written to the thread is the nearest thing to one. Null
 * when there is neither, so the caller decides what to draw with no start
 * rather than being handed a zero that renders as the age of the epoch.
 */
export function turnStartInstant(
  turnStartedAt: number | null | undefined,
  lastWrite: number | null | undefined,
): number | null {
  return turnStartedAt ?? lastWrite ?? null;
}

/**
 * Whether the operator has opened another thread since an action was pressed in
 * `actedOn`, in which case none of that action's answer may reach the page.
 *
 * The thread rows take no `busy` guard, because blocking them would trap the
 * operator in a thread whose send is stuck, so a POST can answer after they
 * have moved on. Everything its tail writes is page state rather than thread
 * state — the drawn thread, the error lines, the ticked proposals, the read a
 * refusal sends — so each of those lands on whichever thread is open by then.
 *
 * `opened` is null until the operator first opens or starts a thread, and the
 * thread on screen is then the only one there has been: null is never left.
 * That is the case the test pins, because reading it the other way drops every
 * answer on a freshly loaded page, a refusal's sentence among them.
 */
export function hasLeftThread(opened: string | null, actedOn: string): boolean {
  return opened !== null && opened !== actedOn;
}

/**
 * A sent message the server has not confirmed yet, drawn in the thread's place
 * while the POST is out.
 *
 * It exists because the draw used to wait for the whole round trip: the send
 * route answers only once `sendChatMessage` is past `assistRefusal` — a guard
 * that may start or join a full transcript aggregation, and with the plan API
 * enabled may carry an HTTP call of its own — before `appendMessage` runs, so
 * on a large history the operator's own words were absent from the page for up
 * to twenty seconds after Enter. The copy is drawn by the transcript's own
 * `Message`, so it carries `ChatMessageDTO` — but it never enters
 * `chat.messages`, which is what keeps it out of the poll cursor (taken from
 * the last held message) and out of `mergeMessages`' overlap filter. `seq` is
 * therefore never read; `id` needs to be unique among this one row.
 */
export interface PendingSend {
  chatId: string;
  message: ChatMessageDTO;
  /**
   * Why the send ended without the message on the thread — the server's
   * refusal in its own words, or the transport's failure — once it has. Absent
   * while the POST is out. A failed copy stays drawn with this beside it until
   * the next send replaces it: dropping it on the refusal left the operator's
   * words gone from the thread with the reason in a line under the composer,
   * which on a long wait is a message that silently did not happen.
   */
  failed?: string;
}

/**
 * Whether a read's answer retires the optimistic copy of a send.
 *
 * A whole-thread answer (`messagesFrom` at zero — the same switch
 * `mergeMessages` reads) is the server's authoritative conversation: when it
 * is of the pending copy's thread, keeping the optimistic row beside it draws
 * the operator's message twice, and a transcript that shows their words twice
 * reads as a send that did not go — the retry buys a second billed turn for
 * what is already on the thread. A tail answer retires nothing: it does not
 * carry the message the optimistic row stands in for, because `sendChatMessage`
 * appends only after the guard, and the gap between Enter and that append is
 * the whole reason the row exists.
 *
 * Pure and unit-tested on `draftAfterSend`'s grounds: one that is never
 * retired is a duplicated transcript with nothing on the page to say so, and
 * one retired on a tail would put the message back into the wait the row
 * exists to cover.
 */
export function retirePendingSend(
  pending: PendingSend | null,
  answered: { id: string; messagesFrom: number } | null,
): boolean {
  if (!pending || !answered) return false;
  // A failed copy is never retired by a read: a refused send was never
  // appended, so no answer will carry it, and retiring it on one is the silent
  // loss `failed` exists to prevent.
  if (pending.failed !== undefined) return false;
  return answered.messagesFrom <= 0 && answered.id === pending.chatId;
}

/** What can happen to the optimistic copy, in the order `ChatPanel` sees it. */
export type PendingSendEvent =
  /** Enter pressed: the copy to draw while the POST is out. */
  | { kind: "sent"; send: PendingSend }
  /** That POST answered 2xx; the answer's thread carries the server's copy. */
  | { kind: "confirmed"; messageId: string }
  /** That POST was refused or never reached the server. */
  | { kind: "failed"; messageId: string; error: string }
  /** A read of some thread answered; see `retirePendingSend`. */
  | { kind: "answered"; answered: { id: string; messagesFrom: number } | null };

/**
 * The optimistic copy after one event — the whole of its lifecycle in one place.
 *
 * One copy at a time, and an in-flight one is never replaced: `busy` already
 * refuses a second send while the first is out, and a `sent` that slipped past
 * it must not take the first's place, or the first's answer would find no copy
 * to settle and the second's words would be drawn as though they had gone. A
 * failed copy *is* replaced by the next send — that is the retry, of the words
 * the draft still holds. `confirmed` and `failed` act only on the copy whose id
 * they name, so an answer can never settle a copy it did not send.
 *
 * Pure and unit-tested on `retirePendingSend`'s grounds, plus one: a refused
 * send whose copy is dropped instead of marked failed is the operator's message
 * gone from the thread with nothing in its place to say it never went.
 */
export function nextPendingSend(
  current: PendingSend | null,
  event: PendingSendEvent,
): PendingSend | null {
  switch (event.kind) {
    case "sent":
      if (current && current.failed === undefined) return current;
      return event.send;
    case "confirmed":
      return current?.message.id === event.messageId ? null : current;
    case "failed":
      if (current?.message.id !== event.messageId || current.failed !== undefined) {
        return current;
      }
      return { ...current, failed: event.error };
    case "answered":
      return retirePendingSend(current, event.answered) ? null : current;
  }
}

/**
 * What the composer holds once a send has succeeded: empty when it still holds
 * the message that went out, and the operator's text untouched when they have
 * written since.
 *
 * The composer stays usable while a send is out — it is deliberately never
 * disabled — and the POST can take seconds, since `sendChatMessage` asks
 * `assistRefusal` first and that rescans every transcript. Clearing it outright
 * on the answer deleted whatever was typed in that wait, which was never sent
 * and is not recoverable. Clearing the sent text still matters, wherever the
 * operator is by then: the composer is not per thread, so sent text left in it
 * is one press from going again to whichever thread is open.
 *
 * `sent` is the trimmed draft the send read, so the draft is compared trimmed.
 * Pure and unit-tested on `hasLeftThread`'s grounds: getting it wrong loses the
 * operator's words with nothing on the page to say any were there.
 */
export function draftAfterSend(draft: string, sent: string): string {
  return draft.trim() === sent ? "" : draft;
}

/**
 * How a failed turn's ending is drawn: as the failure note in the thread, or as
 * the red block at the foot when no note in the thread carries it — never both.
 *
 * The note is the last `system` message saying what the row's `error` says,
 * and not merely the last message. Both halves used to compare with the last
 * message, which holds only until a note follows the failure while the chat
 * stays `failed` — `finishTurn` appends the refused-tool-calls note after it,
 * and an approval or rejection appends its tally — and then the note was drawn
 * grey and the red copy drawn again under it, reading as the decision above it
 * having failed. Both are decided off the one search, so exactly one of them
 * draws the ending whatever follows it.
 *
 * Pure and unit-tested on `hasLeftThread`'s grounds: getting it wrong draws a
 * page rather than an error, one that says a failure twice or not at all.
 */
export function failedTurnEnding(
  status: ChatDTO["status"] | undefined,
  error: string | null | undefined,
  messages: readonly ChatMessageDTO[],
): { failureMessageId: string | null; turnFailure: string | null } {
  if (status !== "failed" || !error) return { failureMessageId: null, turnFailure: null };
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "system" && message.text === error) {
      return { failureMessageId: message.id, turnFailure: null };
    }
  }
  return { failureMessageId: null, turnFailure: error };
}

/**
 * How much of a proposal's task its card draws ahead of the fold, in UTF-16
 * code units: the unit `MAX_PROPOSAL_TASK_CHARS` counts in, so the two numbers
 * a reader meets agree. About three lines of a wide card.
 */
export const TASK_PREVIEW_CHARS = 200;

/**
 * The start of a proposal's task as its card draws it, and how many characters
 * the card leaves to the fold.
 *
 * Pure and unit-tested because what it gets wrong is invisible on the page it
 * draws. The card clamped the task to three lines with CSS and said nothing, so
 * a brief whose first lines read as routine and whose rest carried an
 * instruction the chat had picked up from an issue looked exactly like a short
 * one, and "Approve N" approved it unread. Cut by characters rather than lines
 * so the count is exact: a line clamp hides an amount only a layout engine
 * knows, and a count short of it is the one direction that matters.
 *
 * `shown` is always a prefix of `task` and `shown.length + hidden` is always
 * `task.length`, so whatever is not drawn is counted.
 */
export function taskPreview(task: string): { shown: string; hidden: number } {
  if (task.length <= TASK_PREVIEW_CHARS) return { shown: task, hidden: 0 };
  // At the last whitespace inside the limit so the preview ends on a word,
  // unless that gives back more than a quarter of it: a brief with no spaces
  // is cut at the limit rather than drawn as almost nothing.
  let cut = TASK_PREVIEW_CHARS;
  for (let i = TASK_PREVIEW_CHARS; i > TASK_PREVIEW_CHARS * 0.75; i--) {
    if (/\s/.test(task[i])) {
      cut = i;
      break;
    }
  }
  // Never between the halves of a surrogate pair, which would draw a
  // replacement character in place of the one it split.
  const unit = task.charCodeAt(cut - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) cut -= 1;
  const shown = task.slice(0, cut).trimEnd();
  return { shown, hidden: task.length - shown.length };
}
