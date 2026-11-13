# Verification log

[← Documentation index](README.md)

What has been exercised by hand against real transcripts, a real CLI and the
built container — and, under *Not yet verified by hand*, what has not. Each
entry is one claim: what was measured, when, against which pin, the result and
its caveat, filed in its area's file under `docs/verification/` — the table
below names it — in that file's *Verified* or *Not yet verified by hand*
section. The table carries no counts, deliberately: it used to give each file's
*Verified* and *Not yet verified* totals and a grand Total, so every entry filed
edited a cell here, and 45 of the 76 landings that conflicted between
2026-09-08 and 2026-10-08 conflicted in this file. It now changes only when a
topic file is added, split or renamed. The long-form write-ups these entries
were condensed from, including how each thing was found, are
`git show df8626c:docs/verification.md`.

**2026-11-08: winnow was removed** (the context pruner and the HTTP intake filter, `github.com/Xapicc/winnow`), and Microsoft's TokenEconomizer added in its place as an off-by-default plugin. Every *Verified* entry below that names winnow, pruning, the intake filter, the context ceiling or the composition series is dated history of code that no longer exists, kept because the measurements it records (cache costs, compaction, the `--autocompact` natural experiment) still bear on decisions; those areas' *Not yet verified by hand* lists were cut to what can still be measured. TokenEconomizer's open items are under *Knowledge and plugins* and *Container and environment*.

`npm run typecheck` plus a `docker compose up --build` smoke test is the real
verification loop. What `npm test` covers, and why each test earned its place,
is `docs/agent/testing.md`; interface defects and their classes are
[`interface-defects.md`](interface-defects.md).

Everything below typechecks and builds, and some of it is unit tested, but none
of it has been exercised the way its entry says — against a real CLI, a real
browser, a real device or a real install. This is the list to work through
before trusting this unattended. When an item gets measured, add the
measurement under *Verified* and cut the item down to what is still open.

## Where each area is filed

