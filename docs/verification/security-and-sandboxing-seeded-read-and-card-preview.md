# Verification: Security and sandboxing, what `seededOnBranch` and the Land card's merge preview read through a link planted after their first read

[← Verification index](../verification.md)

Split from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which was past 20,000 bytes; the rest of what Land, Deliver and a conflict resolution prove again is there. The three entries here are about reads rather than writes: the seeded-file read's own chain, the Land card's merge preview and the `stands` each caller of `seededOnBranch` hands it.

## Verified

- **`seededOnBranch` listed another repository's files through a link
  planted at its repository after its `log` without the new asks, and does
  not with them, 2026-11-10.** Board task `7ab324e1`, git 2.39.5, on
  `9ac4db3e`. Driven by calling `seededOnBranch` with `repoPathFor` as its
  `stands`, over a branch carrying `.env`, with the link planted from
  inside `spawn` just after the `log` started, to another repository whose
  `main` tracks `.env`. With both asks turned into `if (false)` in the
  compiled build, or only the one before each `ls-tree`, both `ls-tree`s
  (the target and the base) were spawned through the link and the read
  returned `{ ok: true, paths: [] }`: the branch's `.env` dropped out, so
  `seededRefusal` would have passed it. With the asks it returned `ok:
  false` with no git child through the link. `slotLinkAfterCycle.test.ts`'
  describe "a link planted at a repository once seededOnBranch has read its
  log". Caveat: the function was driven directly, not through Land,
  Deliver, the Land card or the handoff, so each caller's `stands` is read
  in code and not driven; the source was not run without the change, only
  the compiled build with the asks removed.

- **The Land card's merge preview wrote objects into another repository
  through a link planted at the repository root after its last read without
  the new asks, and does not with them, 2026-11-10.** Board task
  `43a3af38`, git 2.39.5, on `c00e10bd`. Driven through `landState` on a
  finished worktree run whose target had moved on, with the link planted
  from inside `spawn` just after the fast-forward check (`merge-base
  --is-ancestor main <branch>`) started, to another repository holding both
  names, diverged. With `previewMerge`'s ask turned into `if (false)` in the
  compiled build, `git()`'s `rev-parse` and `config` probe and then
  `merge-tree --write-tree` were spawned in that repository, its loose
  object count went from 9 to 10, and the card read `{ outcome: "clean" }`
  of its branches. With the ask, no git child went through the link, the
  count stayed at 9, and the preview read `unknown` naming the moved root.
  A second case measures a chain's second link past its first's squash,
  the link pointing at a `--no-local` clone: with `previewPastSquash`'s ask
  removed, `overBase`'s three `commit-tree`s ran in the clone and its loose
  count went from 0 to 3; with it, none ran and the count stayed at 0. Each
  ask removed alone failed only its own case, and with both removed both
  failed. `slotLinkAfterCycle.test.ts`' describe "a link planted at a
  repository root once the Land card has read it". Caveat: in-process, not
  as root and not through a poll of the built app. Past a squash,
  `countPastSquash`'s `rev-list` still read through the link after the
  preview, so the card's ahead count there described the clone. No ask
  stands between `overBase`'s own children: planted instead from the spawn
  of its parentless `commit-tree` (one run, by editing the compiled test's
  matcher), the two that follow were spawned in the clone and refused there,
  their parent being in the proved repository only; the clone's loose count
  stayed at 0, and the preview read "git could not set up a merge…" rather
  than naming the moved root.

- **Each caller's `stands` for `seededOnBranch` is now held by a case of its
  own, and the callee's first ask is load-bearing for four of its five
  callers, 2026-11-13.** Board task `ab8ff82c`, git 2.39.5, on `b956f007`.
  The bug hunt behind the task had measured (2026-11-10) that replacing the
  argument at all five call sites with `() => true` left the whole suite as
  it was, including the 29 cases that fail in a sandbox without a Linux
  `better-sqlite3`.
  - Harness: `landResolverRechecks.test.ts`' last describe. A link to a copy
    of the operator's checkout is planted as a git child exits, after the
    caller's own proof and before `seededOnBranch`'s first child. For
    `landState`, as the target's `rev-parse` exits; for `landRun` and
    `pushAndOpen`, as `commitToLeave`'s read of the branch exits; for
    `seededForDeliver`, between a `landState` poll and the `deliveryState`
    handed it. The handoff plants as the `log` exits, on a branch carrying
    `.env`, because `handoffSeededRefusal` asks its own proof with nothing
    awaited before the call.
  - Without the argument: each of the five call sites turned into `() => true`
    in the compiled `land.js` or `orchestrator.js`, one at a time, failed
    exactly its own case and none of the other four. The `log` (or, for the
    handoff, the `ls-tree`) was spawned in the copy.
  - With it: no `log` or `ls-tree` ran through the link, and the caller's own
    refusal came back: `blocked` on the Land card, "Could not read which
    files ... carries" from Land and Deliver, `possible: false` on the
    Deliver card, `mergeBlocked` on the handoff card.
  - The callee's first ask: removed from the compiled `land.js`, the cases
    for `landState`, `landRun`, `deliveryState` and `deliverRun` failed, the
    `log` having run in the copy, and the handoff's passed. Across
    `landResolverRechecks.test.ts` and `slotLinkAfterCycle.test.ts` that was
    4 failures in 77. So the ask is not redundant, except for
    `handoffSeededRefusal`, which repeats its own; `seededOnBranch`'s comment
    says so.
  - Stable: 18 runs of the describe alone, six and then twelve at a time, all
    five passing every time. Planted at an exit and not at the `log`'s spawn,
    which the task's brief suggested for the Land card poll, because board
    task `fc5a11ed` measured git failing in itself in 8 of 2000 runs planted
    at the spawn, against 0 of 6000 at the exit.
  - Caveat: in-process, mutations made in the compiled build and not in the
    source, and run against these two files rather than the whole suite. For
    the four planted before the `log`, the argument is driven at the first
    ask only; a link between a caller's `log` and its `ls-tree` was driven
    for the handoff alone.

## Not yet verified by hand

- **Each door's `stands` between its `log` and its `ls-tree`.** Only the
  handoff's was driven there. Land, Deliver and the two cards were driven
  at the callee's first ask, and the callee's per-`ls-tree` ask is driven
  directly, so a caller's argument that held for the first ask and not the
  second would pass both. To settle it: plant the link as `seededOnBranch`'s
  `log` exits in `landResolverRechecks.test.ts`' Land and Deliver scenes, on
  a branch whose `.env` arrived after `landState`'s read, and read that no
  `ls-tree` was spawned through it and the press refused.
