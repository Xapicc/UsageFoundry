# Security-critical paths

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing anything touching auth, path containment, spawn argv, or a credential.**

Each paragraph now lives in the topic file its heading links to: find the rule by its claim below, or on the second page named at the end, and open that one file. A line number cited elsewhere as `docs/agent/security.md:N` counts lines of this file before it was split on 2026-09-27; each entry ends with the line its paragraph started on at the split, and a citation older than that may be off by a few lines.

## [Path containment, spawn argv and permission modes](security/path-containment-and-spawn-argv.md)

- `resolveInMount()` (`workspaceFolder.ts`) checks containment on the lexically resolved path **before** touching the filesystem, then **again** after `realpathSync` — a symlink inside the root can still… (was line 11)
- Containment stays **per mount**, while collision detection is deliberately **cross-mount**: `conflictKey`/`overlaps` see two mounts onto one directory as one folder. (was line 12)
- Worktrees live at `<mountRoot>/.uf-worktrees/<repo>-<slot>` so the unmodified `resolveInMount` validates the agent's cwd. (was line 13)
- The folder and repository root a run recorded are proved again by every reader that runs git or a child there after creation, not only the slot.
- A repository at the mount root is isolated only while its own ignore rules keep the store out, and this app's git never climbs out of a slot.
- A repository nested below a mount root that is itself a repository is isolated only while the outer repository's own ignore rules keep the store out.
- The agent is spawned with an argument array and `stdio: ["ignore", "pipe", "pipe"]`, **never a shell**, so prompt metacharacters are inert. (was line 14)
- A review block's verify command is argv and never a shell, and only a person saves one.
- `gitArgs` also passes `safe.directory=*`, and the image sets it system-wide for the agent's own git. (was line 15)
- `permissionMode` is narrowed against the four literals in `POST /api/runs` before it reaches `--permission-mode`. (was line 17)
- `bypassPermissions` is offered in the new-run form with a warning; the default stays `acceptEdits`. (was line 35)

## [What seeding a fresh checkout may write, and through what](security/worktree-seeding.md)

- The slot and the repository root are proved again after the checkout and before the seed, with no `await` between those proofs and the copy.
- Inside `addWorktree`, and in `finishCutOffCheckout` on the next start, the same two are asked before `reset --hard` and before `worktree unlock`.
- A reused slot is asked the same two immediately before its `checkout` or `checkout -b`.
- The seed never writes through a symbolic link in the checkout, at the file or at any directory above it.
- The seed never reads through a symbolic link in the repository, at any directory above the file.
- A seed file is created exclusively and re-owned through the descriptor that created it.
- A directory the seed makes is handed to the agent uid through a descriptor, and one already there is left alone.
- A seed file the seed leaves out is named, and the checkout's own line never calls it unmatched.
- What is still open.

## [What the run loop asks again immediately before a cycle's spawn](security/pre-spawn-rechecks.md)

- A cycle's folder and repository root are proved again with no `await` between the proof and `runIteration`, for every run, isolated or not.
- These refusals are below the increment and the clears, so each refunds before it throws.
- A stop is asked first, so a run the operator stopped in the wait ends `stopped`, not `failed` as a containment refusal.
- What it does not close: the synchronous stretch after the check.

## [What this app's own git runs from a repository a work cycle wrote](security/server-git.md)

- `gitArgs` pins the signing programs and neutralises the repository's filter drivers, for the same reason it clears `core.hooksPath`.
- A conditional include is probed where the child git reads it.
- A submodule is probed where its own child git reads it, and none the probe has not read is recursed into.
- The probe and the call still read configuration separately; a fingerprint narrows the window between them and does not close it.
- A hook defined in config is switched off by name on every call that can fire one, because `core.hooksPath=/dev/null` does not reach it and git has no switch that does.
- Land's merge preview reads the blanked-driver sentence, not the exit status.
- In a reftable repository the fingerprint watches the stacks, and a ref update refuses the call it overlaps.

## [What Land, Deliver and a conflict resolution prove again before they write](security/land-and-resolver-rechecks.md)

- Land and Deliver prove the operator's checkout again after the verify command, and again where nothing awaits before the merge or the push.
- Land and Deliver ask again before every write that follows an awaited one in the operator's checkout.
- The verify command's switch of a slot a later run took over proves the slot again immediately before its `checkout`.
- The seeded-file read proves its repository again before each of its git children.
- The Land card's merge preview proves the repository root again with nothing awaited before each `merge-tree`.
- Land and a conflict resolution past a squash prove again before `overBase`'s first `commit-tree` and before the `merge-tree`.
- A conflict resolution proves its repository root and its checkout again before every git that writes in either, and before it spawns the resolver.
- A refusal rolls nothing back and removes nothing, and says what was left.
- Commit proves the run's slot again immediately before `git add -A`, and again before `git commit`.
- Delete and Purge prove the repository root again immediately before each write in it.
- These are checks and not guarantees.