| Area | File |
|---|---|
| Metering and cost | [metering-and-cost.md](verification/metering-and-cost.md) |
| Metering and cost | [metering-and-cost-run-spend.md](verification/metering-and-cost-run-spend.md) — a cycle's spend, resumed sessions and the per-repository readout |
| Budgets and guards | [budgets-and-guards.md](verification/budgets-and-guards.md) |
| Run lifecycle | [run-lifecycle.md](verification/run-lifecycle.md) |
| Run lifecycle | [run-lifecycle-background-work.md](verification/run-lifecycle-background-work.md) — a work cycle's wait for background tasks, and what stopping one tells the next cycle |
| Run lifecycle | [run-lifecycle-cli-output.md](verification/run-lifecycle-cli-output.md) — what a pinned CLI's `stream-json` and OTLP carry beyond `init` and `result`, and what this app's readers make of it |
| Run lifecycle | [run-lifecycle-live-activity.md](verification/run-lifecycle-live-activity.md) — what a running cycle is inside: the open-call strip and the `/runs/live` sub-agent roster |
| Run lifecycle | [run-lifecycle-resume-and-transcripts.md](verification/run-lifecycle-resume-and-transcripts.md) — what a resume finds in the session transcript: the 30-day sweep, a transcript gone, one truncated mid-turn, a cycle the API refused, and a hand resume of an empty or ended one |
| Run lifecycle | [run-lifecycle-hooks-and-endings.md](verification/run-lifecycle-hooks-and-endings.md) — what a cycle reports about its hooks, the prompt fold on a cycle's row, the prior-read pointer and its holdout, and `runs.ending_code` |
| Run lifecycle | [run-lifecycle-refused-cycles.md](verification/run-lifecycle-refused-cycles.md) — a cycle the CLI refused to start or to resume with a sentence of its own: a startup failure on stderr or as a `result`, and a resumed deferred call whose server is gone |
| Context control | [context-control-pruning.md](verification/context-control-pruning.md) — pruning, compaction and the context ceiling (pruning and the ceiling removed 2026-11-08; compaction still live) |
| Context control | [context-control-intake-filter.md](verification/context-control-intake-filter.md) — the intake filter and its ledger (removed 2026-11-08; history only) |
| Context control | [context-control-occupancy-and-composition.md](verification/context-control-occupancy-and-composition.md) — the occupancy and composition series (composition removed 2026-11-08; occupancy still live) |
| Orchestrator chat | [orchestrator-chat.md](verification/orchestrator-chat.md) |
| Taskboard | [taskboard-board-and-tools.md](verification/taskboard-board-and-tools.md) — the board, its MCP tools and validation |
| Taskboard | [taskboard-comments.md](verification/taskboard-comments.md) — task comments and threads |
| Taskboard | [taskboard-dependencies.md](verification/taskboard-dependencies.md) — task dependencies and their drawing |
| Workflows and schedules | [workflows-and-schedules-loop-sections.md](verification/workflows-and-schedules-loop-sections.md) — a loop's repeated section: frames, marking and passes |
| Workflows and schedules | [workflows-and-schedules-loop-pick-ups.md](verification/workflows-and-schedules-loop-pick-ups.md) — picking a stopped loop up, and an in-folder tail that leaves the folder dirty |
| Workflows and schedules | [workflows-and-schedules-general.md](verification/workflows-and-schedules-general.md) — the canvas, instances, schedules, and a loop's region, link and board stop, review blocks |
| Workflows and schedules | [workflows-and-schedules-folders.md](verification/workflows-and-schedules-folders.md) — one workflow against several saved folders, and two presses of it at once |
| Concurrency and ownership | [concurrency-and-ownership.md](verification/concurrency-and-ownership.md) |
| Isolation and landing | [isolation-and-landing.md](verification/isolation-and-landing.md) |
| Isolation and landing | [isolation-and-landing-slot-context.md](verification/isolation-and-landing-slot-context.md): which `CLAUDE.md` and memory files a run in a slot loads from the directories above it |
| Isolation and landing | [isolation-and-landing-contention.md](verification/isolation-and-landing-contention.md): a land meeting another git process's lock in the operator's checkout, and the retry |
| Isolation and landing | [commit-trailers.md](verification/commit-trailers.md): the trailers a run's commits carry, and what git does with the messages they ride on |
| Git and review | [git-and-review.md](verification/git-and-review.md) |
| Git and review | [git-and-review-repository-config.md](verification/git-and-review-repository-config.md) — what a repository's own configuration, hooks and filters can make this app's git run |
| Git and review | [git-and-review-command-keys.md](verification/git-and-review-command-keys.md): which git configuration keys run a command, for the run's git-directory check |
| Agents, templates and models | [agents-templates-and-models.md](verification/agents-templates-and-models.md) |
| Other providers | [other-providers.md](verification/other-providers.md) — Codex, and the local provider |
| Other providers | [codex-account-and-models.md](verification/codex-account-and-models.md) — Codex's usage windows and model list, read through `codex app-server` |
| Knowledge and plugins | [knowledge-and-plugins.md](verification/knowledge-and-plugins.md) |
| Dreaming | [dreaming.md](verification/dreaming.md) |
| Retention | [retention.md](verification/retention.md) |
| Security and sandboxing | [security-and-sandboxing-cli-sandbox.md](verification/security-and-sandboxing-cli-sandbox.md) — the CLI's sandbox, bwrap, seccomp, mount points and the write set |
| Security and sandboxing | [security-and-sandboxing-unix-sockets.md](verification/security-and-sandboxing-unix-sockets.md) — whether a sandboxed command may open Unix sockets, and what the container holds to reach |
| Security and sandboxing | [security-and-sandboxing-privilege-and-auth.md](verification/security-and-sandboxing-privilege-and-auth.md) — the privilege split, credentials, auth and containment |
| Security and sandboxing | [security-and-sandboxing-claude-home-lock.md](verification/security-and-sandboxing-claude-home-lock.md) — the `UF_LOCK_CLAUDE_HOME` lock on `~/.claude` and the OAuth refresh under it |
| Security and sandboxing | [security-and-sandboxing-config-dir-binds.md](verification/security-and-sandboxing-config-dir-binds.md) — the CLI's config-directory binds, and which `~/.claude` files it replaces by rename |
| Security and sandboxing | [security-and-sandboxing-mount-point-links.md](verification/security-and-sandboxing-mount-point-links.md) — a `.claude`, or one of the placeholders' own names, that is a symbolic link in a tree the server makes sandbox mount points in, whether planted before the fill or swapped in during it |
| Security and sandboxing | [security-and-sandboxing-stacks.md](verification/security-and-sandboxing-stacks.md) — a stack's tool grants and permissions |
| Security and sandboxing | [security-and-sandboxing-sign-in-and-bearer.md](verification/security-and-sandboxing-sign-in-and-bearer.md) — the sign-in limiter, the gate's bearer budget and the `claude auth` children's settings |
| Security and sandboxing | [security-and-sandboxing-codex-config.md](verification/security-and-sandboxing-codex-config.md) — what `$CODEX_HOME/config.toml` does to the server's Codex children, what writes it, and the root-owned file |
| Security and sandboxing | [security-and-sandboxing-codex-project-config.md](verification/security-and-sandboxing-codex-project-config.md) — what a Codex cycle loads from its checkout's `.codex/config.toml`, the guards on a `config.toml` a cycle cannot use, the boot's move-aside, each cycle's own `CODEX_HOME`, and TokenEconomizer's Codex pruning |
| Security and sandboxing | [security-and-sandboxing-cross-origin.md](verification/security-and-sandboxing-cross-origin.md) — which browser requests the session cookie authorises |
| Security and sandboxing | [security-and-sandboxing-name-lookup.md](verification/security-and-sandboxing-name-lookup.md) — root's `PATH`, the agents' `PATH` and what a dropped process runs by name |
| Security and sandboxing | [security-and-sandboxing-chat-config.md](verification/security-and-sandboxing-chat-config.md) — what the chat child loads from files a work cycle writes |
| Security and sandboxing | [security-and-sandboxing-server-git-hooks.md](verification/security-and-sandboxing-server-git-hooks.md): what this app's own git runs from a repository a work cycle wrote: hooks defined in config, and which call shapes fire one |
| Security and sandboxing | [security-and-sandboxing-server-git-drivers.md](verification/security-and-sandboxing-server-git-drivers.md): what this app's own git runs from a repository a work cycle wrote: filters, merge drivers and empty names, and what Land reads of a blanked driver |
| Security and sandboxing | [security-and-sandboxing-server-git-fingerprints.md](verification/security-and-sandboxing-server-git-fingerprints.md): what this app's own git runs from a repository a work cycle wrote: the configuration fingerprint, conditional includes, `%(prefix)/` and reftable |
| Security and sandboxing | [security-and-sandboxing-server-git-directories.md](verification/security-and-sandboxing-server-git-directories.md): what this app's own git runs from a repository a work cycle wrote: git directories made, or unmade, after or while the probe reads, a call's own `--git-dir=`, and options ahead of the subcommand |
| Security and sandboxing | [security-and-sandboxing-server-git-slots.md](verification/security-and-sandboxing-server-git-slots.md): what this app's own git does at a worktree slot that is a symbolic link, or under a store that is one: at admission, at setup, and when a finished run's recorded slot is read, committed in or swept |
| Security and sandboxing | [security-and-sandboxing-slot-step-rechecks.md](verification/security-and-sandboxing-slot-step-rechecks.md): whether a link planted at a run's slot after a step's `isSlotDirectory` and before the step's use is followed: the trailer stamp, the handoff card, an assist's cwd, the verify command, its switch and its switch back |
| Security and sandboxing | [security-and-sandboxing-worktree-seeding.md](verification/security-and-sandboxing-worktree-seeding.md) — what seeding a fresh checkout writes through a symbolic link at its slot, inside it, or at the repository root, and reads through one in the repository |
| Security and sandboxing | [security-and-sandboxing-pre-spawn-rechecks.md](verification/security-and-sandboxing-pre-spawn-rechecks.md) — what the run loop asks again of a run's folder and repository root with no `await` before a cycle's spawn |
| Security and sandboxing | [security-and-sandboxing-server-git-stored-folders.md](verification/security-and-sandboxing-server-git-stored-folders.md): what this app's own git, assists and run loop do at a run's recorded folder or repository root that has become a symbolic link |
| Security and sandboxing | [security-and-sandboxing-server-git-submodules.md](verification/security-and-sandboxing-server-git-submodules.md): what this app's own git runs from a repository a work cycle wrote: a filter in a submodule's git directory and the routes into one |
| Security and sandboxing | [security-and-sandboxing-server-git-push.md](verification/security-and-sandboxing-server-git-push.md): what this app's own git runs from a repository a work cycle wrote: a push to a local path, Deliver's `followTags` and `--recurse-submodules=check` |
| Security and sandboxing | [security-and-sandboxing-land-and-resolver-rechecks.md](verification/security-and-sandboxing-land-and-resolver-rechecks.md): a link planted at the operator's checkout, a slot or a repository root while Land, Deliver or a conflict resolution awaited: the merge, the push and the resolver before and after their rechecks, the seeded-file read's own chain and the Land card's merge preview |
| Security and sandboxing | [security-and-sandboxing-checkout-creation-rechecks.md](verification/security-and-sandboxing-checkout-creation-rechecks.md): a link planted at a run's own slot while `addWorktree` made its checkout or the next start finished it: `reset --hard` and `worktree unlock` before and after their rechecks |
| Security and sandboxing | [security-and-sandboxing-squash-object-rechecks.md](verification/security-and-sandboxing-squash-object-rechecks.md): a link planted at the operator's checkout or a repository root while Land or a conflict resolution past a squash awaited its reads: `overBase`'s commits and the `merge-tree` before and after their asks, and what makes the copy's object count able to show a write |
| Security and sandboxing | [security-and-sandboxing-commit-delete-purge-rechecks.md](verification/security-and-sandboxing-commit-delete-purge-rechecks.md): a link planted at a run's slot or repository root while Commit, Delete or Purge awaited: `add -A`, `commit`, the checkout removal and the branch deletion before and after their rechecks |
| Security and sandboxing | [security-and-sandboxing-telemetry-token.md](verification/security-and-sandboxing-telemetry-token.md): who can read a work cycle's telemetry ingest token, the headers helper, and binding ingest to the CLI's process |
| Security and sandboxing | [security-and-sandboxing-file-tool-writes.md](verification/security-and-sandboxing-file-tool-writes.md) — what `blockWritesOutsideWorkingDirectories` refuses a work cycle's file tools, what counts as a working directory, and what an `--add-dir` loads that `additionalDirectories` does not |
| Security and sandboxing | [security-and-sandboxing-project-config-discovery.md](verification/security-and-sandboxing-project-config-discovery.md) — what a linked worktree's cycle or assist loads from its main checkout, what `--project-config-root` keeps out, and what a plain folder is offered from above it |
| Security and sandboxing | [security-and-sandboxing-assist-reads.md](verification/security-and-sandboxing-assist-reads.md) — what a reviewer, validator or resolver may read outside its checkout, and what `blockReadsOutsideWorkingDirectories` refuses them |
| Security and sandboxing | [security-and-sandboxing-assist-read-lists.md](verification/security-and-sandboxing-assist-read-lists.md) — which commands the resolver is granted, and what the workspace-slot read lists refuse every assist's `Bash` |
| Security and sandboxing | [security-and-sandboxing-assist-bash-writes.md](verification/security-and-sandboxing-assist-bash-writes.md) — what a reviewer's or validator's `Bash` may write or run under `plan`, and what `useAutoModeDuringPlan: false` refuses it |
| Security and sandboxing | [security-and-sandboxing-assist-credential-reads.md](verification/security-and-sandboxing-assist-credential-reads.md) — what a link into `/proc` reads of a reviewer's, validator's or resolver's credential, under each candidate fix, what a pipe leaves, why `ANTHROPIC_AUTH_TOKEN` gets none, and how a Bedrock judge's AWS keys are served instead |
| Security and sandboxing | [security-and-sandboxing-cycle-search-reads.md](verification/security-and-sandboxing-cycle-search-reads.md) — what a work cycle's `Grep` and `Glob` may read outside its checkout, bare and scoped to it |
| Security and sandboxing | [security-and-sandboxing-cycle-bash-reads.md](verification/security-and-sandboxing-cycle-bash-reads.md) — what a work cycle's sandboxed `Bash` may read on the mount, and what the `denyRead`/`allowRead` lists refuse and keep |
| Container and environment | [container-and-environment-resources.md](verification/container-and-environment-resources.md) — memory, CPU, cgroup limits, OOM and the (removed) filter launcher |
| Container and environment | [container-and-environment-stacks.md](verification/container-and-environment-stacks.md) — the stacks carrier, its installs, receipts and invocation counts |
| Container and environment | [container-and-environment-deployment.md](verification/container-and-environment-deployment.md) — the image, network, volumes, backup and health |
| Build and release | [build-and-release.md](verification/build-and-release.md) |
| Interface | [interface-ascii-skin.md](verification/interface-ascii-skin.md) — the ascii skin |
| Interface | [interface-styles.md](verification/interface-styles.md) — buttons, contrast, colour and legacy CSS |
| Interface | [interface-app-shell.md](verification/interface-app-shell.md) — the toolbar, drawer, sheets and shared layer |
| Interface | [interface-narrow-viewports.md](verification/interface-narrow-viewports.md) — pages at 390px, layout sweeps and smoke-pages |
| Interface | [interface-canvases.md](verification/interface-canvases.md) — the graph canvases, touched map and replay |
| Interface | [interface-pages-and-api.md](verification/interface-pages-and-api.md) — pages, panels and API payloads |
| Interface | [interface-window-meter-band.md](verification/interface-window-meter-band.md) — what a screen reader is told the hatched guard band on a window meter is |
| Interface | [interface-smoke-pages.md](verification/interface-smoke-pages.md) — what `npm run smoke-pages` has drawn of the dashboard's states |
| Interface | [interface-run-pages.md](verification/interface-run-pages.md) — the runs list and its Fleet card, the run inspector, granted cycles and `/runs/live` |
