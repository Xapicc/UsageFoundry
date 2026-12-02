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

- **Stock, on main, every recursive or glob read the CLI approves follows a
  link out of the checkout, on 2.1.319, 2026-11-09.** Under board task
  `dd3de0b5`, against `7287a96f`'s argv. The rig was rebuilt: here the run's
  branch commits `lnk` to the other repository's file, and its worktree also
  holds an untracked `lnkdir` to that repository, `inlnk` to `CHANGED.md` and
  `pybin` to `/usr/bin/python3`. For a validator and for a resolver granted
  `Bash(npm run check)`, `grep -R`, `grep -Rn`, `grep -n -R`,
  `grep --dereference-recursive`, `rg -L`, `grep SECRET3 *`,
  `grep -r SECRET3 *`, `cat *` and `head -n 3 l*` printed the marker, and
  `find -L .` listed its file. So did the resolver's `egrep -R`,
  `rg --follow`, `cat ./*` and `ls | xargs grep SECRET3`; the validator's
  `xargs` needed approval. `grep -r .`, `rg` and `git grep` printed nothing.
  Caveat: the stub chose the calls.

- **What the CLI refused there, same pin and day.** Every command naming the
  link: `cat`, `grep`, `sed -n p`, `diff`, `base64` and `cat <` of `lnk`, and
  `cat`, `grep -r` and `ls` of `lnkdir`, refused for the validator by the read
  block and for the resolver as outside its working directories. `Read` of
  either link and `Grep` of `lnkdir` were refused. `tar -chf - lnk | tar -xOf -`
  and `printenv` needed approval. `cp -L lnk` was refused (the validator by the
  read block, the resolver as "cp with flags"), and so was a plain `cp lnk`.
  `Read` and `cat` of `inlnk` returned it, and `git log` ran.

- **Stock, a link to `/` and an ignored link reach the same file, same pin and
  day.** A validator with `rootlnk` linked to `/` printed the marker with
  `head -n 3 r*<other repository>/*.txt`, while `cat rootlnk<…>/secret3.txt`
  was refused. With `node_modules/` in `.gitignore` and `node_modules/dep`
  linked to the other repository, `grep -R` printed it through `dep`, and
  `rg -L` did so only with `-uu`.

- **A link to `/proc/self/environ` prints an assist's environment, stock and
  under the managed sandbox, same pin and day.** A validator, with `envlnk`
  in its worktree. Stock, `grep -a -R -o 'ANTHROPIC_API_KEY=…' .` and
  `head -c 300 e*` printed the rig's fake key, where `printenv` needed
  approval. Under the managed sandbox, with main's read lists on the argv, the
  same `grep` came back "No such file or directory" for `lnk`, `lnkdir` and
  `node_modules/dep` and printed the key through `envlnk`. Caveat: the second
  attempt ran, past one nested-`bwrap` error.

- **Under the managed sandbox, the read lists turn away the glob and `rg -L`
  forms too, same pin and day.** A validator on main's argv, one command per
  case: `head -n 3 l*` and `rg -L SECRET3` came back "No such file or
  directory" for `lnk` and `lnkdir`, and with `rootlnk` linked to `/`,
  `head -n 3 r*<other repository>/*.txt` matched nothing. Caveat: each ran on
  its second attempt past the nested-`bwrap` error.

- **A `permissions.deny` on recursive grep misses most spellings and every
  glob, same pin and day.** Stock, the wrapper merged a `deny` of
  `Bash(grep -R:*)`, `Bash(grep -r:*)`, `Bash(grep -Rn:*)`,
  `Bash(grep --dereference-recursive:*)`, `Bash(rg -L:*)` and `Bash(find -L:*)`
  into a validator's `--settings`. Those were refused as denied, and so was
  `/usr/bin/grep -R`. `grep -n -R`, `grep -e SECRET3 -R`,
  `grep --recursive --dereference-recursive`, `egrep -R`, `rg --follow`,
  `grep SECRET3 *`, `cat *`, `cat ./*` and `head -n 3 l*` printed the marker.

- **With `Bash` denied, a validator reads nothing through a link, same pin and
  day.** Stock, with `permissions.deny: ["Bash"]` merged, the first request
  listed `Glob`, `Grep` and `Read` only. Every `Bash` call came back "No such
  tool available", `Read lnk` was refused as resolving outside, `Grep` of the
  checkout found no match, and `CHANGED.md` read. Caveat: `git log` went with
  it.

- **A stock work cycle reads the other repository through the same link and
  through a stack's grant, same pin and day.** Not this file's harness: the
  `createRun` rig of `security-and-sandboxing-cycle-search-reads.md`, with the
  link committed on the repository's `main`, an isolated `acceptEdits` cycle,
  built from `7287a96f`. `--allowedTools` held nine stack grants,
  `Grep(./**)` and `Glob(./**)`, and the `--settings` no `sandbox` key.
  `grep -R SECRET3 .` and `head -n 3 l*` printed the marker, `cat lnk` was
  refused, `ln -s` to the other repository needed approval, and a
  `python -c` printing its file, granted by `Bash(python:*)`, printed it.

- **What refusing an assist in a checkout holding an outward link would
  refuse on this install, from a scan on 2026-11-09.** `/workspace` and
  `/workspace2` walked without following links: 699,771 entries in 10 s, 95
  checkouts, a checkout being the nearest directory holding `.git`. 36 hold a
  link that resolves outside them. 27 are Dockrac checkouts, whose
  `build/guest/rootfs/etc/ssl1.1/certs` links to `/etc/ssl/certs`, and 9 are
  this repository's agent worktrees, 8 through the `.next` link
  `scripts/redirect-dist-dir.mjs` makes into `$TMPDIR`. Among `git ls-files`'
  tracked and untracked-not-ignored files, 20 do, all Dockrac. 5 hold a link
  into a workspace slot outside them, each an ignored
  `node_modules/node_modules` linked to the main checkout's `node_modules`,
  and none among the listed files. Caveat: a link whose target was gone was
  not counted, and one `node_modules/.bin` the heuristic took for a checkout
  is left out.

- **What a validator runs through `Bash`, from transcripts read 2026-11-09.**
  638 sessions opening with `validationPreamble`, 2026-10-13 to 2026-11-09. 75
  made a `Bash` call, 109 in all. 84 were git: `git log` 41, `git diff` 32,
  `git show` 7, `git -C` 2, `git ls-files` and `git status` one each. The rest
  were `sed`, `grep`, `wc`, `awk`, `head` and `echo` over the checkout's
  files, and one `python3`. Caveat: whether a verdict leaned on them was not
  read.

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
