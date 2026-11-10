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

- **Three links swapped in during a fill reached past it before 2026-11-10,
  and none does after.** Board task `0ed3d009`, on this branch's base
  `bd021abd`, Node 22.23.4, run as uid 1000. Both trees were compiled to a
  scratch directory. A script forced separation: `UF_AGENT_UID`/`UF_AGENT_GID`
  were set to its own ids, and `process.getuid` was patched to 0 for
  `privsep.ts`'s first decision. It wrapped `chownSync`, `lchownSync` and
  `fchownSync` to record the inode each call reached, then call through, and
  injected the swap. Before, a placeholder swapped for a link to a file between
  its create and its chown had the chown reach that file. A `.claude` renamed
  away after the first create, with a link left at its name, had the other
  eleven placeholders and `.gitignore` created in the link's target. A link to
  a directory planted between the `lstat` and the recursive `mkdir` had the
  `mkdir` succeed, the chown reach the target directory, and all thirteen
  created there. After, the first two left the target untouched and no chown
  reached it. The third's injection point, an `lstat` before the `mkdir`, no
  longer exists. Its successor window, between the `mkdir` and the open, is
  covered by `sandboxMountPoints.test.ts` instead. Caveat: every chown was to
  the script's own ids, so ownership never changed. The root half is read in
  the code, not run.

- **`O_DIRECTORY|O_NOFOLLOW` refuses a link with `ENOTDIR`, and a create
  through `/proc/self/fd/<fd>` follows the open directory, not its name
  (2026-11-10).** Node 22.23.4, Linux 7.2.12 (OrbStack), uid 1000, on scratch
  paths. Opened with those flags, a directory succeeded. A regular file, a link
  to a directory, a dangling link and a link to a file each failed with
  `ENOTDIR`, and a missing name failed with `ENOENT`. A plain `mkdir` over the
  link to a directory and over the dangling link failed with `EEXIST`. A
  directory was opened, one file was created through the descriptor, and the
  directory was renamed away with a link to another directory left at its
  name. A second create through the descriptor then landed in the renamed
  directory, beside the first, and the link's target stayed empty. Caveat: one
  kernel. Other kernels were not tried.

- **Which guard each `ensureTreeMountPoints` case pins, by mutation
  (2026-11-10).** Same pin. The compiled module was mutated one change at a
  time, and the file's 26 cases were run against each. A chown by path in
  place of `handOver`: the placeholder-swap case failed, and so did two others
  on the problem lines that followed. Creates by path rather than through
  `/proc/self/fd`: the `.claude`-swap case failed. `O_NOFOLLOW` dropped from
  the open of `.claude`: the planted-link case and the swap-after-`mkdir` case
  failed. `O_EXCL` dropped from `CREATE_NEW`: the case of links at
  placeholders' names failed. `O_NOFOLLOW` dropped from `CREATE_NEW` alone: all
  passed. Both dropped: that case failed. A recursive `mkdir`: all passed. No
  chown at all: the two swap cases that assert a hand-over failed. With the
  module restored, all 26 passed.

## Not yet verified by hand

- **The log line from a real compose run, with the server as root.** Not
  driven. In a container booted with `docker compose up --build`, start a run
  whose prompt has it run `ln -s /root .claude` at its checkout's root (or
  another root-owned directory the agent cannot write), and let it reach a
  second cycle. That cycle's log should show `Could not create a sandbox mount
  point: <slot>/.claude: is a symbolic link, so no mount points were made in
  it`, and the cycle should spawn. `docker compose exec usagefoundry ls -la
  /root`, taken before and after, should show no new dot-files.
- **A link swapped in during a fill, against the server as root.** The swaps
  were driven as uid 1000 only (above). To settle it, boot a container with
  `docker compose up --build` and start a run. As the agent uid, in a loop,
  delete `$CLAUDE_CONFIG_DIR/loop.md` and replace it with a link to a
  root-owned file as soon as it reappears, while the run's next cycle spawns.
  `docker compose exec usagefoundry stat -c '%U' <that file>`, taken before
  and after, should say `root` both times.
- **The window between the `mkdir` of `.claude` and its open, with a real
  directory renamed into place.** Read in the code and not driven. The open
  accepts it and re-owns it (`docs/agent/security/sandbox-mount-point-links.md`
  says why that reaches nothing outside the tree being filled).
