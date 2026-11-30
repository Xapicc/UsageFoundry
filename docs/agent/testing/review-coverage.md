# What a certifying review is handed and held to

[← testing index](../testing.md)

Read before adding or editing tests of `reviewCoverage.ts`, `startCoverage`, `runReport` or `toReadLines` in `review.ts`, or `changedLines` and `diffAsText` in `diff.ts`.

`reviewCoverage.test.ts` pins which lines a reviewer read, and earns its place because the lax direction is silent: a read counted that did not happen certifies a file nobody opened, and Land merges it. Its cases are the ways of counting one: the call rather than the result, a failed read (2.1.319 puts a sentence where the file object goes), a sub-agent's, a result that returned no text, and a path outside the checkout however it is spelled, `/repo-2` beside `/repo` above all. `unreadPaths` is held on the head of a file, on two reads that leave a one-line gap, on a second hunk, and on an unknown requirement, which is everything unread. `parseUnreadPaths` keeps "not measured" apart from "none".

`reviewPrompt.test.ts` is `reviewBlockRun.test.ts`' harness with a stub that reads its prompt from stdin, records it and prints `Read` results, for what no pure test can see: whether the stream, the report and the diff ever reach the child and the row. Without the line hook an approval that read everything is refused for ever; without the gate, or with the page's patch limits, one that read nothing lands; without the `HEAD` check, lines read on `main` count for the branch. Each of those was taken out in turn and failed its case (2026-11-30). One file is past `REVIEW_DIFF_BYTES` and sorts first, so the same fixture shows the later files are still packed in and that the prompt is past the 128 KiB an argv element may hold.

`localCertification.test.ts` and `reviewBlock.test.ts` carry the two readers of it, an approval that is cut and unread, cut and read, and cut and unrecorded, and `diff.test.ts` carries `newSideRanges` and the packing.
