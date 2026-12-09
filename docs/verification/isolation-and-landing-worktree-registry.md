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

- **No git setting makes an explicit `worktree prune` keep a hidden sibling,
  and `gc.worktreePruneExpire=never` keeps it from every gc, 2026-12-09.**
  Measured for board task `ed46c41f`, git 2.39.5, in a fresh scratch
  repository under `$TMPDIR` per case. Each case had two linked worktrees moved
  away, and the real commands were run, not `-n`. `git worktree prune -v`
  removed both entries with no setting, with `gc.worktreePruneExpire=never`
  given as `GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0`, and with it in the
  repository's own config. Only `--expire=never` on the command kept them. With
  both admin indexes dated four months back, every gc tried removed both
  entries under default settings: `git gc`, `git gc --auto` (600 loose objects,
  `gc.auto=100`, `gc.autoDetach=false`, so that it really ran) and `git
  maintenance run --task=gc`. With `never` in the environment block, none of
  them removed anything, and neither did `git gc --prune=now`. Caveat: the
  block is an escape hatch, not a boundary. A child that exports its own
  `GIT_CONFIG_COUNT=1` for another key, or passes `-c
  gc.worktreePruneExpire=now`, got both entries removed again.

- **The pinned CLI takes a `*` anywhere in a Bash deny rule, and two such rules
  refuse the prune past git's options, 2026-12-09.** CLI 2.1.319 against a
  loopback stub API (unbilled), under this container's managed settings with
  `--permission-mode bypassPermissions`. Each step was one Bash call, and its
  result was read for the CLI's "denied". A probe in the shape of
  `scripts/sandbox-probe/vault-readonly-probe.mjs` was kept out of the tree.
  `Bash(git * worktree prune:*)` refused nothing, not even `git worktree
  prune`. `Bash(git * worktree prune *)` refused only the spelling with a
  trailing argument. The set `buildArgs` now emits, `Bash(git worktree
  prune:*)`, `Bash(git * worktree prune)` and `Bash(git * worktree prune *)`
  after the two process killers, refused all twelve spellings tried, under
  `bypassPermissions` and under `acceptEdits`: bare, `-v`, `cd <repo> &&`,
  `-C <repo>`, `-C <repo> … -v`, `--git-dir=<repo>/.git`, `--git-dir
  <repo>/.git`, `-c core.x=y --no-pager -C <repo>`, `cd /tmp && git -C …`, the
  absolute path of `git`, `GIT_DIR=… git worktree prune`, and a doubled space
  before `prune`. Neither wildcard rule alone refused `GIT_DIR=…`. Still
  allowed: `git -C <repo> worktree list`, `git -C <repo> status`, `echo git
  worktree prune`, and `sh -c 'git -C <repo> worktree prune'`. Also refused,
  and this is the price: `git -C <repo> log --grep 'worktree prune'` and a
  `commit -m` whose message ends `worktree prune`. Caveat: the managed sandbox
  could not start inside this cycle's own, so these show the permission
  decision. What git did is the entry above.

- **Codex's `prefix_rule` has no wildcard to reach past `-C <dir>`,
  2026-12-09.** codex-cli 0.153.4, `codex execpolicy check -r <file> git -C /w
  worktree prune`. Against `pattern=["git", "-C", "*", "worktree", "prune"]`
  and against `pattern=["git", ["-C"], "worktree"]` it answered
  `{"matchedRules":[]}`, so a literal `*` is a word and an alternative list
  does not stand for an unknown path. The Pi gate's matcher already refuses
  `-C`, `--git-dir=`, `--git-dir <dir>`, `GIT_DIR=…` and `sh -c` spellings
  through its one rule, and `piCycle.test.ts` pins them.

## Not yet verified by hand

- **What removed slots -28 to -37's registrations before 2026-12-04.** The
  sandboxed prune of run `c96144a0` is the one measured instance (see
  `other-providers-local-pi-sessions.md`). Settle: on the host, search the
  local run transcripts from 2026-11-20 to 2026-12-04 for `worktree prune` and
  `git gc`, including `-C` spellings, and compare each hit's time with the
  first failure of a run in those slots.

- **That a spawned cycle carries the gc setting.** Pinned by `cycleGitEnv`'s
  case in `orchestrator.test.ts`, but not yet read off a live cycle. Settle:
  during a run of each provider, `tr '\0' '\n' < /proc/<cycle pid>/environ |
  grep GIT_CONFIG_` should show a `gc.worktreePruneExpire`/`never` pair in a
  block whose count matches.

- **Whether a Codex cycle's prune can drop a live sibling at all.**
  `buildCodexArgs` hands Codex's sandbox no read list, so from inside one
  every slot should read as present and a prune should drop only slots that
  are really gone. That is inferred from the code, not measured. Settle: from
  a Codex cycle under `workspace-write`, `git worktree list --porcelain` in a
  repository with live sibling slots should mark none of them `prunable`.

