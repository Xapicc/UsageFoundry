# Verification: Security and sandboxing, what Commit, Delete and Purge prove again before they write

[← Verification index](../verification.md)

## Verified

- **Commit staged and committed through a link planted at the run's slot
  after `slotState` proved it, and now refuses it, 2026-11-10.** Board task
  `bb9fb6e1`, git 2.39.5, Node 22.23.4.
  - Harness: `commitDeletePurgeRechecks.test.ts`. The slot is moved aside and
    a link to another checkout of the same repository is left in its place.
    That checkout is inside the mount, outside the store, on a branch of its
    own and with a change already staged. The link is planted from a wrapped
    `spawn` as a named git child exits.
  - Without the fix, planted as the second of `slotState`'s side-by-side
    status and `MERGE_HEAD` reads exited: `add -A` and `commit` ran in the
    other checkout, and its branch moved. `commitPending` answered "Committed
    1 path to uf/commit-at-read". Planted as `add -A` exited: `commit` ran in
    the other checkout, and its branch moved.
  - With the fix, both are refused, by name. No git child had the link or the
    other checkout as its cwd or argument after the plant, and neither branch
    moved. The second refusal says what `add -A` staged is left staged, and
    the moved-aside slot's index still held it.
  - Each of the two asks in `commitClaimedSlot`, replaced with `false` alone
    in the compiled `land.js`, failed only its own case. With both off, both
    cases failed.
  - Caveat: in-process harness, not run as root.

## Not yet verified by hand

- **Through the built app and a real press, as root.** Every result above is
  in-process. To settle it: build with `env -u
  __NEXT_PRIVATE_STANDALONE_CONFIG npm run build` and serve the standalone
  server as root over a scratch `DATA_DIR` holding a finished isolated run
  with uncommitted work. Hold its slot's `git status` with a `GIT_BIN` stub,
  swap a link in, release the stub, and compare the other checkout's branch
  before and after `POST /api/runs/<id>/land` with `action: "commit"`.
- **A link planted inside `git()`'s probe window.** That window is the
  awaited `rev-parse`, `config` and `ls-files` children between each ask and
  the write's own spawn, and a link planted there still gets through. It has
  not been driven. `deliverMovedBranch.test.ts`' `GIT_BIN` stub, holding the
  probe's `ls-files` step in the slot, is the shape that would settle it.
