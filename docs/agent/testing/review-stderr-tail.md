# A review that dies saying why on stderr

[← testing index](../testing.md)

Read before adding or editing tests of the review child's stderr buffer in `src/lib/review.ts`, or of what `parseReviewOutput` builds from it.

`reviewStderrTail.test.ts` opens a database and drives `startAssist` against a stand-in child, because the buffer is filled before the exit is read: `parseReviewOutput` is pure and pinned in `review.test.ts`, and a test of it alone cannot see which end of a chunk was kept. The case writes thirty 4,096-character chunks and one 6,000-character chunk ending `\nthe reason it died`, exits non-zero, and requires the row's error to end with that sentence and to be at most `STDERR_TAIL_LIMIT`. The handler kept each chunk from its **head** with no bound on the whole, so both halves failed on that code: the reason at the end of a long chunk was cut off and the error quoted the start of the chunk instead, and thirty-one chunks became a row error of about 127,000 characters on a row the run page reads. The same defect was fixed for a chat turn first, whose case is in `chatTurn.test.ts` and whose grounds are in [chat-turns-and-threads.md](chat-turns-and-threads.md) (audit L42, board task `5bade3fb`).
