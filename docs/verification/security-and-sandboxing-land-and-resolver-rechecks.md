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
