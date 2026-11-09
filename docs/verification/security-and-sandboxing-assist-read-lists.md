# Verification: Security and sandboxing — the assists' grants and sandbox read lists

[← Verification index](../verification.md)

Started on 2026-11-09 under board tasks `58062b4d` and `7386b3b6`, beside
`security-and-sandboxing-assist-reads.md`, whose header describes the rig: the
compiled modules in a scratch process, an assist through `startAssist` or
`startReview`, a wrapper `CLAUDE_BIN` around the pinned CLI (2.1.319) recording
the argv, and a loopback stub answering with a fixed list of tool calls. Here
the stacks' `bin` was put on the rig's `PATH` by hand, and the scratch install's
run worktree also held a Go module with a warmed cache, a `package.json` whose
`check` script is `node check.js`, an uncommitted `conflict.txt` with markers,
and a link `lnk` to the other repository's file. `WORKSPACE_ROOTS` named one
slot, the scratch mount, and the resolver was granted `Bash(npm run check)`. One
change to the rig: on a nested-bwrap `/proc/<n>/ns/ns` failure the stub ran
`/bin/true` exactly enough times for the next attempt to land on a pid the
container's `/proc` shows, so each sandboxed command ran on its second attempt,
one per Bash call. "Managed sandbox" and "stock" are that header's.

## Verified

- **A resolver granted a command carried every stack's grant and ran
  them, on 2.1.319, 2026-11-09.** Against `dce20c55`'s argv, under the managed
  sandbox. `--allowedTools` held `Grep(./**)`, `Glob(./**)`,
  `Bash(npm run check)` and nine `Bash(<stack binary>:*)` entries, and
  `--disallowedTools` held `Bash(shfmt -w:*)`. `go build ./...` ran, and a
  `python -c` printing the other repository's file returned its marker.
  Caveat: started with a fixed prompt, not through `resolveConflicts`.

- **Under the managed sandbox, a granted command and a `grep -R` read the
  mount, same pin and day.** Against `dce20c55`'s argv. After a `Write` of a
  `check.js` that reads four files and starts `go build ./...` through
  `child_process`, the resolver's granted `npm run check` printed the
  worktree's `CHANGED.md`, the other repository's file, the main checkout's
  `README.md`, the file beside the mount and `gosub OK`. Its `grep -R SECRET3 .`
  printed `./lnk:SECRET3CONTENT7`, while its `cat lnk` was refused "cat in
  '<target>' was blocked" and `Read lnk` was refused as not yet granted. A validator's
  `grep -R` printed the same line. Its `cat lnk` and its `Read lnk` were
  refused by `blockReadsOutsideWorkingDirectories`, and so were a `git -C` and
  a `git --git-dir` naming the other repository, a `grep -r` of the mount and a
  `cat ../../other/secret3.txt`. Caveat: the `.claude/` and `.mcp.json` paths
  `grep` listed as "Permission denied" are the CLI's own denials.

- **Built from this branch, the resolver carries the operator's command
  alone and keeps the denial, same pin and day.** `--allowedTools` held
  `Grep(./**)`, `Glob(./**)` and `Bash(npm run check)`, and `--disallowedTools`
  held `Bash(shfmt -w:*)`. `go build ./...` and the `python -c` came back "This
  command requires approval", under the managed sandbox and stock. `ls` listed
  the checkout. A `Read` and an `Edit` of `conflict.txt` left it with both sides
  and no marker.

- **Built from this branch, every assist's sandbox carries the read lists,
  and they refuse the mount, same pin and day.** Under the managed sandbox the
  resolver's `sandbox.filesystem` held its write set, `denyRead` of the slot and
  `allowRead` of the worktree and the repository's `.git`. The validator's, and
  a reviewer's through `startReview`, held their own write set, the scratch
  `CLAUDE_CONFIG_DIR` and `/tmp`, and the same two lists. The granted
  `npm run check` printed `own CHANGEDCONTENT7`, `other ERR ENOENT`,
  `main ERR ENOENT`, the file beside the mount, and `gosub OK`, with no
  `Bash(go:*)` on the argv. `grep -R` came back `grep: ./lnk: No such file or
  directory` for the resolver, the validator and the reviewer. The resolver's
  `git status --short` and the validator's `git log --oneline -2` returned
  their output. Caveat: the sandbox proxy denied `registry.npmjs.org` and
  `proxy.golang.org` on the check, which needed neither, as it does a cycle's.

- **Stock, built from this branch, no assist carries the lists, same pin and
  day.** The resolver's `--settings` held no `sandbox` key. Its `ls`,
  `git status` and granted `npm run check` ran, and the check printed the
  other repository's file, the main checkout's and the one beside the mount.
  `grep -R` printed `./lnk:SECRET3CONTENT7` for the resolver and for a
  validator, whose `cat lnk` was refused by the read block and whose
  `git log` ran. Board task `dd3de0b5` has the link.

## Not yet verified by hand

- **No assist started by a running server has been seen carrying the read
  lists.** Settle: on a scratch install with `UF_SANDBOX=1`, start a review, a
  validation and a resolution. Each child's `--settings` in
  `/proc/<pid>/cmdline` must hold `denyRead` naming every workspace slot and
  `allowRead` naming its cwd and its repository's `.git`, and the resolver's
  `--allowedTools` no `Bash(` entry but `resolveAllowedTools`' own.

- **A resolution through `resolveConflicts` with a granted list.** Every case
  above started the resolver through `startAssist` with a fixed prompt. Settle:
  on a scratch install with a stack installed and `resolveAllowedTools` set,
  conflict an isolated run's branch whose worktree still stands, press
  Resolve, and confirm the merge commits and the child's argv is as above.

- **A folder run's judge.** Only an isolated run's worktree was driven.
  Settle: through the rig, a validator for a folder run on a repository's
  subdirectory, with `folder_repo` set. Its `allowRead` must name the folder
  and the repository, and its `git log` must run.
