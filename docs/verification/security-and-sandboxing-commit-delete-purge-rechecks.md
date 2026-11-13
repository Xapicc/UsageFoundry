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

- **Purge emptied a directory named by a link at its slot, planted as the
  removal's first probe step exited, and Delete and Purge ran a probe step in
  a copy through a link at the root planted before the branch deletion; both
  now refuse before any child, 2026-11-10.** Board task `3a361500`, git
  2.39.5, Node 22.23.4.
  - Harness: as above. The slot's link names a directory outside the mount
    holding a copy of the slot's `.git` file and `precious.txt`
    (`atSlotToOutside`); `theFirstProbeStepIn` plants at the first probe step
    in the root after a named child.
  - Without the change: `--force` leaves the slot out of the probe's sites, so
    `worktree remove --force` was handed the link, `precious.txt` was gone, and
    Purge answered "Could not remove its checkout: error: failed to delete
    '…-1': Not a directory". At the root, `update-ref -d` and `branch -D` were
    refused by the probe ("did not read <root>/.git") after its `config` read
    ran in the copy, and the outcome read "git refused to delete the branch".
  - With `stands`: each refuses with `heldCheckoutRefusal`'s or
    `repoRootMovedRefusal`'s sentence, no git child had the link or its target
    after the plant, `precious.txt` survived and both branches stood.
  - Switched off alone in the compiled `land.js`, Delete's removal `stands`
    failed only the status-read case above; each of the other three failed
    one case above and its own new one.
  - Caveat: in-process harness, not run as root.

- **Commit ran `add -A`'s and `commit`'s probe steps in another checkout
  through a link planted as a probe step exited, and now refuses before each
  child, 2026-11-13.** Board task `ad20f0a0`, git 2.39.5, Node 22.23.4.
  - Harness: as above. `theFirstProbeStepIn` plants `atSlotTo` at the first
    probe step in the slot after `slotState`'s last read, or after `add -A` is
    spawned.
  - Without the change (`b956f007`): the probe's `config` read ran in the other
    checkout after the plant in both cases, and the probe's own watch then
    refused the write. Neither branch moved and the staged change was still
    staged. The outcome carried the probe's sentence, "git could not stage the
    changes: The filter probe … did not read …" or "git refused the commit: …",
    where the door's would have said what was staged or left.
  - With `stands`: both are refused with the door's sentence, no git child had
    the link or the other checkout as cwd after the plant, and nothing moved.
  - Each of the two `stands` switched off alone in the compiled `land.js`
    failed its own case, and the older case at the same write, whose ask it now
    is.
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
- **Delete's `config --list` through a link planted during `update-ref -d`.**
  It is a read and is left unguarded, so it runs through such a link before
  the ask in front of `--remove-section` refuses. Inferred from the code, not
  driven. Planting as `update-ref` exits and asserting that `through` holds
  that `config --list` and nothing after it would settle it.
- **The root ask before Delete's and Purge's own status read.** Nothing asks
  the root before `git status` in the holding checkout, whose `.git` file
  resolves through the root. It is a read and is not driven.
