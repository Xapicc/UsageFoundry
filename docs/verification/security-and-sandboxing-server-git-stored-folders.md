# Verification: Security and sandboxing, what this app's own git and assists do at a run's recorded folder or repository root that has become a symbolic link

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

## Not yet verified by hand

- **Whether a link swapped in between `repoPathFor` and a reader's git call
  gets through.** Board task `962b02df`. Inferred: yes, as at a slot, since
  the proof and the spawn are separate steps and `emitHandoff` awaits git
  between them. Settle with a `GIT_BIN` stub that replaces the folder with a
  link when the handoff's `status --porcelain` is spawned, then read which
  repository it ran in.
