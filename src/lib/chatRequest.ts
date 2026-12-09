import type { ChatDTO } from "./apiTypes";
import { jsonRequest } from "./jsonRequest";

/**
 * One mutating request from the chat page — sending a turn, deciding proposals,
 * stopping a turn that is not going to finish. The body is optional because the
 * cancel route reads none; the method stays POST either way, since `jsonRequest`
 * would otherwise infer GET from the absent body and that route answers 405.
 *
 * It is a module of its own for one reason: `busy` on that page gates the
 * composer, Approve, Reject and Select-all together, nothing else on the page
 * clears it, and both handlers set it around a request. That makes how this
 * request *ends* worth a test, and `tsconfig.test.json` compiles `src/lib` —
 * a page under `src/app` imports through the `@/` alias, which nothing rewrites
 * at runtime.
 *
 * How it ends is now `jsonRequest`'s job, because the same unguarded `fetch`
 * was in the branches page's three destructive controls and in the land card's
 * poll: a transport failure comes back as a value rather than a rejection, so
 * it lands on the same branch as a refusal the server explained — the branch
 * the caller already reports. What stays here is the chat's own shape, since
 * the page reads the thread straight off the answer.
 *
 * `waiting` is the one part of an answer that is neither: the approve route
 * answers 200 when it decided some cards and left others pending — a start of
 * a saved workflow that `startWorkflow` refused for now — and a result that
 * kept only the thread would have the page clear its selection over a card
 * that did nothing, with the reason in a system note further up the thread.
 * Empty on every other route, which send none.
 */
export interface WaitingProposal {
  title: string;
  /** Why it was not started, in the server's sentence. */
  reason: string;
}

export type ChatRequestResult =
  | { ok: true; chat?: ChatDTO; waiting: WaitingProposal[] }
  // `status` is carried so a caller can tell a refusal from a request that
  // never reached the server (`null`): `actionFailureMessage` says the second
  // may still have been carried out, which for a send is a billed turn.
  | { ok: false; status: number | null; error: string | null };

export async function chatRequest(
  url: string,
  body?: unknown,
): Promise<ChatRequestResult> {
  const result = await jsonRequest<{ chat?: ChatDTO; waiting?: WaitingProposal[] }>(
    url,
    { method: "POST", body },
  );
  if (!result.ok) return { ok: false, status: result.status, error: result.error };
  return { ok: true, chat: result.data.chat, waiting: result.data.waiting ?? [] };
}
