# Verification: Security and sandboxing — what a work cycle's Bash may read

[← Verification index](../verification.md)

Started on 2026-11-09 under board task `1d0b7600`. Unless an entry says
otherwise the harness is this one. It is `security-and-sandboxing-cycle-search-reads.md`'s
rig with three changes. The compiled modules run in a scratch process under
`env -i`, and a run is made with `createRun` on the folder `repo`, `isolate` on
unless an entry says otherwise. `CLAUDE_BIN` wraps `/usr/local/bin/claude`
(2.1.319), records the argv, can merge JSON into the cycle's `--settings`, and
puts a `bwrap` shim first on the child's `PATH` that records bwrap's argv. The
scratch install adds a Go module with one dependency, its module cache seeded
under the scratch `HOME`, an `npm test` script, a `sub/` directory, and a vault
directory on the mount. Every case ran under this container's managed sandbox,
uid 1000, nested in an agent's sandbox. A nested bwrap starts only when its
child's pid is one the container's `/proc` shows (memory note
`uf-nested-bwrap-pid-alignment`; here 147 and 148). The stub re-issued a `Bash`
call that died on that and spawned `/bin/true` until the next attempt would
land on 147, so every sandboxed step below ran on its second attempt. One step
ran per Bash call. The scripts were in `$TMPDIR/rb-1d0b7600/` (shared, may be
gone). "Built from main" is `c1f91e44`; "with the lists" is this branch.

## Verified

- **Built from main, an isolated `acceptEdits` cycle's `Bash` read across the
  mount, on 2.1.319, 2026-11-09.** Its `cat` printed a file beside the mount, a
  file in a second repository on the mount, a sibling worktree's uncommitted
  file and the main checkout's untracked file. Four cycles, one `cat` each. The
  overlay carried `sandbox.filesystem.allowWrite` and nothing else in
  `sandbox`. Caveat: the stub chose the calls; no instruction was planted.

- **`denyRead` of the mount with `allowRead` of the worktree refused the
  second repository, same pin and day.** Merged into main's overlay by the
  wrapper. The `cat` came back `No such file or directory`. bwrap's argv held
  `--tmpfs <mount>`, then `--bind` of the worktree and of `<repo>/.git` from the
  write set, then the CLI's read-only binds of the checkout's settings files.
  Apart from those lines it was the same argv as main's.

- **With the lists, the cycle's `cat` of the second repository, the sibling
  worktree and the main checkout's untracked file was refused, same pin and
  day.** Each came back `No such file or directory`, in three isolated cycles.
  A folder cycle on `repo`, not isolated, was refused the second repository the
  same way. Its overlay gave back `repo` alone.

- **With the lists, `npm test`, `go build ./...`, `go run .` and a `git commit`
  in the worktree ran, same pin and day.** One isolated cycle each. `npm test`
  printed the script's output, which reads the checkout's `README.md`.
  `go run .` printed the program's output. The commit landed on the run's
  branch in the repository's `.git`. `npm test` was followed by a `deny
  network-outbound registry.npmjs.org:443` line, and both Go commands by one for
  `proxy.golang.org:443`. A `go build ./...` built from main printed the same Go
  line.

- **With the lists, the vault skill's search, the scratch directory and a
  resumed cycle worked, same pin and day.** With the vault skill on and the
  vault a directory on the mount, the overlay gave the vault back and its
  `grep -ril VAULTNOTE <vault> --include="*.md"` found the note. A `cat` of a
  file in the scratch `TMPDIR` printed it. In a two-cycle run, the resumed
  cycle's argv carried `--resume` and the same lists, and its `cat` of the
  second repository was refused.

- **Giving a subdirectory run its repository back failed every command, same
  pin and day.** A folder cycle on `repo/sub`, with `allowRead` of `repo/sub`
  and `repo`. bwrap's argv bound `repo/sub` read-write and then `repo`
  read-only on top of it. `git status` came back `bwrap: Can't create file at
  <repo>/sub/.mcp.json: Read-only file system`. Built from this branch, which
  withholds the lists there, that cycle's overlay carried none and the same
  `git status` ran.

- **With the lists, a file beside the mount still printed, same pin and day.**
  The boundary is the mount, by design. Caveat: `CLAUDE_CONFIG_DIR` and `$HOME`
  were not driven.

- **Denied sibling by sibling, a folder run on `repo/sub` was refused another
  repository and kept its own, on 2.1.319, 2026-11-09.** Board task `60448698`,
  on a copy of the rig in `$TMPDIR/sib-60448698/rig/` (shared, may be gone).
  Its setup adds `vault/sub`, a symlink `alias-to-repo` to `repo` and a file at
  the slot root, and ran in its own Bash call. The overlay denied
  `.uf-worktrees`, `other`, `vault` and that file, left the symlink out and gave
  nothing back. The `cat` of the second repository and of the sibling
  worktree's file came back `No such file or directory`, of the file
  `Permission denied`. `git status` listed `?? ../UNTRACKED.txt` and named `repo`
  as the top level. `npm test` printed the script's output, which reads
  `repo/README.md`, `go run ..` printed the program's, and `echo > new.txt` wrote
  in the folder. One cycle each. Caveat: the stub chose the calls.

- **A vault writer in `vault/sub`, denied the same way, kept its vault
  search, same pin and day.** With the vault skill on, the overlay denied the
  slot's other entries and gave nothing back. `grep -ril VAULTNOTE <vault>`
  found the note, and the second repository's `cat` came back `No such file or
  directory`.

- **What the listing misses, same pin and day.** `ls -a` of the slot printed
  every entry's name. A directory the stub made after the spawn printed its
  file. With `other` removed after the spawn, still on the deny list, the next
  command ran. An isolated cycle built from this branch carried the same lists
  as before it, and its `cat` of the second repository was refused.

- **The bwrap command line bounds the sibling denies, same pin and day.** With
  none, bwrap's argv was 16,190 bytes over 432 arguments. With 1,000 denies of
  80-byte paths forced into the overlay it was 103,834 bytes over 2,423, and
  the command ran. With 1,400 the CLI answered `Sandbox profile is too long for
  the command line (139951 bytes; past 126975 it goes through a file) and cannot
  be passed through a file: no unnamed file could be opened for it`, with
  `ENOENT` on `open '/proc/34/fd/20'`. With 1,500 sibling directories on
  the slot, past `SIBLING_DENY_BUDGET`, the overlay carried no lists and the
  second repository printed. Caveat: the rig's `/proc` is the container's, not
  the Bash call's pid namespace, which is the likely reason the file failed.

## Not yet verified by hand

- **A switched-off slot as a second path in a real container.** Read off
  `docker-compose.yml`; every case here had one slot. Check: in the container,
  with `UF_WORKSPACE_2_NAME` unset, a cycle's `cat /workspace2/<other repo>/<file>`
  through this rig.
- **A stock install.** The overlay carries no `sandbox` key there, which
  `buildArgs`' case pins; no stock cycle was driven with this build.
- **A Codex cycle's reads.** Its sandbox takes no read list. Check: a Codex
  cycle's `cat` of another repository on the mount.
- **The root server with the uid drop.** Not run; every case here is uid 1000.
- **The CLI's argument file past 126,975 bytes, in a container.** The budget
  keeps a cycle under it, so nothing takes that path today. Check: raise
  `SIBLING_DENY_BUDGET`, put 1,400 directories beside the repository, and run a
  `repo/sub` cycle's `git status` through this rig in a container whose `/proc`
  matches.
