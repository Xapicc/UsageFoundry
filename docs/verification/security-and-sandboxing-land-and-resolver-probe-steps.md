# Verification: Security and sandboxing, the writes of Land's undo and a conflict resolution that ask before every git child

[← Verification index](../verification.md)

Kept apart from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which this continues and which was past 20 KB: its entry of 2026-11-13 (board task `ad20f0a0`) handed Land's merge and commit, `applyMergedTree`'s writes, Deliver's push and Commit's pair to `git()` as `stands`, and its open bullet named the writes below. Same harness (`landResolverRechecks.test.ts`, `theFirstProbeStepIn`).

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

## Not yet verified by hand

- **Through the built app and a real press, as root.** The item of that name in
  [the file this continues](security-and-sandboxing-land-and-resolver-rechecks.md)
  covers these writes as well.
