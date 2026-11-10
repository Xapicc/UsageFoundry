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

- **Delete and Purge deleted the branch of a repository linked in at the
  root after `repoPathFor` proved it, and now refuse it, 2026-11-10.** Board
  task `c2688346`, git 2.39.5, Node 22.23.4.
  - Harness: `commitDeletePurgeRechecks.test.ts`. The repository is moved
    aside and a link to a copy taken at that moment is left at `run.repo_root`.
    The link is planted from a wrapped `spawn` as a named git child exits.
  - Without the fix, planted as the holding checkout's status read exited:
    `worktree remove <slot>` (`--force` in Purge) ran in the copy, and the
    real slot directory was gone afterwards. Then `update-ref -d` or `branch
    -D` deleted the copy's branch, and the real repository's branch was left.
    Delete answered "Deleted uf/… and freed its checkout slot", and Purge
    "Purged uf/…".
  - Without the fix, planted as `worktree remove` exited: `update-ref -d` or
    `branch -D` ran in the copy the same way. Planted as `dropBranchConfig`'s
    `config --local --name-only --list` exited: `config --local
    --remove-section branch.uf/…` ran in the copy.
  - With the fix, each is refused by name, and no git child had the link or
    the copy as its cwd or argument after the plant. The copy's branch, or
    its `branch.<b>.merge`, still existed. A refusal after the removal says
    the checkout had already been removed and the branch was not deleted. The
    config one reports the section as left behind, after "Deleted uf/… and
    freed its checkout slot."
  - Each of the five asks (Delete's before the removal, before `update-ref`
    and before `--remove-section`; Purge's before the removal and before
    `branch -D`), made to answer "not moved" alone in the compiled `land.js`,
    failed only its own case. With all five off, all five cases failed and
    the two Commit cases passed.
  - Caveat: in-process harness, not run as root.

## Not yet verified by hand

- **Through the built app and a real press, as root.** Every result above is
  in-process. To settle it: build with `env -u
  __NEXT_PRIVATE_STANDALONE_CONFIG npm run build` and serve the standalone
  server as root over a scratch `DATA_DIR` holding a finished isolated run
  with uncommitted work. Hold its slot's `git status` with a `GIT_BIN` stub,
  swap a link in, release the stub, and compare the other checkout's branch
  before and after `POST /api/runs/<id>/land` with `action: "commit"`. The
  same with the link at the repository root and `action: "delete"` or
  `"purge"`, comparing the copy's branch, settles Delete and Purge.
- **A link planted inside `git()`'s probe window.** That window is the
  awaited `rev-parse`, `config` and `ls-files` children between each ask and
  the write's own spawn, and a link planted there still gets through. It has
  not been driven. `deliverMovedBranch.test.ts`' `GIT_BIN` stub, holding the
  probe's `ls-files` step in the slot, is the shape that would settle it.
- **Delete's `config --list` through a link planted during `update-ref -d`.**
  It is a read and is left unguarded, so it runs through such a link before
  the ask in front of `--remove-section` refuses. Inferred from the code, not
  driven. Planting as `update-ref` exits and asserting that `through` holds
  that `config --list` and nothing after it would settle it.
- **The root ask before Delete's and Purge's own status read.** Nothing asks
  the root before `git status` in the holding checkout, whose `.git` file
  resolves through the root. It is a read and is not driven.
