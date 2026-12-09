# Verification: Orchestrator chat — the chat page in a browser

[← Verification index](../verification.md)

The `/chat` page and the orchestrator column on `/projects` as drawn and
driven in a browser: sending, thread switching, the composer, the polls and
the pinned column. What a chat turn does and which tools it reaches is in
[orchestrator-chat.md](orchestrator-chat.md).

## Verified

- **An action's answer stays off a thread opened while it was out, in Chromium
  on the standalone build, 2026-10-07.** Two seeded threads; each POST held by
  `page.route` while the other thread was opened, then answered. At `2562870f`
  a refused decide re-read the left thread and drew it for one round trip, an
  approve unticked the opened thread's proposal, and decide, send, answer and
  Stop errors showed under the opened thread. With `hasLeftThread` none did,
  and a refusal with no switch, or after switching back, still showed. Caveat:
  the POST answers were stubbed, not the routes'.

- **A thread opened while New chat's POST was out stays open, and a refusal
  does not follow the operator to another thread, in Chromium on the standalone
  build, 2026-10-08.** Two seeded threads with the page on the newer; New chat's
  POST held by `page.route` and then continued unstubbed, so the thread was
  really created, while the other thread's row was clicked. At `750d0462` the
  new empty thread replaced the clicked one and stayed through the next poll; a
  send refusal stayed under the thread opened from the list and under the one
  New chat opened, and an answer refusal showed under a question that arrived
  in the new thread. At `c254926f` the clicked thread stayed open through the
  release and the next poll with three threads in the database, none of the
  refusals showed, and the draft was kept; with no click the new thread still
  opened. Caveat: the two refusals were stubbed at the route, and re-clicking
  the thread already open during the POST was not driven — the ref does not move
  for it, so the new thread opens over it.

- **The orchestrator panel on `/projects` drafts without sending and hands its
  thread to `/chat`, in Chromium on the standalone build, 2026-10-16.** Scratch
  `DATA_DIR`, two git checkouts in one mount, a seeded thread with two pending
  proposals. At 1280 and 390px both pages loaded with no console error and
  `scrollWidth` equal to the width, and Ask the orchestrator put `Look at
  project scratch:acme-web — …` in the composer and focused it with no POST
  sent. With fourteen more messages the column's thread scrolled in its own box
  (349 of 2195px shown at 1280, 349 of 1753 at 900) and ended 33px above the
  composer. With a newer thread made through `POST /api/chat` while `/projects`
  showed the first, Open in Chat opened `/chat?chat=<first>` on the first;
  `/chat?chat=` naming no thread opened the latest with no error drawn. Built
  from `4b379136`'s tree less two comments. Caveat: no turn was sent from
  either page, so nothing about `/chat` mid-turn was exercised after the move.

- **The `/projects` orchestrator column pinned to the pane, in Chromium on the
  standalone build, 2026-10-20.** Scratch `DATA_DIR` and auth token, thirty git
  checkouts in one mount, a 15-message thread and three pending proposals. At
  1280×800 and 1440×900 the panel measured 680 and 780px high at top 72px with
  the pane at scroll 0, 600px and the end of the list, and the composer and the
  Approve row did not move by more than 1px in any of them (1280: composer
  325–404, Approve 695–731). A wheel over the list moved the pane 0→500px with
  the panel still; a wheel over the thread moved the thread (2201→1901) and the
  pane stayed at 0. The thread box was 55px and the proposals list 62px at
  1280×800, 105 and 112 at 1440×900; with no proposals the thread took 196 and
  296px. With two checkouts the pane's `scrollHeight` equalled its
  `clientHeight`, so a short list gets no scrollbar. No console error.
  Built from `08a2ab8f`'s tree plus this change. Caveat: default skin only
  measured (smoke-pages loads the page in both), and a window shorter than
  800px, or the notice's disclosure open, was not tried.

- **A run card's cut task says how much is cut, in Chromium under `next dev`,
  2026-12-03.** Scratch `DATA_DIR` and auth token, one thread with two pending
  run cards, one with a 1,128-character task. At 1280×900 and 390×844 the long
  card drew 197 characters and "… 931 more characters in Full task". Pressing
  the fold's summary opened it and left
  the card's checkbox unticked, and neither width scrolled sideways. One console
  error at both widths, a 503 on a resource load, not traced. Caveat: default
  skin only, not the standalone build, and the batch geometry the fold's comment
  measures was not re-measured, nor was the short card looked at.

- **A sent message is drawn on Enter and a refused one stays marked failed, in
  Chromium against `next start`, 2026-12-09**, branch
  `uf/usagefoundry-721638d11c0b-27-9350ac23`, throwaway install, `CLAUDE_BIN`
  that exits 1, `POST /api/chat/<id>/message` delayed 2 s by route
  interception. Answered 409 with a sentence: the copy was at the foot with
  "Sending…" during the wait and stayed after it, "Not sent — That chat is
  still working on the last message.", draft kept. Aborted
  (`internetdisconnected`): the same, with `actionFailureMessage`'s "did not
  reach the server … may or may not have been carried out" sentence, the
  refused copy replaced rather than doubled. Passed through: one copy during
  the wait, exactly one after the answer drew and after the failed turn's
  polls, draft cleared. Caveat: `next start` fallback, not the standalone
  bundle (the build was OOM-killed collecting traces); one width; the delay
  was injected, not a real `assistRefusal` wait.

## Not yet verified by hand

- **The optimistic draw of a sent message against a real wait, and across a
  thread switch mid-send, 2026-12-09.** What the entry above did not drive:
  `load` retiring the copy through the ref mirror on a whole-thread answer.
  Settle it: with a transcript history large enough that the send visibly
  waits in `assistRefusal`, send once, open another thread and come back
  before the answer, and read that the message appears exactly once when the
  answer draws.

- **The pinned `/projects` column on a window shorter than 800px, or with the
  notice's disclosure open.** Both take height from the thread and the list and
  neither has a floor, so on a short enough window the grid between them
  reaches 0 and the composer goes with it, as `/chat`'s `page` layout's comment
  records for itself. Seed as the 2026-10-20 entry above, open `/projects` at
  1280×600 with "The chat's own permissions and cost" open, and read whether the
  composer's bottom is above the pane's.

- **Switching Orchestrator threads, in a browser.** The cross-thread 400's
  sentence is unit tested; the click and the red banner are unwatched.

- **The *Earlier chats* two-line rows, in a browser.** Never rendered in the
  360px column; how they read against the 6px gap is unmeasured.

- **The chat page recovering from a dropped request, in a browser.** Unit
  tested; no one has stopped the server and pressed Send.

- **The composer keeping text typed during a send, and a failure drawn once
  under a later note, in a browser (2026-10-17).** `draftAfterSend` and
  `failedTurnEnding` are unit tested; their call sites in `ChatPanel.tsx` are
  not. Delay `POST /api/chat/<id>/message` 3 s by route interception, type
  during it, and check the text survives; then answer `GET /api/chat/<id>` with
  a `failed` chat whose failure note is followed by "Rejected 1 proposal(s).".

- **The chat page's failed-poll notice, in a browser.** Its sentence is unit
  tested; its appearing and clearing are unwatched.

- **The "Earlier chats" list refreshing on its 10s poll, in a browser.** The
  route is unit tested against the handler; the sidebar is unwatched.

- **No browser has held a chat open across a turn landing (2026-09-07)**; the
  append path is unit-tested only. Unseen: a mid-turn reply appending, the
  unseen count and scroll on a tail, a thread switch mid-poll. Open `/chat`,
  send a message to a thread with history, and watch the reply land.
