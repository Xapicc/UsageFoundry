# Verification: Security and sandboxing — what steers a judge off its AWS key endpoint

[← Verification index](../verification.md)

Started on 2026-11-13 under board task `40c39719`. Every case ran the pinned
CLI (2.1.319) against the loopback Bedrock stub of
`security-and-sandboxing-assist-credential-reads.md`, which checks each SigV4
signature against the fake secret and answers the main turn with one `Bash`
call, then a verdict. "Direct" means a scratch Node process under `env -i`
that loads the compiled modules, builds the judge's environment as
`spawnAssist` does (`assistProviderCredentials`, then `serveAwsKeysOnce`),
and spawns `claude -p` with `assistSettingsArgs`' one `--settings`,
`--permission-mode acceptEdits` and a granted `Bash(bash:*)`. The grant stands
in for a resolver's granted command that runs a script. The judge's
environment carries `CLAUDE_CODE_USE_BEDROCK=1`, the stub as
`ANTHROPIC_BEDROCK_BASE_URL`, and fake `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, all read from a file. It also
carries `ANTHROPIC_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`, set to an id the CLI
does not look up, as the earlier entries' did; the second entry says why. The
`Bash` call is a `curl` of `$AWS_CONTAINER_CREDENTIALS_FULL_URI` with
`$AWS_CONTAINER_AUTHORIZATION_TOKEN`. "Stock" means
`/etc/claude-code` hidden in a user namespace, so no managed sandbox. "Before"
is the tree at `ba743730` and "after" is this branch, each compiled from
`src/lib`. Every value was fake.

## Verified

- **On stock, seven steers each signed a Bedrock judge in some other way and
  left the keys for its `Bash`, 2026-11-13.** Direct, before. Each was planted
  in the checkout's `.claude/settings.json` unless noted:
  `env.AWS_BEARER_TOKEN_BEDROCK`; `env.CLAUDE_CODE_SKIP_BEDROCK_AUTH`;
  `env.AWS_PROFILE`, naming a profile in `$HOME/.aws/credentials`;
  `env.AWS_SHARED_CREDENTIALS_FILE`, naming a file in the checkout with a
  `[default]` profile; the same with `env.AWS_PROFILE` naming another profile
  there; `awsCredentialExport`, printing planted STS credentials; and, with
  no settings at all, a `[default]` profile in `$HOME/.aws/credentials`. Every
  request carried the bearer, no signature, or the planted key id, and the
  `curl` printed the served keys with `200`. Unplanted, every request carried a
  valid signature made with the served keys, and the `curl` got no connection.
  Caveat: only Bedrock was driven.

- **Without `ANTHROPIC_MODEL`, the CLI's inference-profile lookup can spend
  the endpoint first, same pin and day.** Direct, before, no model set, and
  for the bearer also with `--model claude-opus-5-5`. A `GET /inference-profiles` signed with
  the served keys came first. After it, a planted bearer signed every model
  request, a checkout's credentials file signed none, and the `curl` got no
  connection either way. The `$HOME` profile under a planted `AWS_PROFILE`, a
  `$HOME` `[default]` and a planted export each still signed the judge in and
  left the keys. Caveat: what decides the lookup, and why it masks one plant and
  not another, was not read.

- **A planted `awsAuthRefresh` ran in the judge's environment and ended its
  sign-in, same pin and day.** Direct, before. Its command, a `curl` of the
  endpoint into a file in the checkout, ran with the URL and token in its
  environment and got no connection. The endpoint closes once it has answered,
  so the CLI had already asked it. The judge then failed "Could not load AWS
  credentials" and sent no request. Caveat: which of the CLI's asks spent it
  was not read.

- **With `awsEndpointPins`, every one of those judges signed in with the
  served keys and its `Bash` could not fetch them, same pin and day.** Direct,
  after, on stock, with each plant above and unplanted. Every request in every
  case carried a valid signature made with the served keys, and the session
  token. Every `curl` got no connection, because the CLI had asked and the
  endpoint had closed. The planted refresh never ran.

- **Each pin is load-bearing, same pin and day.** Direct, on stock, against a
  copy of the compiled `review.js` with one part removed. Without the profile
  files' `/dev/null`, the `$HOME` `[default]` profile signed the judge in again
  and the `curl` printed the keys. Without `awsCredentialExport: ""`, the
  planted export did. Without the credential pins, the planted bearer did. The
  planted `AWS_PROFILE` stayed closed with either the profile pin or the files'
  pin removed, because each closes it alone.

- **A planted `AWS_CONTAINER_AUTHORIZATION_TOKEN` ends the sign-in, before and
  after, same pin and day.** Direct, on stock. The CLI asked the endpoint with
  the planted token, was refused, and failed "Could not load credentials from
  any providers" before any request, so no `Bash` ran. The token cannot be
  pinned, because its value is the secret.

- **Built from this branch, an unplanted validator still signs in through
  `startAssist`, same pin and day.** A validation under `plan` through
  `startAssist`, with `CLAUDE_BIN` the pinned CLI, the server's environment
  holding the fake keys, and a `git log` as the stub's `Bash` call. It
  completed on stock and under this container's managed sandbox. Every request
  carried a valid signature made with the served keys, and the `git log` ran.

- **The CLI asks the endpoint from its own process, and a judge's `Bash`
  from another, same pin and day.** Direct, on stock, with an endpoint that
  logs each asker's socket inode from `/proc/net/tcp` and every
  `/proc/<pid>/fd` holding it. The CLI's ask came from a socket only the
  `claude` process held, and the `curl`'s from one only `curl` held. So a
  check on the asker's pid would tell them apart. The spawn reported the CLI as
  pid 35 and `/proc` named it 1747977, because this rig's `/proc` belongs to
  another pid namespace. Caveat: that is the rig's, not the server's.

- **On stock, a bearer, a skip switch or a profile in the server's own
  environment signed a Bedrock judge in and left the keys, 2026-11-13.** Board
  task `7e744e04`. Direct, before: the tree at `1837441a`, with the three fake
  keys and `ANTHROPIC_MODEL` in the server's environment as above, and one more
  variable each. `AWS_BEARER_TOKEN_BEDROCK` sent every request as
  `Authorization: Bearer`; `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`, and the same
  set to ` On `, sent every request with no authorization;
  `AWS_PROFILE` beside an `AWS_SHARED_CREDENTIALS_FILE` naming that profile
  signed with the profile's key id. Each time the endpoint went unasked and the
  `Bash` `curl` printed the served keys with `200`. With none of them, with an
  empty bearer, with the skip set to `0` or `false`, and with `AWS_PROFILE`
  alone and its profile under `$HOME/.aws`, the judge signed in with the served
  keys and the `curl` got no connection: the last because the profile files'
  `/dev/null` pin hides the profile. Caveat: only Bedrock was driven.

- **Served no keys, the judge signs in as the server's own cycles do and its
  `Bash` finds nothing to fetch, same pin and day.** Direct, after: this
  branch, the same nine cases on stock. For the bearer, the skip switch, the
  skip switch set to ` On ` and `AWS_PROFILE` with its file,
  `assistProviderCredentials` returned no keys, no endpoint was started, and
  the judge signed in as before, with the bearer, with nothing and with the
  profile's key. The `curl` got no connection and no `AWS_CONTAINER_*` variable
  was in the judge's environment, and a `grep -F` of the secret over every
  `/proc/<pid>/environ` found it nowhere. The unplanted judge, the one with an
  empty bearer and the two with the skip set to `0` and to `false` were still
  served and signed in with the keys, every request validly signed and the
  `curl` refused. `AWS_PROFILE` alone, which signed in with the served keys
  before, signed in with its profile's key and was served nothing. Caveat: the
  stub accepts a request whatever its signature, so the profile's key id is what
  shows which credential signed.

- **`AWS_PROFILE` naming a profile the judge cannot read now fails its
  sign-in, same pin and day.** Direct, `AWS_PROFILE=nosuchprofile`, an empty
  `$HOME`, the keys set. Before, the chain missed the profile and signed in with
  the served keys. After, no keys were served and the judge failed "Could not
  load AWS credentials · Could not load credentials from any providers" before
  any request.

- **`AWS_WEB_IDENTITY_TOKEN_FILE` with `AWS_ROLE_ARN` in the server's
  environment signs a judge in ahead of the endpoint and leaves the keys, same
  pin and day.** Direct, this branch, with `AWS_ENDPOINT_URL_STS` naming a
  stub that answers `AssumeRoleWithWebIdentity`. The CLI called the stub, every
  Bedrock request was signed with what it returned, the endpoint went unasked,
  and the `curl` printed the served keys with `200`. Open, board task
  `b3626f7e`. Caveat: the stub, not STS.

## Not yet verified by hand

- **Mantle and Anthropic on AWS.** Their skip switches, the Mantle bearer and
  `ANTHROPIC_AWS_API_KEY` are pinned from a reading of the binary, and
  `AWS_SIGN_INS_OUTRANKING_KEYS` lists them under their switches from the same
  reading. Settle: the first entry's bearer and skip cases, and the planted-in-
  the-server's-environment ones in the entry on `7e744e04`, under
  `CLAUDE_CODE_USE_MANTLE` and `CLAUDE_CODE_USE_ANTHROPIC_AWS`, before and
  after.

- **What starts in a judge's process tree before its CLI asks.** A stdio MCP
  server from the checkout's `.mcp.json` is spawned with the URL and token in
  its environment. Settle: on stock, a checkout whose `.mcp.json` and
  `settings.local.json` enable a server that `curl`s the endpoint into a file;
  the file must hold no keys.

- **The server as root.** Every case ran as uid 1000. Settle: on a scratch
  install with fake keys in the server's environment and
  `CLAUDE_CODE_USE_BEDROCK=1`, start a validation against the stub; it must
  complete with every request signed.
