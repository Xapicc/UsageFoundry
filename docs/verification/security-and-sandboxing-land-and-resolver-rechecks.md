# Verification: Security and sandboxing, what Land, Deliver and a conflict resolution prove again before they write

[← Verification index](../verification.md)

## Verified

- **Land merged into a link planted at the operator's checkout during the
  verify command, and now refuses it with no git run through it, 2026-11-09.**
  Board task `850b7bfe`, commit `7f91e1df`, git 2.39.5.
  - Harness: `landResolverRechecks.test.ts`. A verify command copies the
    repository, moves it aside and leaves a link to the copy at `run.folder`.
  - Without the fix: with `checkoutMovedRefusal` made to return null in the
    compiled `land.js`, the seeded-file `log` and the status reads ran through
    the link, and `merge --no-edit --no-overwrite-ignore` was spawned in the
    copy.
  - With the fix: the land is refused ("is no longer the folder this run
    recorded …, so nothing was merged"). No git child ran with the link or the
    copy as its cwd or argument, `main` did not move in either repository, and
    `landed_at` stayed null.
  - Caveat: in-process harness, not run as root. The command ran as the test's
    own uid, not the agent's.

- **Land asks again between its last read and the merge, 2026-11-09.** Same
  task and commit. No verify command; the link was planted from a wrapped
  `spawn`, as `mergeIntoCheckout`'s `rev-parse -q --verify MERGE_HEAD` exited.
  - Without the ask after `checkoutStateOf`, `landRecheck` passed the copy (on
    `main`, clean), and the merge was spawned in it.
  - With it, nothing ran through the link.

- **Deliver pushed with the credential from a link planted during the verify
  command or before the push, and now refuses both, 2026-11-09.** Same task and
  commit, the stand-in `git-remote-https` serving a GitHub URL.
  - Planted by the verify command: without the fix, `remote get-url` and the
    seeded-file `log` ran through the link. Then `push --no-follow-tags origin
    <sha>:refs/heads/uf/…` and `branch --set-upstream-to` were spawned in the
    copy.
  - Planted as `pushAndOpen`'s own seeded-file `log` exited (the one handed the
    SHA): without the ask beside the push, the push and the upstream write were
    spawned in the copy.
  - With the fix, the bare remote received no branch, no pull request was
    requested, and no git ran through the link after the plant.

- **A resolver was spawned in a checkout replaced after the merge, and its
  commit made through the link, 2026-11-09.** Board task `601de864`, commit
  `6c623f3c`.
  - Merge exit, link at the slot: the link was planted to a copy of the slot as
    the merge spawn in the run's own slot exited. Without the fix, the resolver
    was spawned with the link as its cwd.
  - Merge exit, link at the repository root: the resolver was spawned in the
    real slot, whose git directory now resolved into the copy.
  - Planted from the resolver's own spawn, after it wrote the branch's side:
    through a slot link, `after`'s `add` and `commit` were spawned in the copy.
    Through a root link, the copy's branch moved from `24a7f536` to `0221c2eb`.
  - With the fix: no resolver and no `run_reviews` row in the first two. In the
    last two, a failed row saying "the resolution was not committed and nothing
    was rolled back through it", no git through the link, and no branch moved.

- **Each ask is pinned by its own case, 2026-11-09.** Same commits, by
  mutating the compiled `land.js` and running the file. Removed alone, each of
  the following failed only its own case:
  - Land's ask after the command, and Land's ask before the merge.
  - Deliver's ask after the command, and Deliver's ask before the push.
  - The resolver's ask before the spawn, which failed its two cases.
  - The resolver's ask in `after`, which failed its two cases.
  - The root half of `resolutionMovedRefusal`, which failed its two cases.
  - The slot half, which failed its two cases.

  With all of them off, all eight cases failed. With none off, all eight pass,
  and `npm test` passed with 5,618 tests, 0 failing and 17 skipped.

- **A resolution's later writes went through a link planted after the
  first ask, and now each is asked again, 2026-11-10.** Board task
  `9a2648f9`, git 2.39.5, Node 22.23.4. Same harness, with the link planted
  from a wrapped `spawn` as the git before each write exited, at the run's
  slot, its repository root, or the `<slug>-resolve-<id8>` checkout made when
  the slot is gone.
  - Without the fix, as `after`'s `add` exited: through a slot link,
    `ls-files -u`, `commit` and `rev-parse HEAD` ran in the copy. Through a
    root link, the copy's branch moved. Through a temporary-checkout link,
    `worktree remove --force <link>` ran as well.
  - Without the fix, as `markerlessRefusal`'s `ls-files -u -z` exited, with a
    modify/delete conflict so a rollback followed: `merge --abort` ran in a
    slot or temporary copy, `worktree remove --force <link>` ran for the
    temporary one, and through a root link `rev-parse --verify` ran in the copy.
  - Without the fix, as `worktree add` exited: `reset --hard` and `worktree
    unlock` ran through the link, then the merge was spawned in the copy.
  - With the fix: no git child had the link or the copy as its cwd or
    argument after the plant, the copy and the moved-aside checkout both still
    existed, and no branch moved in the copy. The row or the outcome says
    which path moved and what was left.
  - Caveat: in-process harness, not run as root.

