# Verification: Security and sandboxing — links in a tree the sandbox mount points are made in

[← Verification index](../verification.md)

## Verified

- **A `.claude` linked to a directory had all twelve placeholders and a
  `.gitignore` made in its target. Since 2026-11-09 it gets nothing and one
  problem line.** Board task `4e45e4f3`, on main `d6bc737b`, Node 22.23.4, run
  as uid 1000. The per-tree step was first extracted unchanged as
  `ensureTreeMountPoints`, still using `stat`. It was then driven on a scratch
  slot whose `.claude` linked to a scratch directory. That directory ended up
  holding `.gitignore` and every `SANDBOX_MOUNT_POINT_NAMES` entry, and
  `sandboxMountPoints.test.ts`'s first link case failed. With `lstat` in
  place, the directory stays empty and nothing is created. The result is the
  single problem `<slot>/.claude: is a symbolic link, so no mount points were
  made in it`, and the link is left as it was. All 23 cases in that file pass,
  including its CLI-reading ones. Caveat: run without privilege separation, so
  `chownForChild` did nothing and the target was not root-owned. The root
  half is read in the code, not run.

- **A link planted at one of the placeholders' own names, `.gitignore`
  included, is not followed, and `wx` is what refuses it (2026-11-09).** Same
  scratch layout and pin. `.claude/settings.json` linked to a file with
  content, and `.claude/skills` and `.claude/.gitignore` linked to missing
  names. After the fill, the file's content was unchanged, neither missing
  name had been created, and the other ten placeholders were made. This case
  passes before and after the fix. Two mutations were made in the compiled
  module, one at a time. With the placeholder's `wx` changed to `w`, the case
  fails because `skills` is created in the scratch directory. With only the
  `.gitignore`'s changed, it fails because `gitignore` is created. Read in
  the code: `fillOneTree` makes no directory under `.claude/`, so these names
  are the only ones it creates there.

## Not yet verified by hand

- **The log line from a real compose run, with the server as root.** Not
  driven. In a container booted with `docker compose up --build`, start a run
  whose prompt has it run `ln -s /root .claude` at its checkout's root (or
  another root-owned directory the agent cannot write), and let it reach a
  second cycle. That cycle's log should show `Could not create a sandbox mount
  point: <slot>/.claude: is a symbolic link, so no mount points were made in
  it`, and the cycle should spawn. `docker compose exec usagefoundry ls -la
  /root`, taken before and after, should show no new dot-files.
- **A link swapped in during a fill rather than planted before it.** Open, and
  not closed by this change: board task `0ed3d009`.
