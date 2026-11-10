# Verification: Security and sandboxing, what this app's own git does at a worktree slot that is a symbolic link — at admission, at setup, and after the run

[← Verification index](../verification.md)

Split out of [security-and-sandboxing-server-git-directories.md](security-and-sandboxing-server-git-directories.md) on 2026-11-09, when the entries for board tasks `e057434a` and `9e0badc3` would have taken that file past 20 KB; the entry and the open item for board task `d90a042d` were moved from there unchanged.

## Verified

- **A link planted at a worktree slot gets past admission today, and is
  skipped, refused or unlinked with the change, 2026-11-09.** Board task
  `d90a042d`, branch off `aeca455d`, git 2.39.5. Driven through the real
  `createRun` and run loop, with `spawn`/`spawnSync` wrapped to record each
  git child's cwd and an unspawnable `CLAUDE_BIN`. At `aeca455d`, a link at
  `<slug>-1` to an empty directory inside the same repository's checkout
  was handed out; `worktree add` wrote `.git` and every tracked file into
  that directory, registered at its realpath, the operator's `git status`
  read `?? empty-target/`, and the probe, `status`, `reset --hard` and two
  `rev-parse`s ran there before the first cycle's `resolveWorkspaceFolder`
  failed the run, no agent spawned. A dangling link was handed out and the
  run failed on "already exists"; a link to a plain directory was skipped,
  after one probe step ran in it. `git worktree remove --force <link>`
  deleted the checkout the link pointed at, uncommitted file included,
  which `resolveCheckout` and the boot cleanup ran on a link at
  `<slug>-resolve-<id8>`. With the change both slot links are skipped to
  `<slug>-2` with no git in them, a link planted after admission is refused
  by name with nothing written, and both resolve paths unlink the link and
  leave its target whole. `slotLeafLink.test.ts`' three cases,
  `resolveCheckout.test.ts`' last two and the census case in
  `orchestrator.test.ts` all failed against `aeca455d`'s source and pass
  with the change; drive them with `npx tsc -p tsconfig.test.json --outDir
  .test-build/<tag> && node --test
  .test-build/<tag>/lib/slotLeafLink.test.js`. Caveat: the probe that read
  the operator's status is not committed, and every link was planted from
  the test, not by a chat turn.

- **The checkout sweep removed another run's live checkout through a link
  at a settled run's slot, and skips the link with the change,
  2026-11-09.** Board task `e057434a`, branch off `c6a6e3ef`, git 2.39.5.
  Driven through the compiled `sweepCheckouts` over a scratch mount, with
  `spawn`/`spawnSync` wrapped to record each git child: a completed run
  past a 7-day horizon whose `worktree_path` `<slug>-1` was a link to
  `<slug>-3`, a clean checkout of another branch recorded on a `running`
  row. At `c6a6e3ef` the sweep ran the probe and `status --porcelain` in
  `<slug>-3`, then `worktree remove <slug>-1` in the repository, which
  exited 0 and deleted `<slug>-3` with its committed file: `removed: 1`.
  With the change no git child ran in the link or its target or was handed
  either, `removed: 0`, the target was whole and the link left.
  `retentionSweep.test.ts`' case failed against `c6a6e3ef` on the survival
  assertion and passes; the file passed 19 of 19. Caveat: the link was
  planted by the fixture, not by a chat turn, and the second `lstat` before
  the removal narrows the window to `git()`'s probe of the tree and git's
  own resolution of the path without closing it.

- **Every reader of a finished run's recorded slot ran git through a link
  planted there, and none does with the change, 2026-11-09.** Board task
  `9e0badc3`, branch off `c6a6e3ef`, git 2.39.5. Driven through the
  compiled exports with `spawn`/`spawnSync` wrapped, each over a completed
  isolated run whose `worktree_path` `<slug>-1` was a link to `<slug>-9`, a
  registered checkout of the run's own branch. At `c6a6e3ef`:
  `resolveCheckout` ran `rev-parse`, `MERGE_HEAD` and `status` through it
  and returned the link as the resolution's checkout;
  `abortInterruptedResolutions` ran `rev-parse` and `MERGE_HEAD` there;
  `landState` ran `slotState`'s three; `commitPending`, with an uncommitted
  `README.md` in `<slug>-9`, ran `add -A` and `commit` there and answered
  "Committed 1 path", the branch moved; `runDiff` listed ` M README.md`
  from it; `startReview` ran `rev-parse` through it and answered `ok`
  (its cwd is the work directory once the branch matches, read). With the
  change each ran no git child in the link or its target: Resolve was
  refused by git's "already checked out at" `<slug>-9` for its own
  checkout, Commit with "The checkout this run worked in is gone" and the
  branch unmoved, `uncommitted` came back empty, and the review started.
  `resolveCheckout.test.ts`' three new cases failed against `c6a6e3ef` and
  pass; the file passed 16 of 16. Caveat: the probe for `landState`,
  `runDiff` and `startReview` is not committed, and it checks the leaf
  only: with `.uf-worktrees` itself a link to a directory outside the mount
  holding a checkout of the branch at `<slug>-1`, `commitPending` on the
  changed build still committed there (measured, board task `f21be77c`).

