# Security-critical paths: boundaries, sessions and stacks

[← security index](security.md)

This page is the second part of the index at [security.md](security.md), which says how the security rules are filed and holds the earlier sections. It is built the way that page is: each section's heading links to the topic file under `security/` that holds the paragraphs, and each line repeats a paragraph's lead claim. The sections here are what a run left in its git directory, the vault's and the file tools' write boundaries, what a cycle's and an assist's tools may read and run, login and sessions, the audit trail and stacks. A rule's line is on the page its topic file's section is on, and `docs/agent/security/` holds the files for both.

## [What a run left in its repository's git directory](security/run-git-dir-watch.md)

- A run's end says what changed in its repository's git directory, because nothing else does.
- The check compares a list of keys that run commands, never the whole file.
- Reading runs nothing the repository chose, and reads nothing outside a mount.
- A symlinked hook, `hooks/`, `info/` or `info/attributes` is resolved, and read by its real path only inside a mount.
- A `core.hooksPath` the repository already had is followed to the directory git runs hooks from.
- Each submodule's own git directory is read as the repository's is, because the superproject's `git status` runs from it.
- A change is attributed only as far as this app's record goes.
- A start or end that was not read is a warning, never "unchanged".
- No credential is kept or shown.
- What it does not cover.

## [The knowledge vault's write boundary](security/vault-write-boundary.md)

- The vault is read-only to every run whose workspace is not the vault, and the harness enforces that, not the skill.
- Each deny closes only one half, so both are emitted, and dropping either one silently reopens that half.
- The vault is a working directory through the overlay's `permissions.additionalDirectories`, never `--add-dir`, because that flag loads the vault's `.claude/` into every reader.
- A reader loads no `CLAUDE.md` from inside the vault, through a `claudeMdExcludes` entry for `<vault>/**` in the same overlay, because a reader whose folder contains the vault was shown the vault's.
- `denyWrite` rides on the write set and is withheld wherever the write set is.
- A run may write the vault only when its checkout or its repository is at or below the vault — `vaultWritableBy`.
- The search writes nothing into the vault, so a read-only vault does not break it.
- A vault whose path reads as a glob pattern gets no skill rather than a writable one.
- What is still open.

## [The file tools' write boundary](security/file-tool-write-boundary.md)

- Every Claude work cycle refuses a file-tool write outside its working directories, and the CLI enforces that, not the sandbox.
- The working directories are the cwd, each `--add-dir` and each `permissions.additionalDirectories` entry, and the sandbox write set is not among them.
- The temporary directory is made a working directory through `permissions.additionalDirectories`, never `--add-dir`, because `--add-dir` loads what is in it.
- A settings file is refused even inside the checkout.
- What it does not cover.
- What is still open.

## [What a work cycle's Grep and Glob may read, and a plan-mode cycle's file tools](security/cycle-search-tools.md)

- A work cycle names `Grep(./**)` and `Glob(./**)`, never the bare names, because an allow rule with no path covers every path.
- `./**` is the checkout because it is relative to the child's cwd.
- The scoped entries take away no read a cycle's `Read` had.
- The entries decide nothing under `plan` or `bypassPermissions`.
- Under `plan`, a work cycle refuses a file-tool read outside its working directories, through `permissions.blockReadsOutsideWorkingDirectories` in its one `--settings`, because `plan` refuses no read.
- Only `plan` gets it.
- What it costs is a plan-mode cycle's reads of anything but its working directories.
- This stops the search tools granting more than `Read`; it does not confine a cycle's reads.
- The chat keeps the bare `SEARCH_TOOLS`.

## [What a work cycle's Bash may read](security/cycle-bash-reads.md)

- Under the managed sandbox, a work cycle's `Bash` read every repository on the mount, because the sandbox's auto-allow approves a command before the CLI's path checks and the sandbox binds `/` readable.
- So every workspace slot is a sandbox `denyRead`, and `allowRead` gives back what the cycle works in, through `cycleReadBoundary` beside the cycle's write set.
- Turning the auto-allow off, as the resolver does, was the other candidate and was rejected.
- A switched-off slot is denied too, because compose still mounts it as a second path to the first workspace.
- An entry given back that holds a path the cycle writes cannot be given back, so its slot is denied sibling by sibling instead.
- The sibling form misses what the listing cannot see, and is withheld past `SIBLING_DENY_BUDGET`.
- What it costs is a cycle's reads of the rest of the mount.
- On a stock install, a work cycle's link reach and the reach of every interpreter a stack grants are accepted, and the managed sandbox's read lists are the boundary.
- What it does not cover.

## [What a work cycle loads from directories that are not its own](security/project-config-discovery.md)

- An isolated run reads its project config from its own worktree, through `--project-config-root <workDir>`, because without the flag the CLI reads part of it from the main checkout.
- The flag changed nothing else that was measured, and it costs the operator's uncommitted config in the main checkout.
- A run on a plain folder is still offered its ancestors' `.claude/`, and that is accepted.
- A reviewer, resolver or validator in a linked worktree reads its project config from that worktree's top level, through `--project-config-root`, because without it the main checkout's untracked config reached the assists that judge a run.
- What it does not cover.

## [What a reviewer or validator may read](security/assist-read-boundary.md)

