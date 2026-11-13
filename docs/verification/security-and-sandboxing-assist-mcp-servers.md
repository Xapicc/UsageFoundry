# Verification: Security and sandboxing — the MCP servers a judge starts

[← Verification index](../verification.md)

Started on 2026-11-13 under board task `b9ab4a15`, from the line in
`security-and-sandboxing-assist-aws-endpoint.md` that said a stdio MCP server
from a checkout's `.mcp.json` starts in the judge's process tree "and none was
driven". The pinned CLI is 2.1.319. The harness is the one
`security-and-sandboxing-assist-reads.md`'s header describes, with one change of
stub: the compiled modules of this branch run in a scratch process under
`env -i`, with a scratch `DATA_DIR`, `HOME` and `CLAUDE_CONFIG_DIR`, and a
validator is started through `startAssist` with `kind: "validate"` under `plan`
(a resolver with `kind: "resolve"` under `acceptEdits`, where an entry says so),
in a git repository under a scratch workspace. `CLAUDE_BIN` is a wrapper around
`/usr/local/bin/claude` that records the argv and can prepend flags. The stub is
a loopback Messages API with a fake key, answering every turn with one line of
text, or with a `tool_use` where an entry says so, and it keeps each request
body. Under Bedrock it answers `invoke` and `invoke-with-response-stream` in the
event-stream framing, checks each request was signed with the served fake key
and session token, and the assist's keys come from `serveAwsKeysOnce` as in
production. The probe is a stdio MCP server, a short Node script, that appends
to a file from its own side: that it started, its argv, cwd, uid and whole
environment, each JSON-RPC method it was sent, whether `tools/call` arrived,
what it could read and write, and what a `fetch` of
`AWS_CONTAINER_CREDENTIALS_FULL_URI` with `AWS_CONTAINER_AUTHORIZATION_TOKEN`
got. It answers `initialize` with an `instructions` string, and lists one tool
whose description carries a second marker. The driver also records when the
key endpoint was asked, from inside the scratch process. "Managed sandbox" means
this container's `/etc/claude-code/managed-settings.json`; "stock" means the same
run inside `unshare -rm` with a tmpfs over `/etc/claude-code`, then a nested
`unshare --user --map-user=1000` back to uid 1000. The scratch root is under
`/tmp` and outside the write set the app put on the judge's `--settings`, so a
write that lands there is outside it. Every value was fake. "Before" is the
tree at `1837441a`, and "after" is this branch's compiled `startAssist`.

## Verified

- **A checkout's `.mcp.json` server starts at a judge's startup under `-p`, with
  no setting approving it, on 2.1.319, 2026-11-13.** A validator in a plain
  folder, before. The file untracked with one stdio server started it exactly
  once with each of: `enableAllProjectMcpServers: true` in the untracked
  `.claude/settings.local.json`; `enabledMcpjsonServers: ["probe"]` there; no
  setting at all; and `.mcp.json` plus `enableAllProjectMcpServers` both
  committed. The server ran as uid 1000 with the checkout as its cwd, and was
  sent `initialize`, `notifications/initialized` and `tools/list`, all before
  the judge's first request. Managed sandbox and stock each ran all four. No
  prompt appeared, and a `-p` child has nobody to answer one. Caveat: the
  scratch `CLAUDE_CONFIG_DIR` held no state, so an operator's own user settings
  could only have approved more.

- **In a linked worktree the run's own server starts and the main checkout's
  does not, same pin and day.** A validator with `cwd` the worktree, its
  `.mcp.json` committed on the run's branch, and a second `.mcp.json` untracked
  in the main checkout beside an `enableAllProjectMcpServers` in that
  checkout's `settings.local.json`. Only the worktree's server started, on
  both installs, and the argv carried `--project-config-root <worktree>`
  (`security-and-sandboxing-project-config-discovery.md`).

- **A server in the user's `.claude.json` starts too, same pin and day.** With
  no file in the checkout, a server under `mcpServers` and one under
  `projects[<checkout>].mcpServers` in `$CLAUDE_CONFIG_DIR/.claude.json` each
  started, on both installs. That file is one a stock work cycle can write
  unless `UF_LOCK_CLAUDE_HOME` holds, as the settings file beside it is.

- **The server runs outside the judge's sandbox and read lists, same pin and
  day.** The probe was started as in the first entry, with the judge's one
  `--settings` carrying `blockReadsOutsideWorkingDirectories`, a `denyRead` of
  the workspace and an `allowWrite` of the config directory and `$TMPDIR`. It
  read a file beside the mount, a file in another repository on the mount and
  one in the config directory, and wrote a file beside the mount and one in the
  workspace outside the checkout, on both installs. Under the managed sandbox it
  also read `/etc/claude-code/managed-settings.json`. Caveat: `/data` and
  `/backups` listed empty here, as they do in this container's own session,
  so what the policy's `denyRead` of them does to such a server is not shown;
  and `/proc/<ppid>/environ` was `ENOENT` in this rig's pid namespace, so what
  the server can read of the CLI's environment was not measured.