- **Every reader of a finished run's slot ran git outside the mount through
  a linked store, and none does with the change, 2026-11-09.** Board task
  `f21be77c`, branch off `533e498a`, git 2.39.5. Driven through the
  compiled exports with `spawn`/`spawnSync` wrapped, over completed
  isolated runs recorded at `<mount>/.uf-worktrees/<slug>-1`, each a real
  checkout of the run's branch with one commit and an uncommitted
  `README.md`, after `.uf-worktrees` was renamed out of the mount and a
  link to it left in its place. At `533e498a`: `commitPending` ran
  `status`, `add -A` and `commit` at the far end and moved the branch;
  `resolveCheckout` ran `rev-parse`, `MERGE_HEAD` and `status` there and
  refused on its uncommitted change; `abortInterruptedResolutions` ran
  `rev-parse` and `MERGE_HEAD` through it; `landState` read its ` M
  README.md`; `runDiff` and `startReview` ran `status` there and the
  review's `rev-parse` for its cwd; `sweepCheckouts` probed and ran
  `status` in all six, and kept them only because they were dirty. With
  `isSlotDirectory` also refusing a store that is a link or resolves
  outside the mount the path names, none of the seven ran a git child at
  the far end or through the link: Commit was refused with "The checkout
  this run worked in is gone", the branch unmoved; `resolveCheckout` was
  refused by `prepareWorktreeStore`'s "it is a symlink"; `uncommitted` came
  back empty and the review started. `resolveCheckout.test.ts`' case "a
  run's own slot under a store replaced by a link out of the mount" failed
  against `533e498a`'s source with that `add -A` and `commit` in the far
  checkout, and passes; `npm test` passed whole on the branch. Caveat: the probe for the six other readers is not
  committed, the link was planted from the test, and a store swapped
  between this check and git's own resolution of the path still gets
  through, as the leaf does.

- **Purge emptied the directory a link at a run's slot pointed at, and
  Delete read its status, and both refuse with the change, 2026-11-09.**
  Board task `964bcbca`, branch off `c1f91e44`, git 2.39.5. Driven through
  the compiled `purgeBranch` and `deleteBranch` over a scratch mount, with
  `spawn`/`spawnSync` wrapped: a completed run whose registered slot
  `<slug>-1` was removed and replaced by a link to a directory outside the
  mount holding a copy of the slot's `.git` file and `precious.txt`. With
  `land.ts` as at `c1f91e44`, Purge ran the probe and `status --porcelain
  -z` in that directory, then `worktree remove --force <slot>` in the
  repository, which left it empty and answered "Could not remove its
  checkout: error: failed to delete '…-1': Not a directory", the branch
  kept; Delete, after a merge, ran the probe and `status` there and
  refused as "still holds uncommitted work". With the change both refuse
  with "is not a directory standing at that path inside a workspace
  mount", no git child ran in the link or its target or was handed either,
  and both files survived. `deleteBranch.test.ts`' two new cases failed on
  exactly those and pass; the file passed 14 of 14, its control — a slot
  deleted by hand is still purged — before and after. Caveat: the link was
  planted from the test, not by a chat turn, and the second check just
  before the removal narrows the window to `git()`'s probe and git's own
  resolution of the path without closing it.