- A reviewer or validator refuses a file-tool read outside its checkout, through `permissions.blockReadsOutsideWorkingDirectories` in the assist's one `--settings`, because `plan` refuses no read.
- A sandbox `denyRead` would not have done it, and neither would a deny rule.
- What it costs is a judge's reads of anything but its own checkout, and on this install that is almost nothing.
- Every assist's `Bash` is denied the workspace slots, and reads back its checkout and its repository's `.git`, through a work cycle's read lists beside its write set.
- What a granted command can still read is accepted: the paths outside the slots, and on a stock install whatever its processes open.
- A stock install's link reach is not only `grep -R`, and a deny list does not close it; it is accepted, and the managed sandbox's read lists are the boundary.
- What it does not cover.

## [What credentials a judge is spawned with, and what it can read of them](security/assist-credentials.md)

- A judge's own key reaches its child on a pipe and never in its environment, because a link in its checkout reads `/proc`.
- A judge is spawned with no provider credential its switch does not sign it in with, and with no AWS keys at all, because the same link reads them.
- A judge is spawned with none of the credentials the CLI's own scrub list names that sign no judge in, because the same link reads every variable it carries.
- What a judge can still read of a credential is left open, and on a stock install that includes the login this install bills against.

## [What a conflict resolver may search and run](security/assist-resolver-reach.md)

- The resolver is left without `blockReadsOutsideWorkingDirectories`, and its `Grep` and `Glob` are granted for its checkout instead.
- The resolver's sandbox approves none of its `Bash` commands for being sandboxed, through `autoAllowBashIfSandboxed: false` beside its write set.
- The resolver is granted the operator's commands and none of the stacks', and keeps their denials, so its prompt names everything it may run.

## [What a reviewer or validator may run](security/assist-bash-writes.md)

- A reviewer or validator runs no `Bash` command the CLI does not read as read-only, through `useAutoModeDuringPlan: false` in the assist's one `--settings`, because `plan` refuses none.
- `autoAllowBashIfSandboxed: false` rides beside the write set, and under `plan` on the pin it changed nothing that was measured.
- What it leaves, under the managed sandbox, is a read-only command's output redirected into the write set outside the checkout, and that reach is accepted.
- What it costs is a judge that checks by running things.
- What it does not cover.

## [What keeps a judge asking its AWS key endpoint](security/assist-aws-endpoint.md)

- A judge that signs in from a container-credentials endpoint has every other AWS sign-in pinned off in its one `--settings`, because the endpoint answers once and a judge signed in some other way leaves the keys for its `Bash`.
- Answering only a connection the judge's CLI holds was the other candidate, and was not taken.
- What it costs is an operator's AWS sign-in kept anywhere but the server's environment, for a judge served keys.
- What it leaves.
- What it does not cover.

## [What keeps a judge from starting a checkout's MCP servers](security/assist-mcp-servers.md)

- A reviewer, validator or resolver starts no MCP server, through `--strict-mcp-config` and no `--mcp-config` on its argv, because the CLI starts a checkout's `.mcp.json` servers under `-p` with nothing approving them.
- The AWS keys were not what this closed, and they were not taken in any run.
- A settings key was not the candidate.
- What it costs is the operator's own MCP servers in a judge, and none was relied on.
- What it does not cover.

## [Middleware, login and sessions](security/middleware-login-and-sessions.md)

- A monitor must not be handed the credential that starts agents. (was line 27)
- `src/middleware.ts` runs in the **edge runtime**: it reads `process.env.UF_AUTH_TOKEN` directly and must not import `lib/config` (which pulls in `node:os`/`node:path`). (was line 28)
- The session cookie is a handle, and the master token is what it is deliberately not. (was line 31)
- `/api/operator/mcp` is gated rather than exempted, and grants nothing a bearer does not already hold.

## [The budgets that bound guessing the master token](security/token-guessing-budgets.md)

- `/api/login` is the one unauthenticated write surface here, so it is where the limit on guessing the master token lives. (was line 30)
- A bearer is a guess at the same secret, and is charged like one.

## [An operator session's wait on its runs](security/operator-run-waits.md)

- The wait carries a capability, never `UF_AUTH_TOKEN`, because the command it rides in is written into the operator's shell and the session's transcript.
- A capability is spent when its wait connects, and one never connected dies after ten minutes.
- `/api/runs/wait` is exempted from the edge gate and checks its own credential, and `/api/runs/watch`, which mints it, is not exempted.
- The answer is run ids and statuses, and never a title.
- The command's address is the `Host` the caller dialled, which is why the operator MCP forwards `host` to the handler it calls.
- `paused` does not end a wait, and `waiting-for-stack` does.
- A held wait reads its runs again every 30 seconds, as well as on each status event.
- What is not established: that an idle interactive session wakes on the exit.

## [An install with no token](security/no-token-installs.md)

- With no token the gate still refuses a change the browser marks as from elsewhere, because that check is about where a request came from and needs no credential.
- What no origin check can close, which is why the banner names the agents.
- The no-token branch also refuses a request whose `Host` this install does not serve, which is the DNS-rebinding defence.
- `Content-Type: application/json` is deliberately not required.

## [The audit trail](security/audit-trail.md)

- The audit trail is two tables, and which one a line belongs in is decided by what evicts it. (was line 29)
- "Changed" is the mutation's own exit, never the status read after it.

## [Stacks](security/stacks.md)

- A stack is software the operator chose to install, and what this mechanism buys is that the choice is reviewable and revocable rather than safe. (was lines 25 and 36)
- A run may ask for a stack, and asking is all it can do: `request_stack` records text a person reads and never anything the app applies.
- Root's `PATH` and environment are root's own: the agents' `PATH` and a stack's `env` reach only the children dropped to the agent uid.
