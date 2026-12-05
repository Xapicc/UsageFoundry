# Security

[← Documentation index](README.md)

This container holds your Claude credentials and runs an agent that can modify
mounted code. Treat it as privileged.

## Which uid runs what

The **server** runs as root inside the container. Every child it spawns — the
work cycle, the reviewer, the orchestrator chat, an orchestrator block's turn,
and the git this app runs on its own behalf — is dropped to
`UF_AGENT_UID`:`UF_AGENT_GID`, which `docker-compose.yml` fills from your own
`UF_UID`/`UF_GID`. Nothing about your files changes: the processes that write
the bind mounts are the uid they always were.

What changes is that they are no longer the server's uid, and three of this
app's defences are file modes that said nothing while they were:

- `/proc/<server>/environ` is mode 0400 owned by the server. `childEnv` deletes
  `UF_*`, `ANTHROPIC_ADMIN_KEY` and `DATA_DIR` from an agent's environment, and
  before the split one `tr '\0' '\n' < /proc/<server pid>/environ` handed every
  one of them back — `UF_AUTH_TOKEN`, the Admin key, the GitHub token.
- `/data` is root-owned `0700`. An agent that can write the database rewrites a
  budget, a run's status or `chatDefaultGuards.permissionMode` with no HTTP
  request and no token, and can edit the lock `serverLock.ts` uses to decide
  whether a second writer exists.
- the MCP capability file is written `0600`, which excludes nobody when the
  reader owns it.

The chat and a workflow's orchestrator block take that same uid and a
**different group**, `UF_CHAT_GID` (65533 in the shipped image, as `ufchat`).
That group owns the per-turn MCP capability file — `0710` on its directory and
`0040` on the file — so a work-cycle agent that knows the exact path fails the
owner check, fails the group check, and is left with the "other" bits, which are
zero. It is a group rather than a second uid because the chat child has to stay
the uid that owns the mounted `~/.claude`: that credential is what it
authenticates and bills with, and a second uid would need a second Claude
account. The server refuses to boot when `UF_CHAT_GID` equals the gid the agents
run as, since the file would then be handed to the group it is kept from.

One visible consequence: files a chat turn writes — its own transcript under the
mounted `~/.claude`, anything it touches in a checkout — carry that group, so
`ls -l` on the host shows `65533` where a group name usually is. Nothing reads
them by group. Every one is still owned by your uid, which is what both the
other agents and the CLI's own 0600 credential file go through.

It has to be this way round. The child must be the uid that owns the bind
mounts, because an isolated run is *ordered* to commit and its commits land in
your own `<repo>/.git`; and the server must be able to read
`~/.claude/.credentials.json`, which the CLI keeps at `0600` owned by that same
uid. Both cannot be it, so the privileged half is the one process running code
from this repository rather than the unattended agents whose prompts came out of
repositories nobody here reviewed.

