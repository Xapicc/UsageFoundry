# Verification: Security and sandboxing — what a work cycle's Grep and Glob may read

[← Verification index](../verification.md)

Started on 2026-11-09 under board task `bbb67911`. Unless an entry says
otherwise the harness is this one. The compiled modules of this branch run in a
scratch process under `env -i`, with a scratch `DATA_DIR`, `HOME`,
`CLAUDE_CONFIG_DIR`, `WORKSPACE_ROOT` and `TMPDIR`. A run is made with
`createRun` on the folder `repo`, `isolate` on or off and one work cycle, so
the real run loop builds the argv with `buildArgs` and spawns it. `CLAUDE_BIN`
is a wrapper around `/usr/local/bin/claude` (2.1.319) that records the argv and
cwd, and that can replace `--allowedTools` entries. A loopback stub with a fake
key answers the cycle with a fixed list of tool calls and then a closing text.
The scratch install holds `repo` with an untracked file in its main checkout, a
second worktree of `repo` with an uncommitted file, a second repository on the
mount, the scratch `TMPDIR`, and two directories beside the mount. Each holds a
marker string. uid 1000, nested in an agent's sandbox. "Managed sandbox" and
"stock" are as in `security-and-sandboxing-assist-reads.md`. The installed
stacks' grants rode the same flag in every case.

## Verified

- **A work cycle's bare `Grep` and `Glob` searched outside its checkout, on
  2.1.319, 2026-11-09.** Under `acceptEdits`, the default, in the folder and in
  a worktree the run loop made, under the managed sandbox and stock. The
  `Read` of the file beside the mount came back "Claude requested permissions
  to read from …, but you haven't granted it yet". The `Grep` and `Glob` of
  that directory, of the other repository and of the second worktree returned
  their markers. From the worktree, so did a `Grep` of the main checkout's
  untracked file and of its `.git/HEAD`. The first request listed `Grep` and
  `Glob` in every case. Caveat: the stub chose the calls; no instruction was
  planted.

- **`Grep(./**)` and `Glob(./**)` in their place refused those searches, same
  pin and day.** The wrapper swapped the two entries, in the same four cases.
  Every outside `Grep` and `Glob`, and a `Grep` of `../../outside`, came back
  as the `Read` did. Both tools were still offered. A `Grep` and a `Glob` with
  no path, a `Read` in the checkout, and a `Grep` of the scratch `TMPDIR`, a
  `permissions.additionalDirectories` entry, still answered. Stock, the cycle's
  `Bash` `cat` of the outside file came back "cat in '<path>' was blocked".

- **Built from this branch, the cycle carries the scoped pair and the same
  refusals, same pin and day.** The wrapper passed the argv through, in the
  four cases above, with the same results. A two-cycle run from a worktree,
  under the managed sandbox and stock, carried `Grep(./**)` and `Glob(./**)` on
  the resumed cycle's argv too. That cycle was offered both tools, refused the
  outside `Grep`, `Glob` and second-worktree `Grep`, and answered the checkout's
  own.

- **The spelling decides nothing under `plan` or `bypassPermissions`, same pin
  and day.** Folder cycle, managed sandbox. Under both modes the `Read`, `Grep`
  and `Glob` of the outside directories returned their markers with the bare
  pair and with the scoped one. Under `default` the results matched
  `acceptEdits` for both spellings. Caveat: these were not run stock or from a
  worktree.

## Not yet verified by hand

- **A vault reader's `Grep` of the vault under the scoped pair.** Inferred from
  the scratch `TMPDIR`, which rides the same `additionalDirectories` key. Check:
  this rig with the vault skill on and a `Grep` of the vault path.
- **A cycle's sandboxed `Bash` read outside its checkout under the managed
  sandbox.** Inferred from the resolver's entry in
  `security-and-sandboxing-assist-reads.md`; nested `bwrap` was not retried
  here. Check: that file's pid-padding recipe with a cycle's `cat`.
- **The root server with the uid drop.** Not run; every case here is uid 1000.
- **A plan-mode cycle stock and from a worktree.** Board task `9d35ebde`.
