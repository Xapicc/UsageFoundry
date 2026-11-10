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

## Not yet verified by hand

- **Through the built app and a real press, as root, with the verify command
  dropped to the agent's uid.** Every result above is in-process. To settle it:
  build with `env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build`. Serve the
  standalone server as root over a scratch `DATA_DIR` holding a finished
  isolated run, with `landVerifyCommand` set to the test's `plantingCommand`
  script. Then `POST /api/runs/<id>/land`, and compare `git rev-parse main` in
  the copy and in the moved-aside checkout.
- **A link planted inside `git()`'s probe window.** That window is the
  awaited `rev-parse`, `config` and `ls-files` children between each ask and the
  write's own spawn. The docs say a link planted there still gets through, and
  that has not been driven. `deliverMovedBranch.test.ts`' `GIT_BIN` stub, holding
  the probe's `ls-files` step in the folder, is the shape that would settle it.
- **The ask before removing an earlier resolution's leftover checkout.**
  It follows the `withRepoAdmin` queue wait, and no git exits inside that
  wait, so the harness cannot plant there; removed alone, no case failed.
  To settle it: hold the queue with `repoLock.withRepoAdmin` from the test,
  plant the link at the store from inside that holder, then release it.
- **`openMergePastSquash`'s asks.** The harness has no chain squashed into
  its target, so none of its writes ran. A scene that lands a chain with the
  `squash` strategy and then conflicts it, with the link planted as `merge -s
  ours` exits, would settle it.
- **`applyMergedTree`'s asks.** Making each answer "not moved" alone failed
  no case, because no scene lands past a squash. The scene that would settle
  it lands a chain with the `squash` strategy, commits on the branch again,
  and plants the link as `update-ref ORIG_HEAD` exits.
- **Each door's `stands` for `seededOnBranch`.** Land, Deliver, the Land
  card and the handoff each pass one, read in code and held by the type; the
  test drives the function with `repoPathFor` as its `stands`, and no door
  was driven with a link planted after its `log`. To settle it: in
  `landResolverRechecks.test.ts`' Land and Deliver scenes, plant the link
  at the operator's checkout from the spawn of `seededOnBranch`'s `log`,
  and read that no `ls-tree` was spawned through it and the press refused.