## [Agent definitions](security/agent-definitions.md)

- A named agent is not a capability surface, and the absence of two columns is what enforces that — more so now that the run *is* the agent. (was line 19)
- Reading an agent definition off disk is scoped, and only the scope that needs no path is on the wire. (was line 20)

## [Process signals, the appended system prompt and commit identity](security/process-signals-and-appended-prompt.md)

- An agent cannot select processes by name to signal them. (was line 21)
- The Codex half of that denial is a file, and it holds only while root alone can change the directory Codex reads it from.
- The name `CODEX_HOME` is reached by holds only while it is a mount point or its parent is root's alone.
- …and the notice must contain no literal an agent could match on, because the notice is itself on every sibling's command line. (was line 22)
- An agent must not sign a commit with the address it was given to recognise the operator by. (was line 23)
- Nothing on a run's appended system prompt may carry a literal an agent could `pgrep -f` (was line 34)
- The run's `$TMPDIR` notice is the second per-run text on the flag, and it is a figure in a path rather than a figure beside a command.

## [Child uid, child environment and credentials](security/child-uid-and-credentials.md)

- The server is root and every child it spawns is not, and that one difference is what makes three separate defences mean anything. (was line 10)
- The child environment is a denylist, and a denylist fails open — so a credential shape gets closed before this app has a use for it, not after. (was line 18)
- No Claude Code child this app spawns may list or message another session, and one variable is what enforces it.
- `UF_GITHUB_TOKEN` is scoped by host and by child, and there are three kinds of child rather than one. (was line 16)
- A work cycle can now write to this app's database, and what bounds that is the tool list rather than a file mode. (was line 33)
- The chat's capability token is compared constant-time against every live token in `subjectForCapability`, rather than looked up by key: a `Map.get` on a secret leaks its prefix through timing. (was line 32)

## [Sandbox mount points and links](security/sandbox-mount-point-links.md)

- A `.claude` that is a link is reported and never followed, and what decides it is the open of `.claude`, not a check before it.
- Every create and every chown in the fill goes through a descriptor, and no step resolves a path again after the open (board task `0ed3d009`).
- A link at one of the placeholders' own names reads as "already there" because of `O_EXCL`.

## [TokenEconomizer: what its hooks can reach and what nobody meters](security/token-economizer.md)

- The code is root-owned and the state is not, and both facts are deliberate.
- Environment pins stop config overrides and stop nothing else.
- Tool pruning writes into a checkout, and this app copies it across them.
- Its side calls are invisible to every meter.
- Codex and local runs get nothing.

## [What a dropped child runs by name](security/child-path-lookups.md)

- What a dropped child is spawned as is decided on root's `PATH`, never on its own.
- The boot's own dropped helpers keep the same rule.
- What the chat and block child runs by name once started is decided on root's `PATH` too.

## [What the chat child loads from files a work cycle writes](security/chat-child-config-files.md)

- The chat child's `HOME` is its own, because the agents' is every work cycle's to write.
- Every variable naming a path in the agents' `HOME` leaves with it, except the Claude config directory.
- A repository's `.git` may not run a command in the chat's git, as far as git lets that be said.
- The chat reads the user's settings and nobody's cwd, and runs no hooks.
- A deciding turn is read-only by the CLI's tool deny and, under a sandbox, by an empty mount write set.
- What is still open, and what would settle it.

## [Where a work cycle's settings may send its credential](security/cycle-settings-env.md)

- A work cycle loads its checkout's settings, and their `env` decides where its API requests go.
- The cycle's own `--settings` outranks every one of those files, so the endpoint variables are pinned there and project settings stay loaded.
- The pins also outrank the operator's own user-scope `env`, and a variable the server does not set is pinned to `""`, so a gateway, proxy or provider switch kept only in `~/.claude/settings.json` is lost.
- No credential is pinned, and none may be.
- An assist runs no hooks, because its checkout's hooks speak to its model.
- The `claude auth` children lead their argv with a settings flag, because a planted `$CLAUDE_CONFIG_DIR/settings.json` steers the sign-in itself.
- An assist runs no `apiKeyHelper` either, because hooks off did not stop a checkout's.
- A work cycle runs no `apiKeyHelper` either, and neither does the chat.
- A Codex work cycle does not load its checkout's `.codex/config.toml`, and that holds only while its trust write to `$CODEX_HOME/config.toml` succeeds.
- What is still open.

## The sections on the second page

The rest of this index is on a second page, [security-boundaries-and-sessions.md](security-boundaries-and-sessions.md), because this one outgrew the size every other doc keeps to: what a run left in its repository's git directory, the knowledge vault's and the file tools' write boundaries, what a work cycle's `Grep`, `Glob` and `Bash` and a reviewer's or validator's tools may read and run, what a work cycle loads from directories that are not its own, middleware, login and sessions, an operator session's wait on its runs, an install with no token, the audit trail and stacks.