- **The Branches page, its slot census and the storage card read through
  a link at a slot or at the store, and none does with the change,
  2026-11-09.** Board task `ef98fb69`, branch off `c1f91e44` with
  `30e8ae28` applied, git 2.39.5. Driven through the compiled
  `branchInventory`, `checkoutStores` and `storageReport` over a scratch
  mount, with `spawn`/`spawnSync` wrapped. A completed run's registered
  slot `<slug>-1` replaced by a link to a directory outside the mount
  holding a copy of its `.git` file and one untracked file: before,
  `branchInventory` ran nine git children through it and its row read
  `uncommitted: 2`, and `checkoutStores` ran four and listed the slot as 2
  uncommitted paths; after, no child, the row `uncommitted: null`
  (`heldByCheckout` still true, from the registry) and the slot listed as
  could not be read, `free` 63 either way. With `.uf-worktrees` renamed
  out of the mount and a link left in its place, over a real checkout
  holding a 1 MB file: before, `checkoutStores` ran four git children at
  the far end and returned a row, and `storageReport`'s checkouts read
  `count: 1, bytes: 1000105`; after, no child, no row, and `count: 0,
  bytes: 0`. No test was added: each is a figure on a read-only page,
  which `docs/agent/testing/the-bar.md` does not name. Caveat: the probe
  is not committed and planted every link itself, and each check precedes
  git's own resolution of the path, so a link swapped in between still
  gets through.

- **The status payload's checkout gauge walked a linked store from outside
  every mount, and reads it, and an unreadable one, as unmeasured with the
  change, 2026-11-09.** Board tasks `5a07b853` and `4686a585`, branch off
  `dce20c55`, uid 1000. Driven through the compiled `statusReport` and
  `storageReport` over a scratch mount configured through a link to it,
  with a store holding one 500-byte file. Plain: `checkoutsBytes` 500,
  `checkoutsUnmeasured` 0, the card `measured: true, count: 1, bytes: 500`.
  Store at mode 000: `checkoutsBytes` 0 and `checkoutsUnmeasured` 1, the
  card `measured: false` "this server cannot read the directory (EACCES)".
  Store moved out of the mount with a link in its place: the same two
  figures, the card's reason "a symbolic link". In
  `src/app/api/status/route.test.ts`, `Nested`'s store replaced by a link
  to a 70,000-byte tree read `checkoutsBytes` 71,000 at `dce20c55` and
  1,000 with `checkoutsUnmeasured` 1 after. The store is taken from
  `worktreeStores` rather than from the configured mount path because
  `isStoreDirectory` was false for `<link-to-mount>/.uf-worktrees` and true
  for its realpath, measured on the same fixture. Caveat: the check
  precedes the walk, so a link swapped in between still gets walked.

- **The run loop's steps in a live run's slot followed a link planted
  during its cycle, and none does with the change, 2026-11-09.** Board task
  `ff3809c8`, branch off `dce20c55`, git 2.39.5. Driven through the real
  `createRun` and run loop with a stub agent that commits in its slot and
  then replaces the slot with a link to a checkout, outside the mount, of
  another repository with the run's branch name out, one commit of its own
  on it and an empty `0444` `.bashrc` at its root; `spawn`/`spawnSync`
  wrapped to record each git child spawned while the slot was a link. At
  `dce20c55` sixteen ran: the stamp's `rev-parse`, `rev-list`, `cat-file`,
  `interpret-trailers` and `commit-tree` through the link, then
  `update-ref` at the far end, which moved that repository's branch from
  `7ae8c5ac` to `53ba7f46`, its owner's commit now carrying `UF-Run:` this
  run's id; the sweep deleted the `.bashrc`; and the handoff ran `log` and
  `status` there and published a card listing `53ba7f4 their own work`
  with a `git merge` command. Called directly over a slot already linked
  to an empty directory, `runIteration` made a twelve-entry `.claude/`
  there before its spawn and swept a planted `.bashrc` after it. With the
  change no git child ran while the slot was a link, the far branch and
  both files stood, no card was written, and each of the four steps logged
  that the checkout "is no longer a directory standing at that path inside
  a workspace mount". `slotLinkAfterCycle.test.ts`' two cases failed
  against `dce20c55`'s source and pass; drive them with `npx tsc -p
  tsconfig.test.json --outDir .test-build/<tag> && node --test
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: the per-step
  figures came from that test with its assertions turned into prints,
  which is not committed; the link was planted by the stub, not by a chat
  turn; each check precedes git's own resolution of the path; and the
  mount-point check skips only that step, so a link planted in the awaits
  between the run loop's pre-spawn check and the spawn still has the agent
  spawned through it (read in code, not driven).