Verify it on a running container. Take the uid out of the container rather than
naming it with a `UF_UID` default in the command: your own shell expands that,
and `.env` is compose's input rather than an exported environment, so it
resolves to 1000 whatever the file says (#147).

```sh
uid=$(docker compose exec -T usagefoundry printenv UF_AGENT_UID)

docker compose exec --user "$uid" usagefoundry sh -c \
  'tr "\0" "\n" < /proc/$(pgrep -f "next-server" | head -1)/environ | grep -c UF_'
# expect a permission error, not a count

docker compose exec --user "$uid" usagefoundry sh -c \
  'test -w /data/usagefoundry.db && echo BAD-writable || echo ok'

# and, with a run working and a chat turn sent at the same time — the config
# a live turn is using, found the way an agent would find it
docker compose exec --user "$uid" usagefoundry sh -c \
  'for p in $(pgrep -x claude); do
     tr "\0" "\n" < /proc/$p/cmdline | grep -A1 -x -- --mcp-config | tail -1
   done | while read -r cfg; do
     [ -n "$cfg" ] && { [ -r "$cfg" ] && echo BAD-readable || echo ok; }
   done'
```

**Switching it off is possible and silent by nature**, so the server says which
arrangement it is in on every boot (`privilege separation on: …` / `off: …`).
Clearing `UF_AGENT_UID` runs everything as root, which is worse than the shared
arrangement this replaced; pinning `user:` back to your own uid while leaving
`UF_AGENT_UID` set makes the server refuse to boot rather than start without the
boundary.

## What an agent can still reach

The split is not a sandbox. What it leaves open is worth sizing before you run
this unattended, because each item below is a place where a prompt injection —
in a GitHub issue, a README, a dependency's source, anything the agent was told
to read — reaches something that is not this run's business.

- **Your Claude account's own credential.** A work cycle runs as the uid that
  owns the mounted `~/.claude`, so it can read `.credentials.json`: the OAuth
  token for the whole subscription, not for one run. This is not a permission
  that was left open. It is the credential the agent authenticates and bills
  with, so *any* arrangement in which a run can work is one in which it can read
  that token; the only real fix is a credential scoped to a run, which Claude
  Code does not have. `acceptEdits`, the default, auto-approves read-only shell,
  so a `cat` of it raises no prompt.
- **Every mount, not just the one the run started in.** Containment
  (`resolveInMount`, `resolveWorkspaceFolder`) decides the folder a run may be
  *started* in, and therefore its cwd — that part is sound, checked before any
  filesystem access and again after symlink resolution. But a `Bash` call is not
  bounded by cwd, and `--add-dir` names every configured mount. Treat all four
  workspaces as one blast radius.
- **A concurrent run's checkout, and the branch that checkout will land.** This
  is the sharp form of the point above and the one worth stating on its own,
  because it is the case a reader of a *concurrency* feature comes looking for.
  Every isolated run gets a worktree under `<mount>/.uf-worktrees/`, they are all
  in one store on one mount, and every child of every kind is the same uid — so
  there is no boundary between two runs at all, rather than a weak one. A run can
  edit a run that is working beside it: its files, its seeded config, and the
  branch it is committing to. Nothing detects that. The second run's commits are
  simply not what its agent wrote, and Land merges them into your repository like
  any other work. Measure it from an agent's uid against any slot that is not the
  one you are asking about:

  ```sh
  # uid out of the container: a UF_UID default written here would expand in
  # your own shell, which .env never reaches (#147).
  uid=$(docker compose exec -T usagefoundry printenv UF_AGENT_UID)
  docker compose exec --user "$uid" usagefoundry sh -c \
    'test -w /workspace/.uf-worktrees/<another-run>/ && echo BAD-writable || echo ok'
  # expect BAD-writable, today: this is a gap, not a check you are confirming
  ```
- **A GitHub token, for as long as the cycle or the turn lasts.** It is
  deliberately handed to work cycles and to the chat, because `git push` and
  `gh` cannot work without it, and the two do not get the same one. A work
  cycle takes the token its repository is configured with — a
  `UF_GITHUB_TOKENS` entry, else `UF_GITHUB_TOKEN` (*Everything else* below). A
  chat turn and an orchestrator block take the install-wide `UF_GITHUB_TOKEN`
  and never a per-repository one, because their job is to look across every
  mount before they know which repository they are proposing work in; leave
  `UF_GITHUB_TOKEN` blank and configure only `UF_GITHUB_TOKENS`, and they get
  none. An unattended agent can use everything the token it holds can, which is
  why the advice to scope it to the repositories you actually run agents against
  is in `.env.example` rather than here. That includes publishing the files
  *Files copied into a new checkout* puts in its checkout — your `.env`, by
  default — with a `git push` of its own. This app's two exits, Land and
  Deliver, refuse a branch whose history carries a path that list names; an
  agent's own push goes through neither, and the refusal reads paths, not
  contents, so a key pasted into some other file is not caught either.

  **Per-repository tokens narrow what a run is handed, not what it can read.**
  The token sits in the environment of the cycle and of every command the cycle
  runs, and every work cycle is the same uid and gid, so while a run is working
  a run in any other repository can read that run's token out of
  `/proc/<pid>/environ`. That is the "no boundary between two runs" above,
  reaching a credential. A same-uid read of a sibling's environment has been
  measured here for a local run's command and for a Codex cycle, not yet for a
  Claude cycle's token; `docs/verification/security-and-sandboxing-privilege-and-auth.md`
  has the probe.
- **The chat's own shell, which only its prompt restrains.** A chat turn and an
  orchestrator block run `bypassPermissions`, with every mount on `--add-dir`
  and no allowlist that takes anything away, so their `Bash` runs any command
  without asking: editing a checkout, `git push`, `gh pr merge`. On a stock
  install no sandbox confines it, so it reaches whatever the agents' uid can.
  Under `UF_SANDBOX=1` its write set is every
  mount, which is what it could already reach, and only a read-only deciding
  turn's leaves the mounts out. It holds the install-wide GitHub token above,
  which authenticates writes as well as reads, and it is the uid that can read
  `.credentials.json`. Its job is reading what a prompt injection arrives in —
  issues, pull requests, CI logs, a repository's files — and what stands between
  such a text and a push is the system prompt's "do not edit, commit, push or
  act on GitHub". Nothing in that prompt tells it to treat what it reads as data
  rather than instructions. This is a decision, not an oversight: the allowlist
  it replaced refused every question it had not anticipated, and an
  orchestrator that cannot look proposes badly
  (`docs/agent/chat/child-permissions-and-sandbox.md`). What bounds a turn is
  its MCP tools, a capability that dies with it and `chatTurnBudgetUSD`; none
  of those bounds its shell.
- **What a stolen capability would open, if one could be stolen.** This is the
  one in this list that is now closed rather than sized, and it is here because
  the shape of it matters: the config file is no longer in `/tmp`, and it is no
  longer owned by the uid that would read it. An agent that catches a turn in
  flight can still find the path — `--mcp-config <path>` is on the child's
  command line and `/proc/<pid>/cmdline` is world-readable — and opening it
  fails on the group. Clearing `UF_CHAT_GID`, or running without privilege
  separation at all, puts this back: the boot log says which arrangement you are
  in. What a capability opens is bounded by its subject and dies with the turn —
  read-mostly tools for a `chat`, and `emit_runs`, inside the block's own folder
  and fan-out cap, for a `block` — and `get_run_diff` is scoped to the caller's
  own runs, so neither reaches the patch of a run in a repository it was not
  working in.
- **The taskboard, if you switch it on.** *Let runs use the taskboard* in
  Settings is **off by default** and gives a work cycle a third kind of
  capability: eight tools that let it read the tasks it holds and the ones open
  in its folder (with their notes, including other runs'), complete or give back
  the ones it holds, file a task, write a note, record that one task comes
  before another, and ask you for a stack it needs — a request you read and
  answer, which installs nothing. That is a write into this app's
  database from an agent nobody is watching, which is why it is a switch rather
  than something the budget guards decide. What bounds it is the size of the
  grant rather than a file mode — a run's config has to be readable by the
  agents' uid, which every work cycle shares, so unlike the chat's there is no
  ownership that stops one run reading another's config file. A stolen one buys
  the same eight tools: it starts no run, approves nothing, installs nothing,
  reads no other run's diff or log, and cannot complete a task its own run does
  not hold; the most its stack request can do is park the run the token
  belongs to until you answer it. The token is
  minted when the run starts and revoked when its loop ends, on no grace. The
  run's config is deliberately **not** strict, so your own MCP servers stay
  available to your agents — which also means those servers are what actually
  bounds an agent, not this switch.
- **Your own git, in any repository a run worked in.** A work cycle commits
  into your real `<repo>/.git`, which every worktree of it shares, and writes
  it as the bind mount's owner. So it can set `core.fsmonitor` in
  `.git/config`, leave an executable in `.git/hooks/`, or name a filter driver
  from `.git/info/attributes`. None of that is in a branch, a diff or anything
  Land shows you. Measured in the container, each one ran its command on an
  ordinary command. `core.fsmonitor` ran on `git status`, `diff` and `blame`.
  `post-checkout` and `reference-transaction` ran on `git checkout -b`. A
  clean filter ran on `status` and `diff`. So the next `git status` you run in
  that checkout on your host runs the command **as you, outside the
  container** and outside everything else on this page. That last step was
  measured on 2026-10-25 on macOS with OrbStack: a plain `git status` on the
  host ran a fsmonitor a work cycle planted, and `git checkout -b` ran its
  hook. Docker Desktop and Linux hosts are not yet measured;
  `docs/verification/git-and-review-repository-config.md` carries the probe. This app's own git
  and the chat's ignore `core.fsmonitor` and hooks, but yours does not. This
  app's own git also blanks every filter and merge driver before a command that
  could run one, reading the names from the repository and from each populated
  submodule's own git directory, since a command in the superproject runs the
  submodule's too. Here is what protects you and what does not, measured with
  git 2.39.5:
  - `git config --global core.fsmonitor false` does **not** protect you,
    because the repository's own value wins. A global `core.hooksPath` stops
    `.git/hooks` only until the repository sets a `core.hooksPath` of its own.
  - A command-line `-c` or a `GIT_CONFIG_COUNT` block in your environment does
    outrank the repository: `git -c core.fsmonitor=false -c
    core.hooksPath=/dev/null status`. Kept in a profile, that also switches off
    your own hooks in every repository. It does nothing about a filter or diff
    driver, because the repository picks the driver's name.
  - So the step that holds is to look before you run git in a checkout a run
    has worked in. Run
    `git config --list --show-scope --show-origin | grep -E '^(local|worktree)'`,
    `ls .git/hooks` and `cat .git/info/attributes`. None of them runs anything
    it lists, and the first shows every key the repository set, including
    one pulled in from another file by `include.path`. Anything you did not put
    there is the run's: a `core.fsmonitor` or `core.hooksPath`, a `filter.*`,
    `diff.*` or `merge.*` driver, or a hook without `.sample`. If the
    repository sets `core.hooksPath` of its own (husky sets `.husky/_`), git
    runs hooks from that directory instead of `.git/hooks`, so `ls -la` it too.
    In a repository with submodules, look in each `.git/modules/<name>` the
    same way: your superproject's `git status` recurses into a submodule and
    runs the `core.fsmonitor` set there, and a filter named in its
    `info/attributes`; so does `git add -A`.
  - The app now does that look for you at the end of every run, and **warns
    on the run's page and on its Land card** when something changed. Before
    a run's first work cycle it reads the repository's shared git directory.
    It reads it again when the run ends, however it ends. The warning lists
    each change to a setting that runs a command: `core.fsmonitor`,
    `core.hooksPath`, filter, diff and merge drivers, `diff.external`,
    credential helpers and the other commands fetch and push run, signing
    programs, pager and editor, aliases and includes. It lists one kind of
    setting that runs nothing, too: any `http.*` key and a remote's `proxy`,
    which decide where your own https fetch and push connect and whether the
    certificate is checked. It also lists any hook
    added, changed or made executable, in `.git/hooks` and in the directory a
    `core.hooksPath` your repository already set names, and any change to
    `.git/info/attributes`. That directory is husky's `.husky/_` in the common
    case, which is gitignored and so in no branch or diff either. It reads each
    submodule's git directory under `.git/modules/` the same way and names the
    submodule on what it finds there. Branch, remote and worktree settings this app
    writes itself are not listed. It names the other runs that worked in the
    same repository in that time, because they share the directory. It cannot
    tell a run's change from yours or the chat's, and says so. If either
    reading failed, the warning says the check did not run; it never shows
    that as "nothing changed". It **detects and does not prevent**: the
    change is already on disk when you read the warning. A `core.hooksPath`
    directory it cannot read — outside every folder you configured, or a path
    under `~` that only your host can expand — is reported as not checked, on
    both the run's page and its Land card. So is a symlinked `.git/hooks`,
    hook or `.git/info` that points outside those folders; one that points
    inside them is read through, since git runs what it points to. It does not see a repository other
    than the run's own, or another checkout's copy of a relative
    `core.hooksPath`: git resolves that against whichever checkout it runs in,
    and only your main checkout's is read. Nothing about it has been measured
    on a host. The reasoning is in
    `docs/agent/security/run-git-dir-watch.md`.
  - `safe.directory` does not help. Git's documentation says it refuses only a
    repository owned by another user, and the run writes as you.
- **Your own Claude Code, on the host.** The `~/.claude` a run authenticates
  from is not a copy: compose bind-mounts your real one, read-write, because
  the CLI writes transcripts into it, and on a stock install the agents own it.
  It is also what your own `claude` reads on the host: `settings.json`'s hooks,
  permission rules and environment, `CLAUDE.md`, and the skills, commands,
  agents and plugins under it. So a run that adds a hook to `settings.json` has
  left a command your next session on the host runs, as you, outside the
  container and outside any sandbox here, and it outlives the container,
  `down -v` included. `UF_LOCK_CLAUDE_HOME=1` (below) takes back two things,
  the directory and `settings.json`. Every other entry keeps the owner it had,
  which on a stock install is the agents', and the directory stays writable by
  their group so the CLI can keep its login alive, which also lets a run create
  an entry that is not there yet. So with the lock on, `CLAUDE.md` and the
  plugin, skill, command and agent directories are still a run's to write. The
  lock is off by default and has never run in a container. That a planted hook
  runs in a host session is how the CLI reads user settings, not something
  measured here; `docs/verification/security-and-sandboxing-claude-home-lock.md`
  has the probe.
- **Your Codex sign-in, if you made one.** The Settings panel's Codex sign-in
  writes `$CODEX_HOME/auth.json` — `/home/node/.codex`, the
  `usagefoundry-codex` volume — holding the ChatGPT login's tokens or the
  OpenAI API key, as the agents' uid at `0600`, because a Codex work cycle
  authenticates by opening it. Every Claude work cycle is that same uid, so it
  can read the file too, though it has no use for it, and the sandbox does not
  stop it: `UF_SANDBOX=1` denies `.credentials.json`, `/data` and `/backups`,
  and nothing under `.codex`. So an install signed in to Codex hands that
  OpenAI account's credential, not one scoped to a run, to every run of either
  provider. Read from the code, not measured;
  `docs/verification/security-and-sandboxing-privilege-and-auth.md` has the
  probe.
- **Every backup you have taken.** `/data` is root's `0700` so that no agent can
  read this app's database. `/backups` is a bind mount of `UF_BACKUP_DIR` with
  no such rule, and a snapshot is the whole database: every run's task and log,
  every chat thread, the settings, the audit trail, and the local provider's
  sign-in token in plain text — a credential this app keeps in the database
  precisely because `/data` is out of the agents' reach. `scripts/backup-db.mjs`
  runs as root (`docker compose exec` takes the service's `user: "0:0"`, and
  the updater passes `-u 0`) and writes each snapshot as root's `0600`: its
  `createPrivate()` opens the `.partial` `wx` at `0o600` and `fchmod`s it before
  `VACUUM INTO` writes a byte into it — `open`'s mode is narrowed by the umask,
  which `fchmod` undoes, and `VACUUM INTO` keeps an existing empty file's mode,
  so the rename carries `0600` to the final name. Reading one is therefore out
  of an agent's reach whatever umask that exec ran under — except a snapshot an
  earlier version of the script wrote, which is SQLite's `0644` less the umask.
  What is left is the directory: on the shipped default it is the `./backups` in
  your clone, so it is yours and the agents are your uid, and a run can delete a
  snapshot or put its own in its place. `restore-db.mjs` checks only that a file
  is sound SQLite with `runs` and `settings` tables, so restoring one a run
  replaced restores what the run wrote, settings included. `UF_SANDBOX=1` denies
  a sandboxed command reads of `/backups`; nothing else here does. None of this
  has been measured in a container;
  `docs/verification/security-and-sandboxing-privilege-and-auth.md` has the
  probe.

There is one thing the split *does* close that reads similarly and is worth not
confusing with the above: an agent can no longer read the **server's**
environment out of `/proc`, so `UF_AUTH_TOKEN` and `ANTHROPIC_ADMIN_KEY` — the
app's own master credential and an organisation-wide Admin key, neither of which
has anything to do with the task the agent was given — are no longer reachable.

There is now a switch that reaches the first of these, and it is **off, and
barely proven**. `UF_SANDBOX=1` (see `.env.example`) has the container write a
root-owned policy that puts each of an agent's commands inside Claude Code's own
bubblewrap namespace, with a deny over `~/.claude/.credentials.json` — the first
mechanism here that makes a `cat` of your token fail inside a run while the
session still bills — plus a read deny over `/data` and `/backups` and, if you
name domains, an egress allowlist.

Switching it on is two things on the host and one that happens for you. It needs
the `security_opt` block from `docker-compose.yml` — best placed in a
`docker-compose.override.yml`, which compose merges automatically — because
bubblewrap cannot create a namespace under Docker's default seccomp profile.
With that profile applied it can, at both uids, measured against this image. The
profile is still not sufficient: Docker masks parts of `/proc`, and the CLI's
default bubblewrap shape mounts a fresh procfs, which the kernel then refuses —
as root as well. So the entrypoint writes `enableWeakerNestedSandbox` into the
managed policy unconditionally, switching the CLI to binding the existing
`/proc`. That is the half you do not configure, and the CLI's name for it is
honest: a sandboxed command sees this container's `/proc`, so a sibling agent's
processes are visible in it — a boundary this container never had anyway, since
every agent here is one uid. `docs/install.md` has the procedure.

**A sandbox reported as "on" is not a sandbox that is working, and the gap is
not theoretical.** The boot line (`sandbox: on — …`) and **Settings → Sandbox**
both read the managed policy file: they say what is *configured*. Whether
bubblewrap can build a namespace is a property of a process, and the CLI does
not check that either — its availability probe asks only whether `bwrap` and
`socat` exist and are executable, never runs one, so `failIfUnavailable`, which
is what `UF_SANDBOX_ENFORCEMENT=refuse` sets, never fires against a bubblewrap
the kernel refuses. Every `Bash` call is instead wrapped in a program that exits
1 before the command runs. On this install that lasted fifteen hours: ten
runs, 214 failed `Bash` calls, $407 of spend, and nothing in
`run_events` naming a cause — from the outside, agents that had stopped being
productive. What surfaces it is a **`sandbox` row on the run's log**, under the
`tool failed` row for the same call, reading "bubblewrap could not build the
namespace the sandbox needs, so this command never ran". Look for it on the
first run after switching this on. Its presence means nothing was executed; its
absence is not evidence that anything was confined, because a policy denial
comes back out of a mount namespace as an ordinary `EACCES` and this app
deliberately does not claim those.

Two things it is still not. It does **not** close the third bullet above: the
policy is install-wide and names no per-run paths, so a run can still write a
concurrent run's checkout. And **no work cycle has yet run under a
sandbox that started here.** What has been executed against this image is
bubblewrap itself and two `claude -p` calls: one ran a shell command through a
live sandbox, and one was refused `.credentials.json` — a file the agent's own
uid can otherwise read — which is the credential deny enforced rather than
reported. Nothing more. The egress allowlist has never been exercised, no
per-run write set has ever reached a live sandbox, and whether the set each
child is given is wide enough for a real work cycle is reasoning rather than a
measurement. Turning it on is an experiment you are
running rather than a control you are enabling. `docs/verification.md` carries
every step that would settle it.

**A sandboxed command can open Unix sockets, on purpose.** The managed policy
carries `sandbox.network.allowAllUnixSockets: true`, with or without a domain
list. Without it the CLI fails `socket(AF_UNIX, …)` with `EPERM` before any path
is involved, and anything that listens on a Unix socket dies in its first line:
110 Go test results over ten days, mostly one repository's, read `listen unix …:
socket: operation not permitted`. On Linux there is no per-path rule — the CLI's
`allowUnixSockets` is macOS-only, because a seccomp filter cannot read a path —
so the key lifts the block for **every Unix socket a sandboxed command can reach
by path**, and the CLI's own schema adds that it unblocks `AF_VSOCK` too.

It is acceptable here because the block guards services outside the sandbox and
this container has none worth reaching. Measured on the host on 2026-10-25 and
re-checked from inside the container: no `/var/run/docker.sock`,
`/run/docker.sock` or `/run/containerd/containerd.sock`, no mount with `sock` in
its path, no `docker` CLI, no `/dev/vsock`, and the only sockets on the
filesystem were the sandbox runtime's own egress bridges
(`/tmp/claude-http-*.sock`, `/tmp/srt-mux-*.sock`). A bridge leads to the
filtering proxy, which enforces the domain allowlist itself and, in the runtime
read for this, also checks a per-session token that only that session's commands
are handed — so dialling a bridge reaches the same allowlist rather than a way
round it. No session opens a peer inbox either: every `claude` this app spawns
carries `CLAUDE_CODE_HARBOR_KITE=0`, and no `cc-socks` socket exists. And the
key was never a boundary a run could not move: `~/.claude/settings.json` is an
honored source for sandbox settings and the agents own it (below), so a run
could already have set it for itself unless `UF_LOCK_CLAUDE_HOME=1`.

That is an argument from what the container holds today, and it stops holding
the moment that changes:

- **A socket put into the container.** A bind-mounted `docker.sock` is root on
  the host, and with this key a sandboxed command can open it. Do not mount one
  into a container that runs with `UF_SANDBOX=1`.
- **An interactive `claude` run inside the container** without
  `CLAUDE_CODE_HARBOR_KITE=0` opens a peer inbox under `/tmp/cc-socks/`, which a
  sandboxed command can now write to.
- **The egress allowlist's "no route around"** rests on there being no other
  socket that leaves the container's network namespace, where before it also
  rested on the filter this skips. Read out of the runtime, not run.

The CLI also refuses its "device tools" on a sandbox that allows Unix sockets;
it already did on `enableWeakerNestedSandbox`, and nothing in this app uses
them. Read out of CLI 2.1.310 and sandbox-runtime 0.0.71, **not run**: the
sandbox that wrote this refuses `AF_UNIX`, so that a sandboxed `bind` now
succeeds is unmeasured until a rebuilt image runs it.

**And one more surface, which is a policy file rather than a path.**
`~/.claude/settings.json` is one of the sources Claude Code merges a sandbox
policy from — the managed file above, `--settings` on the command line, and
*user settings* — and it is owned by the uid the agents run as. A run that
appends `{"sandbox":{"filesystem":{"allowWrite":["/"]}}}` to it widens the
policy every later session starts under, its own and every sibling's; while that
is true, the paragraph above describes a boundary a run can move. The same file
also carries hooks, permission rules and environment for every session, so this
is not only about the sandbox. `UF_LOCK_CLAUDE_HOME=1` closes it by giving
`~/.claude` **and** that file to root at boot, then handing back, individually,
the entries the CLI writes — `projects/` first, because that is the metering
path every window and every guard reads. Both halves are load-bearing: a
root-owned file inside a directory the agents own is a file they can delete and
replace. The directory root takes is left group-writable and **sticky** (mode
`1770`), not read-only: Claude Code cannot refresh an expired login or save a
credential in a directory it cannot write, so a read-only one would quietly stop
the install authenticating, while the sticky bit is what still refuses a run the
unlink or rename over root's `settings.json` that group-write would otherwise
allow. It is off by default and it is a separate switch from `UF_SANDBOX` in
both directions, because each is worth having without the other. What it costs:
it changes a directory on your **host** that you also use outside this
container, and `docs/install.md` says exactly what you lose and how to undo it.
On macOS the platform emulates bind-mount ownership, so the `chown` may reach
neither your files nor the agents — the entrypoint asks an agent's own uid
whether it can still write that file and says so on the boot log, and that line
is the only evidence here that the boundary exists.

**The chat holds a capability no work cycle does, so it reads less of what
they write.** A chat turn and an orchestrator block run with a `HOME` of their
own, `/run/uf-chat-home`, which is root's and the chat group's. Nothing a run
leaves in `/home/node` — a shell rc file, `~/.gitconfig`, Python's user site —
runs in them. Their git ignores a repository's `core.fsmonitor` and hooks, and
every command its `.git/config` names for `fetch`, `push` and `log`: a
credential helper, `core.sshCommand`, a local remote's `uploadpack`, a signature
program. That costs them fetching from a local path or a `git://` URL. They
read no `.claude/settings*.json` from the folder they stand in. And they run no
hooks at all, yours included, because an enabled plugin's hook file stays the
agents' even with `UF_LOCK_CLAUDE_HOME=1`. So the answer is not simply "set the
lock", but the lock is still needed: the chat does read `~/.claude/settings.json`
itself, including its permission rules and any environment key the endpoint
pins do not name (its `apiKeyHelper` is emptied), and with the lock off a run
can edit that file. One git route stays open, by decision, because git has
no setting that closes it. A `diff.external`, or a filter, `textconv` or diff
driver named in a repository's `.git/info/attributes`, runs when the chat runs
`git status`, `diff`, `show` or `blame` there. An orchestrator block standing in
that repository can run it as its turn starts, because the CLI runs `git status`
itself before the model does anything. Clearing `UF_CHAT_GID` puts the
chat back on the agents' `HOME` along with removing the group.
`docs/agent/security/chat-child-config-files.md` has the measurements.

**This app can now put a hook on that path itself, and it ships off.**
Settings → *Read guard* generates a small plugin directory of this app's own —
a `PreToolUse` hook that refuses a whole re-read of a file the session has
already read, and a whole read past a token cap — and hands it to every work
cycle on the same `--plugin-dir` list the vault skill rides. It only ever
refuses, never grants, which is what bounds everything that follows. The code
is written root-owned and `0755` under `/run`, so every agent uid can read it
and none can rewrite it: a sibling able to edit that script would be on the tool
path of every call another run makes. What agents *do* write is the ledger
beside it, in a separate world-writable directory carrying the sticky bit, so
one run cannot unlink or replace another's by name. What a sibling can still do
is write into a ledger whose session id it guessed, and the worst that buys is a
read refused in a run that was not asking for it — which that run gets around
with a ranged read, because a ranged read is always allowed. One thing to know
before you weigh any of that: whether the CLI registers a plugin's *hooks* at
all, as opposed to its skills, has never been observed here, so switching this
on may do nothing whatever. `docs/verification.md` carries what would settle it.

## Everything else

- Compose binds to **`127.0.0.1:3000`**, not `0.0.0.0`. `UF_BIND_ADDRESS` moves
  it, and moving it is three settings rather than one: `UF_AUTH_TOKEN` set,
  `UF_ALLOW_NO_AUTH` blank, and `UF_COOKIE_SECURE` at `0` rather than `1` unless
  there is TLS in front. On a LAN that is a shared secret crossing plain HTTP —
  defensible on a network you control, not a substitute for TLS, and never on an
  interface a router forwards to.
- Set `UF_AUTH_TOKEN` (`openssl rand -hex 32`). Leaving it blank makes the
  server refuse to start; the only way past that is `UF_ALLOW_NO_AUTH=1`, which
  runs with no authentication and puts a banner on every page saying so. That
  is more than "anyone who can reach the port": every agent this app runs
  reaches it over the container's loopback, so with no token an agent's `curl`
  can start runs, change settings and land branches. What still holds without
  a token is the cross-origin check — a change the browser marks as posted from
  another page, such as an agent's dev server on another `localhost` port, is
  refused — and the `Host` allowlist under it: a request that arrived at a name
  this install does not serve is turned away, so a page that rebinds its own
  hostname to this machine's address has no name to rebind to, and adding
  `x-forwarded-host` to its request — which such a page can do, being
  same-origin — does not give it one. Reaching a
  no-token install by a hostname of your own therefore means setting
  `UF_PUBLIC_URL` to it. A
  token shorter than 32 characters starts, with a warning at every boot and
  above the dashboard's meters once signed in: the limits below bound how fast
  it can be guessed, not whether.
- **`/api/login` is rate-limited.** Ten consecutive failures from one address
  lock that address out for 15 minutes; 100 failures across every address lock
  sign-in install-wide for 60 seconds, which is what still bounds an attacker
  with many addresses. The address is read `UF_TRUSTED_PROXY_HOPS` entries from
  the right of `X-Forwarded-For`, so set that to the number of proxies in
  front; at the default of 0 no header is trusted and only the install-wide
  limit applies. A locked-out attempt answers exactly what a
  wrong token answers, with a `Retry-After`, and the sign-in page reads the
  status and that header to say it is locked and until when, rather than
  "Invalid token". Failures are kept in the database
  and **Settings → Failed sign-ins** shows the count and when they started and
  stopped. A correct token clears both counters.
- The `uf_session` cookie is a **signed session handle, not the token**: 32
  random bytes naming a row in `auth_sessions`, plus an absolute 24-hour expiry,
  signed with a key derived from `UF_AUTH_TOKEN` through 600,000 rounds of
  PBKDF2, so a captured cookie is a slow test of a guessed token rather than a
  one-HMAC one. A long token is out of reach either way; this is what is left
  between a cookie and a short one. It cannot be replayed as a bearer credential, and
  **Settings → Sign-in** ends one session or all of them without a restart.
  `Secure` is set whenever the request reached the app over HTTPS
  (`x-forwarded-proto` first, then the URL); `UF_COOKIE_SECURE=1`/`0` overrides
  it either way for a terminator that sets no header, or for loopback.
  One limit worth knowing: the gate runs in the edge runtime and cannot read the
  database, so a revoked session's cookie — if somebody *captured* it — stays
  valid until its own expiry. Rotating `UF_AUTH_TOKEN` invalidates every cookie
  at once, and still costs a restart.
- Folder input is resolved and containment-checked **before** filesystem access,
  and again after symlink resolution. `../`, absolute paths, and symlinks out of
  the tree are all rejected.
- With several workspaces mounted, containment is checked against **one mount at
  a time**, never their union, so a path valid in one workspace is rejected in
  another. That decides which folder a run may be *given*; it does not confine
  what the agent's shell can then touch — see "What an agent can still reach".
- The agent is spawned with an argument array and **no shell**, so a prompt
  containing shell metacharacters is inert.
- `bypassPermissions` lets the agent run any command in the mounted folder
  without asking. The UI warns; the default is `acceptEdits`.
- A run's telemetry exporter authenticates with a capability minted for that
  run and revoked when it ends, never with `UF_AUTH_TOKEN`. It used to carry
  the app's master token, in the agent's own environment, in a variable `env`
  prints. The ingest route is exempt from the shared-secret gate and checks
  that capability itself — as `/api/mcp` does, and for the same reason.
- **A credential-free request to `/api/mcp` is refused without writing to the
  audit log.** That is deliberate and it is the one place a request is
  mutating-shaped and not audited. `request_log` keeps its newest 20,000 lines
  and evicts on every insert, so a row written for a request that passed nothing
  is a lever on the table: twenty thousand refusals, and every line naming a run
  that was started or a sign-in that failed is gone. The refusal is logged to
  stdout instead — visible to whatever reads your container logs, and out of
  reach of the cap. A tool call refused under a capability that *is* valid is
  audited as before.
- A GitHub token reaches two kinds of agent child: a work cycle, which gets its
  repository's token (next bullet), and a chat turn or orchestrator block, which
  gets the install-wide `UF_GITHUB_TOKEN` (*What an agent can still reach*).
  The reviewer does not get one (it cannot write), and neither does the git this
  app runs itself — `worktree add` and `merge` execute hooks the repository
  controls — with three exceptions, the only git this app runs that reaches the
  network, each handed the repository's token for that call alone on a
  person's press. Deliver's `git push` publishes a run's branch, and refuses
  one whose history carries a file seeding copied in from your checkout. The
  project view's push sends your checkout's current branch to its configured
  upstream as a fast-forward, and only the commit the page showed, after
  asking the remote where that branch is; its fetch fetches that upstream's
  remote. All three refuse unless every URL git would use is an
  `https://github.com/` one after git's rewrites — for a push, the push URL,
  which a `pushurl` or `pushInsteadOf` can send somewhere the fetch URL does
  not say, and exactly one of it — because any other transport runs a program
  your repository's config can name, with the token in its environment. The
  credential helper is scoped to `https://github.com`, so another host asking
  for credentials gets none. None of them runs while your repository's own
  configuration (`.git/config`, `config.worktree`, or a file either includes)
  sets any `http.*` key or a remote's `proxy`: `http.proxy` would send the
  https push through a host the repository names, and `http.sslVerify=false`
  or an `http.sslCAInfo` it supplies would let that host read the request,
  token included, and a work cycle can write all of them. The press is
  refused with the keys named; `git config --show-origin --get-regexp
  '^(http|remote)\.'` lists them. The same settings in your global or
  system git configuration are honoured, so a proxy this host needs to reach
  GitHub belongs there, and so does a harmless key such as `http.postBuffer`
  if the press should run with it. A key written in the moment between that
  read and the push is not caught.
- *Which* token a work cycle gets is chosen from the repository it is working
  in. `UF_GITHUB_TOKENS` maps a folder to a credential; a run in that folder
  gets that one and no other, and a folder no entry names falls back to
  `UF_GITHUB_TOKEN` — blank there means no credential rather than a wide one.
  This narrows what a run is handed, not what it can read: every work cycle is
  one uid and the token is in each cycle's environment, so while a run is
  working, a run in another repository can read its token out of `/proc`
  (*What an agent can still reach*). Nor does it narrow the helper, which still
  answers for `github.com` as a whole, so the token you name has to be scoped
  on GitHub's side too. The chat and an orchestrator block never get a
  `UF_GITHUB_TOKENS` entry, only `UF_GITHUB_TOKEN`. The withholding above is by
  namespace, so `UF_GITHUB_TOKENS` never reaches the reviewer or this app's own
  git either.
- **With `UF_WEBHOOK_URL` set, the container makes a new outbound connection, to
  a host you name.** One POST per run ending that needs a person, signed with
  `UF_WEBHOOK_SECRET`, carrying six fields and no task text, path, branch or run
  title. Whoever can write `.env` can aim those POSTs at anything the container
  can reach, `127.0.0.1` included — which adds no privilege over what that
  person already has (they can also change `UF_AUTH_TOKEN` or mount another
  folder), but it is the reason the target is an environment variable rather
  than a setting: `/api/settings` is reachable with the master token, and moving
  a webhook takes a restart instead. If you run controlled egress, this is the
  one host list you have to update.
- **With `UF_MODEL_DECIDER_URL` set, the container sends each proposed or
  emitted run's title and task to a host you name**, and starts the run on the
  model id that comes back. This is the one outbound connection that carries
  task text, so point it only at a service on your own machine — the
  LocalDecider project binds to the host's loopback, which a container on
  Docker Desktop reaches as `host.docker.internal`. The answer is checked
  against Settings → Models before it is used, so a compromised decider can
  move a run to a dearer enabled model and no further: every budget and window
  guard still applies, and it never touches a permission mode, an isolation
  choice or whether a run starts. Environment-only for the webhook's reason.
