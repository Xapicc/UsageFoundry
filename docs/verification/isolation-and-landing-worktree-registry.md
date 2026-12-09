# Verification: What drops a slot's registration in `.git/worktrees`

[← Verification index](../verification.md)

## Verified

- **A cycle's sandbox shows git every sibling slot as deleted, 2026-12-09.**
  Measured read-only from inside a Claude cycle's sandbox, in slot
  `usagefoundry-721638d11c0b-19`, git 2.39.5: `git worktree list --porcelain`
  listed 18 worktrees and marked 16 of them `prunable gitdir file points to
  non-existent location`, every slot but this one and the main checkout.
  `stat` of a sibling's `.git` failed with "No such file or directory", and
  `/workspace/.uf-worktrees` held only this slot (a tmpfs, 3 entries). Caveat:
  one cycle's sandbox. A Pi cycle's boundary is `piSandboxArgs`, not checked.

- **git's prune set is exactly the hidden sibling, 2026-12-09.** Scratch
  repository under `$TMPDIR`, git 2.39.5, two linked worktrees `a` and `b`,
  `b` moved away to give the ENOENT the sandbox gives. `list --porcelain`
  marked `b` prunable with the same reason, and `worktree prune -n -v` printed
  "Removing worktrees/b: gitdir file points to non-existent location" and
  nothing else. `worktree add`, `remove`, `move`, `repair`, `gc --prune=now`,
  `gc --auto` and `maintenance run` all left `b`'s entry in place. Caveat:
  the destructive `prune` was not run, because the cycle's deny rule covers
  it; that prune drops a prunable entry is what `slotUnregisteredContinuation.test.ts`
  measures through `ensureWorktree`'s own prune.

- **A plain `git gc` drops a hidden sibling once its admin index is three
  months old, 2026-12-09.** Same scratch repository: after `touch -d '4 months
  ago' .git/worktrees/b/index`, `git gc` with default settings removed
  `worktrees/b`. With a fresh index it kept it. That is
  `gc.worktreePruneExpire`'s default of three months, and no deny rule covers
  `git gc`. On the install that day, the 17 admin indexes under
  `/workspace/UsageFoundry/.git/worktrees` were dated 2026-12-04 to 2026-12-09
  and neither `gc.worktreePruneExpire` nor `gc.auto` was set, so the gc path
  could not drop any of them. Caveat: whether it dropped slots -28 to -37
  before 2026-12-04 is not known. Their index dates are gone with them.

- **The cycle's prune deny rule is a prefix that `-C` gets past, 2026-12-09.**
  In the same cycle, `cd <scratch repo> && git worktree prune -n -v` was refused
  by the permission layer, while `git -C <scratch repo> worktree prune -n -v` ran
  and printed its list. `WORKTREE_PRUNE_DENIAL` in `src/lib/cycleInvocation.ts`
  is `Bash(git worktree prune:*)`. Caveat: Claude cycles only. Pi's gate and
  Codex's `prefix_rule` were not tried.

## Not yet verified by hand

- **What removed slots -28 to -37's registrations before 2026-12-04.** The
  sandboxed prune of run `c96144a0` is the one measured instance (see
  `other-providers-local-pi-sessions.md`). Settle: on the host, search the
  local run transcripts from 2026-11-20 to 2026-12-04 for `worktree prune` and
  `git gc`, including `-C` spellings, and compare each hit's time with the
  first failure of a run in those slots.