- **A link planted at a run's slot while its TokenEconomizer seed waited
  its turn had `te` and the agent spawned through it, and neither is with
  the change, 2026-11-09.** Board task `2dbe18b7`, branch off `7287a96f`,
  git 2.39.5. Driven through the real `createRun` and run loop with
  TokenEconomizer on and tool pruning `auto`, its probe and catalog
  answered through their `globalThis` keys, `spawn` wrapped to answer the
  agent and `te` in-process and record each cwd, and the seed queue handed
  a head the test held: once the run's seed joined behind it, the slot was
  replaced by a link to a directory outside the mount and the head
  released. At `7287a96f`, `te --cwd <slot> --host claude status --json`
  was spawned with the link as its cwd, then the agent with
  `--permission-mode acceptEdits`, `--project-config-root <slot>` and the
  link as its cwd. With the change no child was spawned through the link,
  the target's listing was unchanged, the log said the deny list "was not
  copied into this checkout", and the run failed "Refusing to spawn this
  work cycle: the checkout at … is no longer a directory" with
  `iterations` 0. The seed's check after its queue wait, the refusal before
  `runIteration` and its refund each fail the test when removed alone
  (compiled build edited in place). `slotLinkBeforeSpawn.test.ts`; drive it
  with `npx tsc -p tsconfig.test.json --outDir .test-build/<tag> && node
  --test .test-build/<tag>/lib/slotLinkBeforeSpawn.test.js`. Caveat: the
  stub `te` answers `status` with no record, so `apply` and its own check
  are not reached; the link was planted by the test, not a chat turn; a
  Codex cycle's home wait was not driven, though the refusal comes after
  it; and each check still precedes the spawn's own resolution of the
  path, so a link planted in the few synchronous lines after the last one
  still gets through.

- **A link planted at a run's slot while the seed's `te status` ran was not
  followed by `toolprune apply`, 2026-11-10.** Board task `86e1201a`, git
  2.39.5, `bd021abd`, a test-only change. Measured with a mutation, not by
  reading: removing only the second `slotStands()` in `seedSlot` (the one
  right before `apply`, compiled build edited in place) left every case of
  `slotLinkAfterCycle`, `slotLinkBeforeSpawn` and `tokenEconomizer` passing
  (the brief's run over the three files; re-run here for
  `slotLinkBeforeSpawn`'s four), because the stub `te status` named a state
  directory with no record and the seed ended as "nothing" before the
  check. A case on that harness now
  has `te status` name a state directory under `/home/node/.tokeneconomizer`
  whose `untool_applied.json` lists `WebFetch`, answered by wrapping
  `fs.readFileSync` for that one path (the directory cannot be made from a
  test under this container's read-only home, and a test should not write
  into a real install's), and replaces the slot with a link to a directory
  outside the mount as the stub `status` child exits. With the check
  removed `te cli --cwd <slot> --host claude toolprune apply WebFetch` was
  spawned and the case failed; with it nothing is spawned after the plant,
  the target's listing is unchanged, the run fails with `iterations` 0 and
  its log says the deny list "was not copied into this checkout: the
  checkout at <slot>", which here only the second check can say, the first
  having been passed before `status` ran. Removing the first check fails the
  earlier seed case and not this one. `slotLinkBeforeSpawn.test.ts`' last
  `describe`. Caveat: the plugin is a stub, so what a real `apply` would
  write into the link's target is not observed, only that it is not spawned;
  and the record read is answered in-process, not read off a real state
  directory.

## Not yet verified by hand

- **Where a link planted between a slot's `lstat` and git's own `mkdir`
  gets its checkout written.** Board task `d90a042d`. Inferred:
  `worktree add` follows it and checks out where it points, and the first
  cycle's `resolveWorkspaceFolder` then refuses the run, as at `aeca455d`
  above. Settle with a `GIT_BIN` stub that plants the link when `worktree
  add` is spawned, then reads where the checkout went.

- **Whether a link swapped in between `isSlotDirectory` and a reader's git
  call gets through.** Board task `9e0badc3`. Inferred: yes, as at
  admission, since the `lstat` and the spawn are separate steps and
  `slotState` awaits git between them. Settle with a `GIT_BIN` stub that
  replaces the slot with a link to another checkout of the branch when the
  first `rev-parse --abbrev-ref HEAD` in it is spawned, then read where
  `commitPending`'s `add -A` ran.
