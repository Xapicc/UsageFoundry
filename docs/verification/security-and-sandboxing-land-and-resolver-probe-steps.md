# Verification: Security and sandboxing, the writes of Land's undo, a conflict resolution and the verify command's slot switch that ask before every git child

[← Verification index](../verification.md)

Kept apart from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which this continues and which was past 20 KB: its entry of 2026-11-13 (board task `ad20f0a0`) handed Land's merge and commit, `applyMergedTree`'s writes, Deliver's push and Commit's pair to `git()` as `stands`, and its open bullet named the writes below. Same harness (`landResolverRechecks.test.ts`, `theFirstProbeStepIn`), except for the slot switch's entry, which is on `slotLinkAfterCycle.test.ts`' with a copy of that helper.

## Verified

- **Land's undo and a resolution's own writes ran probe steps in a link's
  target when it was planted as one of their probe steps exited; each now asks
  before every child, 2026-11-13.** Board task `6f87ef6a`, git 2.39.5, Node
  22.23.4, against `ba743730`.
  - Twelve cases plant at the first `--show-cdup` spawned in the folder after
    the child before the write. Land, at the operator's checkout: `unwind`'s
    `merge --abort`, its retry after an index lock, `reset --merge`, and
    `undoFastForward`'s `read-tree`. The resolver, at the slot: `startResolution`'s
    own merge, the abort of a merge with nothing to resolve,
    `rollBackResolution`'s abort, and `after`'s `add` and `commit`. Past a
    squash, at the slot: `openMergePastSquash`'s first merge, `update-index
    --index-info`, and the `commit` of a merge that turned out clean, reached
    by letting `main` take the branch's change from inside the wrapped `spawn`
    once the tip is read, so that the preview read a conflict and the merge
    did not.
  - Without the change all twelve failed on the first assertion, that no git
    child ran in the link or its target. In each the probe's `config` read ran
    there, and in the resolver's eight its `ls-files` too. In Land's abort,
    retry and reset cases a later `rev-parse MERGE_HEAD` ran there as well, and
    so did `rollBackResolution`'s. The abort case also ran `status`. What each
    write did through the link was not read, because the assertions after the
    first were not reached.
  - With the change each is refused before the next child: nothing ran in the
    link or its target, the copy's branch, config and status are what they
    were at the plant, and the sentence is the door's. Land's says the merge
    was neither committed nor rolled back and no git was run through it.
    `startResolution`'s merge says no merge was opened, the abort and the
    rollback say the merge was not rolled back, and `after`'s `add` and
    `commit` say the resolution was not committed and nothing was rolled back
    through it. A refused `commit` is not told as a failed one: it is not
    rolled back through the checkout it refused.
  - Each of the twelve `stands`, switched off alone in the compiled `land.js`,
    failed its own case. Where `stands` replaced a synchronous ask, the older
    case planted ahead of that ask failed too: Land's refused-merge conflict
    read, its squash `commit`'s first probe step (through the reset that
    follows a refused commit), the resolver's tip read, the unresolvable
    merge's conflict read, and three each of the markerless read and
    `after`'s `ls-files -u` cases. In `landUnwind.test.ts`, the squash's reset
    and the first abort failed their `movesAfter(0)` cases, and the retry and
    the fast-forward's `read-tree` theirs.
  - Those two cases moved the folder after a count of asks, and `stands` makes
    the count land on probe steps: the retry's passed in 12 ms, refused at the
    first abort without waiting for a retry. They now move it once a
    `merge --abort` child has exited, and the retry's takes the 1,018 ms the
    wait costs.
  - `resetDespiteRef` was read and not changed: it is two reads, `rev-parse`
    and `diff --cached --quiet`, and a read between two asks is the window
    *These are checks and not guarantees* already names.
  - Caveat: in-process harness, not run as root; the mutations are in the
    compiled build and not in the source, run against `landResolverRechecks`
    and `landUnwind` rather than the whole suite.

- **The verify command's two slot-switch `checkout`s ran a probe step in a
  link's target when it was planted as one of their probe steps exited; each
  now asks before every child, 2026-11-13.** Board task `fa4bd714`, git
  2.39.5, Node 22.23.4, against `1837441a`.
  - Two cases in `slotLinkAfterCycle.test.ts`' describe "a link planted at a
    switched slot as a probe step of its checkout exits", on a recorded run
    whose slot a later run holds, through `verifyBranchForReview`. The link
    goes to another repository's checkout that has the run's branch name out,
    planted as the first `--show-cdup` spawned in the slot exits after
    `switchBlocker`'s `diff-tree` (the switch) or after the switch back's own
    `status` (the switch back).
  - Without the change (each `stands` off alone in the compiled `land.js`) both
    failed on the first assertion: the probe's `config` read ran in the link.
    Read past it with that assertion neutralised in a copy of the compiled
    test, the `checkout` itself was not spawned through the link in either
    case: the probe's own location watch refused it after that one read. The
    far checkout's HEAD did not move and the verify command did not run, so
    the write was already refused here, as the other doors' were. What
    differed is the sentence: the switch said "git would not switch it: The
    filter probe …" in place of the slot's clause, and the switch back's
    warning said "git would not switch it back: The filter probe …".
  - With the change nothing ran in the link or its target, the far HEAD stayed
    where it was, the command did not run in the switch's case, and the
    refusal is `unswitchedReason`'s ending "because the checkout is no longer
    a directory standing at its own path inside a workspace mount" and, for the
    switch back, a `console.warn` carrying that clause and not git's.
  - Each `stands` switched off alone failed its own case, and the older case
    whose synchronous ask `stands` replaced: "is not where the switch's checkout
    runs" for the switch, "is not switched back through a link that lands after
    its status is read" for the switch back. Nothing else failed across
    `slotLinkAfterCycle`, `landAfterVerify`, `reviewBlockRun`, `deliverRun`,
    `landResolverRechecks`, `midOperationSlot`, `mergeQueue` and `landGate`
    (320 tests).
  - Caveat: in-process harness, not run as root; the mutations are in the
    compiled build and not in the source. The `checkout` measurement above is
    not the one [the slot-step file's open
    item](security-and-sandboxing-slot-step-rechecks.md) asks for, which is an
    `update-ref`, so that item stands.

## Not yet verified by hand

- **Through the built app and a real press, as root.** The item of that name in
  [the file this continues](security-and-sandboxing-land-and-resolver-rechecks.md)
  covers these writes, and the two slot switches', as well.
