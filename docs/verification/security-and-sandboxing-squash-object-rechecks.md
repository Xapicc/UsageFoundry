# Verification: Security and sandboxing, the objects Land and a conflict resolution write past a squash

[← Verification index](../verification.md)

Split from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which was past 20,000 bytes; the rest of what Land, Deliver and a conflict resolution prove again is there.

## Verified

- **Land and a resolution past a squash wrote `overBase`'s commits and the
  merge tree through a link planted after their awaited reads, and now ask
  before each, 2026-11-10.** Board task `7d79ea55`, git 2.39.5, Node 22.23.4.
  `landResolverRechecks.test.ts`, describe "Land and a conflict resolution
  past a squash re-prove before each write", the four "writes no merge
  objects past a squash" cases. The scene is that describe's: a run
  squash-landed into `main` and a second link of its chain committing again.
  For Land, `main` also commits a file of its own; for a resolution, it
  changes the line the second link changes. The link is at the repository
  root, which is the operator's checkout here, to a copy of it. It is planted
  as the git before each ask exits. Before `overBase`, that is Land's
  `rev-parse --verify refs/heads/main` after its `isAncestor`, or the
  resolution's `rev-parse HEAD MERGE_HEAD` in the slot. Before the
  `merge-tree`, it is both of `overBase`'s `commit-tree`s over the base,
  which run together, so the harness counts two exits.
  - With the asks: no git child had the link or the copy as its cwd or
    argument, and the copy's `count-objects -v` was what it was at the plant.
    `main` and the branch were unmoved in the copy. Land was refused "… so
    nothing was merged.", and `landed_at` stayed null. The resolution was
    refused with "This run's repository at … is no longer the folder it
    recorded inside its workspace mount, so the merge was not rolled back
    and no git was run through it", with no resolver spawned and no
    `run_reviews` row.
  - Four removals in the compiled `land.js`, one at a time. The first is
    `overBase`'s `if (!stands())`, and its two cases planted before the
    commits failed: the three `commit-tree`s were spawned in the copy. The
    second is `writeMergeTree`'s, and its two planted after them failed: the
    `merge-tree` was spawned in the copy. The third and fourth make Land's or
    the resolution's `stands` `() => true`, and each door's own two failed.
    The other cases passed each time. With the two spawn assertions stripped
    from the compiled test, the object-count assertion alone failed the same
    cases under each removal.
  - The Land card's two cases in `slotLinkAfterCycle.test.ts` had their asks
    moved from `previewPastSquash` and `previewMerge` into `overBase` and
    `writeMergeTree`. Each still failed with the ask that now guards it
    removed, and the other of the two passed.
  - Caveat: in-process harness, not run as root. The count needed two
    arrangements before it could fail. The card's preview, earlier in the
    same press, writes byte-identical commits in the same second and the same
    tree, and git writes nothing for an object its store holds. Before the
    copy was stripped, three of the four removals left the count unchanged
    while the spawns went through. So the harness deletes from the copy, at
    the plant, the loose objects the press had written. It deletes commits
    too only when the plant comes before them. And with nothing on `main`
    past the squash, a clean land comes to the branch tip's own tree, already
    stored, so the `merge-tree` writes nothing anywhere. That is why the Land
    cases move `main` on first.

## Not yet verified by hand

- **As root, through the built app.** The same open item as the main file's
  first one, and settled the same way. Serve the standalone build as root.
  Press Land on a chain's second link past its first's squash, with
  `landVerifyCommand` planting the link. Then compare the copy's
  `git count-objects -v` before and after.
- **A link planted inside the `merge-tree`'s probe window.** In the spawn log
  of an unplanted land on 2026-11-10, `git()`'s `rev-parse` and `config` probe
  children ran between the ask and the `merge-tree`. The `commit-tree`s ran
  with no probe before them. A link planted during that probe is not driven.
  The main file's probe-window item says how to settle it.
