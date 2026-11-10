# Verification: Security and sandboxing, what a run's own checkout gets asked while git makes or finishes it

[← Verification index](../verification.md)

Split from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which was past 20,000 bytes; the rest of what Land, Deliver and a conflict resolution prove again is there. The two entries here are about a run's own slot rather than the operator's checkout: the `worktree add` that makes it and the next start's finish of one git never finished.

## Verified

- **A run's own checkout had `reset --hard` and `worktree unlock` run
  through a link planted at its slot as `worktree add` exited, and now
  `ensureWorktree` hands `addWorktree` the same asks, 2026-11-10.** Board
  task `a0010d8d`, git 2.39.5, Node 22.23.4. `slotLinkBeforeSpawn.test.ts`'
  last describe block: the real `createRun` and run loop, with `spawn` and
  `spawnSync` wrapped to plant a link to a copy of the slot, whose `.git`
  names the same registration, as a git child exits, and to record every
  git child with the link or the copy as cwd or argument after that.
  - Without the fix, both `movedRefusal`s taken out of the compiled
    `orchestrator.js`: planted as a fresh run's `worktree add` exited, the
    probe's `rev-parse`, `config` and `ls-files` and then `reset --hard
    --no-recurse-submodules` ran in the copy, and `worktree unlock <slot>`
    ran from the repository naming the link. A continuing run's add went
    the same way, and planted as `reset --hard` exited, the unlock did.
  - With the fix: no git child reached the link or the copy, both the copy
    and the moved-aside slot still existed, the copy held only `.git` when
    planted at the add, and the run failed uncharged with "Refusing to
    finish the checkout at <slot>: …". `worktree list --porcelain` showed
    the slot on the run's branch, `locked initializing`.
  - Each taken out alone failed only its own cases: the fresh call site's
    `movedRefusal` (two), the continuing one's (one), `addWorktree`'s ask
    after the add (the two add cases) and its ask after `reset --hard` (the
    reset case). Throwing the refusal through `checkoutFailure` failed all
    three, on `rev-parse --git-common-dir` run in the link.
  - Caveat: in-process harness, one uid, not run as root. Under privilege
    separation git children run as the agent uid, so the reset could only
    have overwritten what that uid can write.

- **The next start's finish of a checkout git never finished had `reset
  --hard` and `worktree unlock` run through a link planted at its slot after
  `ensureWorktree`'s `rev-parse`, and now `finishCutOffCheckout` asks the
  slot and the root before each, 2026-11-10.** Board task `2f39aecf`, git
  2.39.5, Node 22.23.4, branch off `c00e10bd`. `slotLinkBeforeSpawn.test.ts`'
  last describe block, its two "next start's finish of the checkout" cases:
  a fresh run refused inside `addWorktree` through a link planted as its
  `worktree add` exited, the link then removed and the slot put back, which
  leaves it registered, `locked initializing` and empty; then `reopenRun`,
  with a link to a copy of the slot planted as the slot's `rev-parse
  --abbrev-ref HEAD` exits, or as the finish's `reset --hard` exits.
  - Without the fix, each new ask turned into a no-op in `orchestrator.ts`
    alone: planted at the `rev-parse`, the probe's `rev-parse`, `config` and
    `ls-files` and then `reset --hard --quiet` ran in the copy; planted at
    the reset, `worktree unlock <slot>` ran from the repository naming the
    link. Each failed only its own case.
  - With the fix: no git child reached the link or the copy, the copy held
    only `.git` when planted at the `rev-parse`, no work cycle was spawned,
    and the run failed uncharged with "Refusing to finish the checkout at
    <slot>: …", the slot still `locked initializing` on the run's branch.
  - Caveat: in-process harness, one uid, not run as root; the link's target
    is a copy of the slot, so a link to another checkout was not driven.

## Not yet verified by hand

- **As root, through the built app.** Both entries above say the same thing
  in their caveats: in-process harness, one uid, not run as root. Under
  privilege separation git children run as the agent uid, so the reset could
  only overwrite what that uid can write; that has not been measured. To settle it:
  serve the standalone build as root over a scratch `DATA_DIR`, hold a fresh
  run's `worktree add` with a `GIT_BIN` stub, swap a link to a copy of the
  slot in as it exits, release the stub, and compare the copy's `HEAD` and
  `git status` before and after.
- **A link to another checkout.** The finish entry's caveat: the link's
  target there is a copy of the slot, so a link to another checkout was not
  driven. `slotLinkBeforeSpawn.test.ts`' last describe block is the shape
  that would settle it, with the link pointing at a second registered
  worktree instead of a copy.