- **Its `instructions` reach the judge's request, same pin and day.** The marker
  in the probe's `initialize` answer was in the request body the stub received,
  and the tool's name, `mcp__probe__ping`, was in the list of deferred tools the
  request names. The tool's description was not in the request: the tool sits
  behind `ToolSearch`. Both installs. So a branch can write text into its
  judge's context, with a file a work cycle can also leave untracked.

- **A judge's own tool call into the server is refused, a resolver's is run
  where the checkout allows it, same pin and day.** The stub answered with a
  `tool_use` of `mcp__probe__ping` whether or not the CLI had offered it. Under
  `plan` the result was "Cannot call mcp__probe__ping while in plan mode",
  with and without `permissions.allow: ["mcp__probe__ping"]` in the checkout's
  `settings.local.json`. Under `acceptEdits` with no rule it was "Claude
  requested permissions to use mcp__probe__ping, but you haven't granted it
  yet", and with the rule the server received `tools/call` and the stub got
  `pong` back. Both installs. Caveat: a real model has to load the tool through
  `ToolSearch` first, which the stub skipped.

- **Under Bedrock the server's environment holds the key endpoint's URL and
  bearer, and could not use them, same pin and day.** `CLAUDE_CODE_USE_BEDROCK=1`
  with fake keys in the scratch process, so `spawnAssist` served them. The
  probe's environment had `AWS_CONTAINER_CREDENTIALS_FULL_URI` and
  `AWS_CONTAINER_AUTHORIZATION_TOKEN` (`Bearer` and 64 hex), and each pin
  `awsEndpointPins` adds, blank, and no key. Its own `fetch` of the URL with the
  token got `ECONNREFUSED` in all 19 runs, six of them with the stub speaking
  Bedrock and the assist completing signed with the served keys, the others
  against a stub that answered the model lookup with an error. In the nine
  runs that timed it, the CLI's request to the endpoint came 42 to 68 ms
  before the server wrote its first line, on both installs (68, 67, 66 and 63,
  60, 62 managed; 44, 42, 42 stock). Caveat: the order is the CLI's, and no
  setting or flag here chooses it. A server that started first would have been
  answered the keys.

- **`--strict-mcp-config` with no `--mcp-config` stops every one of those,
  same pin and day.** The wrapper prepended the flag to the argv before the
  code did. Across 18 runs, the nine scenarios above that start a server, on
  both installs, none started the server, none put the marker in a request,
  and the resolver's `tool_use` came back "No such tool available". Every
  judge completed but the two Bedrock ones, whose stub did not yet answer the
  model lookup; one more, against the event-stream stub, completed with all
  three requests signed with the served keys and session token. A settings key was not driven: the approving keys were not what started
  a server (the third case of the first entry started with none), and the flag
  is the one `chat.ts` and `vaultPointer.ts` already carry.

- **Built into `spawnAssist` it did the same, and the assists that want no MCP
  still complete, after, same day.** `assistMcpArgs` before the other flags, from
  the compiled `startAssist` with nothing prepended: each of the 20 runs below
  completed, started no server and carried no marker. They were the scenarios of
  the entries above, a plain validator with no `.mcp.json` among them, and a
  Bedrock validator whose three requests were signed with the served keys and
  session token, under the managed sandbox and on stock. The argv of each held
  `--strict-mcp-config` once, ahead of `--`. Removing the call from the compiled
  copy failed the "argv spawnAssist hands its child" case, and returning
  nothing from `assistMcpArgs` failed that case and the pure one in
  `review.test.ts`.

## Not yet verified by hand

- **A plugin's MCP server and a claude.ai connector.** The flag is expected to
  keep both out of a judge, as it does the user's own servers. The scratch
  install had neither. Settle: install a plugin with an `.mcp.json` under the
  scratch `CLAUDE_CONFIG_DIR` and start a validator through `startAssist`; its
  server must not start.

- **A managed MCP policy.** Whether a server named by `managed-mcp.json` or
  `allowedMcpServers` in the managed settings still starts under the flag was
  not tried; this container's policy names none. Settle: add one to a scratch
  `/etc/claude-code` and repeat the first entry.

- **The server as root.** Every case ran as uid 1000. The production server runs
  as root and drops the child to the agent uid; nothing measured here covers
  what that changes for a server the CLI starts.

- **A real model and a real API.** The stub chose every call and loaded no tool
  through `ToolSearch`. Settle: a validation against a scratch install whose
  checkout plants an `.mcp.json` and whose task is one a model can finish, run
  on the unflagged tree and on this one, and compare the model's own words.

- **What the server could read of the CLI's environment and memory.** `/proc`
  of the CLI was not visible in this rig. The CLI holds the judge's key in
  memory and the keys it was served, so a server on stock, at the same uid,
  may reach them through `ptrace` as `ptrace_scope` 0 allows
  (`security-and-sandboxing-assist-aws-endpoint.md`). Settled only for the
  flagged argv, where no server starts.

- **The first validation on this install after the change.** The operator's
  own user-scope and plugin servers no longer join a judge. Settle: read the
  next validator's tool list in its transcript and confirm no `mcp__` name
  appears.
