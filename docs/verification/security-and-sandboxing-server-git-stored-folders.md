# Verification: Security and sandboxing, what this app's own git, assists and run loop do at a run's recorded folder or repository root that has become a symbolic link

[← Verification index](../verification.md)

The slot a run worked in has its own file, [security-and-sandboxing-server-git-slots.md](security-and-sandboxing-server-git-slots.md). This one is the operator's folder and repository root, `runs.folder` and `runs.repo_root`, which are proved inside a mount once at creation and are not a slot.

## Verified

- **A link planted at a run's repository root or folder now reads as gone
  to the validator's cwd, the handoff card and the git directory baseline,
  2026-11-09.** Board task `962b02df`, branch off `c1f91e44`, git 2.39.5,
  Node 22, in unit tests over real repositories in a scratch mount, each
  link aimed at another repository in the same mount so that only the
  realpath's equality with the stored path fails. Before, each followed the
  link, measured by running the cases against the compiled build with that
  one proof taken out: the validator was handed the linked repository root
  once the slot was gone (`validationCwd.test.ts`), the handoff offered `git
  merge --no-overwrite-ignore uf/handoff-linked` over a dirty checkout
  linked to a clean clone (`deliverRun.test.ts`), and the baseline kept the
  clone's git directory (`gitDirRead.test.ts`). Now the validator is handed
  no cwd, the handoff withholds the merge as "Could not read your
  checkout's status", and the baseline throws and keeps nothing; a control
  for each still reads the unlinked path. Caveat: read from code and not
  asserted, the check then closes the task as "this run's checkout and
  folder are both gone" and the run log says why no baseline was kept; the
  review door was not driven; and `assistCwd` for a run with isolation off
  was called directly, since no door reaches it.

- **A link planted at an isolated run's repository root now refuses its
  segment, or its next work cycle, before a checkout is cut from it or its
  `.git` is in a cycle's write set, 2026-11-09.** Board task `5421c597`,
  branch off `dce20c55`, git 2.39.5, Node 22.23, in `repoRootLink.test.ts`
  through the real `createRun` and run loop over real repositories in a
  scratch mount, the `claude` child answered in-process, with this
  container's managed sandbox on. Before, measured with the same cases
  compiled against `dce20c55`'s source: a link to a clone planted while the
  run was queued had `worktree add` register the run's checkout in the clone,
  and the cycle's write set named `<repo_root>/.git`, which resolved to the
  clone's; a link planted while cycle 1 worked had cycle 2 spawned. Now the
  first is refused at segment start with nothing registered in the clone, no
  git at the root's path and no cycle, and the second at cycle 2's check,
  each with "Repository root changed underneath the run: <root>". Caveat:
  the seed-file copy was not asserted, since it reads the same proved path as
  `worktree add`; whether the CLI's sandbox resolves a link when it binds
  `<link>/.git` was not measured and is now moot; and the write set is on the
  argv only under a managed sandbox, so elsewhere only the cycle count binds.

- **A loop pass's dirt check now reads a tail's repository root that has
  become a link as a folder that could not be read, and opens no pass,
  2026-11-09.** Board task `3f3050f6`, branch off `dce20c55`, git 2.39.5,
  Node 22.23, in `loopSection.test.ts` through the real workflow engine over
  a real repository in a scratch mount: an orchestrator tail's edit left in
  the checkout, then the checkout moved aside and a link to a clean clone
  left at its path. Before, measured with the same case compiled against
  `dce20c55`'s source: `git status` ran through the link, read the clone
  clean, and pass 2's members were created over the dirty checkout. Now the
  loop fails with "Pass 2 … was not started: the folder … could not be read
  (<root> no longer resolves to itself inside its mount)" and no pass-2
  row. Caveat: the press of *Carry on*, which asks the same function through
  `loopPassDirt`, was not driven with a link.

- **A run with isolation off whose repository has become a link sends and
  records no prior-read pointer, before the guard on its `folder_repo` and
  after it, 2026-11-09.** Board task `68a1a2ec`, branch off `dce20c55`, git
  2.39.5, Node 22.23, driven once with a scratch harness, not committed
  (`repoRootLink.test.ts`'s, the `claude` child answered in-process), against
  this source and `dce20c55`'s: a run on a repository's root with isolation
  off, the repository moved aside and a link to a copy left at its path
  while the run was queued. On both the run failed at its first spawn with
  "Working directory changed underneath the run", no cycle was spawned, and
  its events held no `iteration` row and nothing naming `priorReads`; the
  guard now keeps the list from being computed at all. Caveat: the
  repository had no earlier runs, so the list was empty either way, and that
  the prompt is assembled only after the per-spawn check was read from code
  (`priorReadsNotice` in `startRun`), not seeded and read back.

## Not yet verified by hand

- **Whether a link swapped in between `repoPathFor` and a reader's git call
  gets through.** Board task `962b02df`. Inferred: yes, as at a slot, since
  the proof and the spawn are separate steps and `emitHandoff` awaits git
  between them. Settle with a `GIT_BIN` stub that replaces the folder with a
  link when the handoff's `status --porcelain` is spawned, then read which
  repository it ran in.