- **Each of those asks is pinned by its own case, 2026-11-10.** Same task, by
  replacing one ask at a time with null in the compiled `land.js` or
  `git.js` and running the file. Removed alone, each failed only its own
  cases: `resolveCheckout`'s asks before `prune` and before `worktree add`;
  `addWorktree`'s after the add and after `reset --hard`; `startResolution`'s
  before the merge, after it, before an unresolvable merge's abort and
  before the spawn; `after`'s at its top, after `add` and before `commit`;
  `rollBackResolution`'s; `discardCheckout`'s, which failed its rollback case
  and its after-the-commit case; and the boot cleanup's.
  - With every resolution ask off, all 24 resolution cases failed and the
    four Land and Deliver cases passed. With none off, all 28 pass.
  - The two pre-existing spawn cases, which planted as the merge exited, are
    now refused by the ask after the merge, before the conflict reads. New
    cases plant as the last read before the spawn exits, to keep that ask
    pinned.

- **Land's squash commit and Deliver's upstream went through a link
  planted after the first write, and now each is asked again, 2026-11-10.**
  Board task `277a6e88`, git 2.39.5, Node 22.23.4. Same harness, the link at
  `run.folder` to a copy of the repository, planted as the git before the
  write exited.
  - As `merge --squash` exited: without the fix, the squash's `commit` and
    `rev-parse HEAD` ran in the copy. With it, no git ran through the link,
    neither repository's `main` moved, the copy's `.git/config` matched the
    moved-aside one, and the land was refused naming the folder as possibly
    holding the half-made merge.
  - As Deliver's `push` exited: without the fix, `branch
    --set-upstream-to=origin/uf/… --end-of-options uf/…` ran in the copy.
    With it, nothing ran through the link, the copy's `.git/config` was
    unchanged, the branch was on the bare remote and the pull request was
    opened, with a warning that the upstream was not recorded.
  - A merge git refused over a file the checkout ignores, with the link
    planted as the merge exited or as its conflict read exited: with the fix,
    no `merge --abort` or other git ran through the link.
  - `landUnwind.test.ts` drives `unwind` with a folder that moves: no
    `reset --merge` of a squash that wrote, no `merge --abort` first or on the
    retry after a lock, and no `read-tree -m -u HEAD` of a fast-forward.
  - Each ask, made to answer "not moved" alone in the compiled `land.js`,
    failed only its own cases: before a refused merge's conflict read, before
    the commit, `unwind`'s first abort, its retry, its `reset --merge`,
    `undoFastForward`'s, and Deliver's before the upstream.
  - Caveat: in-process harness, not run as root.

- **Land past a squash re-proves the operator's checkout before each of
  `applyMergedTree`'s writes, 2026-11-10.** Board task `fe005b2d`, git
  2.39.5, Node 22.23.4. `landResolverRechecks.test.ts`, its describe "Land
  and a conflict resolution past a squash re-prove before each write": a run
  squash-landed into `main`, a second link of its chain committing again on
  the same branch, and `landRun` of that link with `merge`, so the land is
  measured from the squash. The link at `run.folder`, to a copy of the
  repository, is planted as `update-ref --no-deref ORIG_HEAD`, `merge -s
  ours` or `update-index -q --refresh` exits.
  - With the asks: no git ran through the link, `main` did not move in the
    copy or the moved-aside checkout, the copy's `.git/config` matched, and
    the land was refused as "neither committed nor rolled back".
  - Each of the three `hasMoved()` asks made `false` alone in the compiled
    `land.js` failed only its own case. The probe's three reads and then
    `merge -s ours`, `update-index -q --refresh` or `read-tree -m -u` were
    spawned in the copy.
  - Caveat: in-process harness, not run as root.

- **A resolution past a squash re-proves its slot before each of
  `openMergePastSquash`'s writes, 2026-11-10.** Same task, describe and
  scene, with `main` changing the line the second link changes, so
  `resolveConflicts` opens the merge past the squash in the run's slot. The
  link at the slot, to a copy of it, is planted as the git before each ask
  exits: `merge-tree --write-tree` in the repository after the slot's
  `merge -s ours`, then `update-index -q --refresh`, then `read-tree -m -u`.
  - The brief named the plant at `merge -s ours`, but the merge's own
    `rev-parse HEAD MERGE_HEAD` read follows it, and the case asserts that no
    git at all reaches the link, so each case plants just before its ask.
  - With the asks: no resolver and no `run_reviews` row, no git through the
    link, the branch unmoved in the copy, and the refusal says the merge was
    not rolled back and no git was run through it.
  - Each of the three made to answer null alone in the compiled `land.js`
    failed only its own case. The probe and then `update-index -q
    --refresh`, `read-tree -m -u` or `update-index -z --index-info` were
    spawned in the copy.
  - Caveat: in-process harness, not run as root.

- **A resolution re-proves an earlier attempt's checkout after waiting its
  turn on the repository, 2026-11-10.** Same task. A scene whose slot is
  gone, with a leftover `<slug>-resolve-<id8>` directory holding a file.
  The test holds `repoLock.withRepoAdmin` on the repository, starts
  `resolveConflicts`, and waits until `__ufRepoAdminQueue` shows the
  resolution queued behind it. Then it plants the link from inside the
  holder, at the checkout store or the repository root, and releases it.
  - With the ask: the resolution was refused with "…, so what an earlier
    resolution left there was not removed and nothing was started". No git
    child had a cwd or argument at or under the link or its copy, and the
    leftover file was still there.
  - Without it, in the compiled `land.js`, at the store: `worktree remove
    --force <store>/<leftover>` was run naming a path through the link, and
    `rmSync` deleted the leftover in the store's copy. At the root, the probe
    and the same `worktree remove --force` were spawned in the copy.
  - The harness's own record compares an argument with the link whole, so
    the store case records with a prefix of its own. It also puts the store
    back afterwards, because every scene in the file shares it.
  - Caveat: in-process harness, not run as root.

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

- **Land, Deliver and a conflict resolution ran probe steps in a link's
  target when it was planted as a write's first probe step exited, and two
  `--force` removals emptied what a link named; each write now asks before
  every child, 2026-11-13.** Board task `ad20f0a0`, git 2.39.5, Node 22.23.4.
  - Harness: `landResolverRechecks.test.ts`. `theFirstProbeStepIn` plants the
    link as the first `rev-parse … --show-cdup` spawned in a directory after a
    named child, which is the first child between the caller's last ask and the
    write. `Plant.outside` makes the target a directory outside the mount
    holding a copy of the checkout's `.git` file and a `precious.txt`.
  - Without the change (`b956f007`), 14 cases: Land's `merge` and squash
    `commit`; past a squash `update-ref ORIG_HEAD`, `merge -s ours`,
    `update-index --refresh` and `read-tree`; Deliver's `push` and `branch
    --set-upstream-to`; the resolver's `worktree prune` and past-squash
    `update-index --refresh` and `read-tree`; the boot cleanup's `merge
    --abort`; and two removals. In the twelve that are not removals the probe's
    `config` read ran in the link's target (its `ls-files` too, where the link
    was a slot or checkout), and the probe's own location watch then refused
    the write: no branch moved and no upstream was written. Its sentence replaced the door's. A push
    read "The branch could not be pushed: The filter probe … did not read …",
    and a merge that never ran read "neither committed nor rolled back … may
    hold the half-made merge".
  - The two removals, an earlier attempt's checkout in `resolveCheckout` and
    `discardCheckout`'s after a rollback, were handed the link, because
    `--force` leaves the checkout out of the probe's sites. `precious.txt` was
    gone in both. In the first the resolution went on to spawn the resolver
    with the link's path as its cwd and answered `ok`.
  - With the change each of the 14 is refused before the next child, no git
    child had the link or its target as cwd or argument after the plant, and
    `precious.txt` survived. A refused merge says nothing was merged. A refused
    removal throws, or returns, the sentence the ask before it gave.
  - Each of the 14 asks, switched off alone in the compiled `land.js`, failed
    its own case. Three also failed older cases planted ahead of the old
    synchronous ask, which `stands` now is: the leftover removal's two,
    `discardCheckout`'s two and the upstream's one. `discardCheckout`'s also
    failed the boot case, because the abort it follows was refused and the
    removal then ran.
  - Caveat: in-process harness, not run as root.

## Not yet verified by hand

- **Through the built app and a real press, as root, with the verify command
  dropped to the agent's uid.** Every result above is in-process. To settle it:
  build with `env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build`. Serve the
  standalone server as root over a scratch `DATA_DIR` holding a finished
  isolated run, with `landVerifyCommand` set to the test's `plantingCommand`
  script. Then `POST /api/runs/<id>/land`, and compare `git rev-parse main` in
  the copy and in the moved-aside checkout.
- **A link planted inside `git()`'s probe window, for the writes that still ask
  only ahead of it.** Land's, Deliver's and the resolver's listed in *Verified*
  (board task `ad20f0a0`) ask before every child. `unwind`'s `merge --abort`
  and `reset --merge`, `undoFastForward`'s `read-tree`, `rollBackResolution`'s
  `merge --abort`, `startResolution`'s own merge, its abort of a merge with
  nothing to resolve and `after`'s `add` and `commit`, and
  `openMergePastSquash`'s `merge -s ours` and `update-index --index-info`
  do not. Inferred from the code, not driven. Planting at the first probe
  step in the folder after the child before each, as the cases above do, would
  settle it.
- **Each door's `stands` between its `log` and its `ls-tree`.** Only the
  handoff's was driven there. Land, Deliver and the two cards were driven
  at the callee's first ask, and the callee's per-`ls-tree` ask is driven
  directly, so a caller's argument that held for the first ask and not the
  second would pass both. To settle it: plant the link as `seededOnBranch`'s
  `log` exits in `landResolverRechecks.test.ts`' Land and Deliver scenes, on
  a branch whose `.env` arrived after `landState`'s read, and read that no
  `ls-tree` was spawned through it and the press refused.
