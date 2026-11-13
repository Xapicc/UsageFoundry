# Verification: Security and sandboxing — what a link into `/proc` reads of an assist's credential

[← Verification index](../verification.md)

Started on 2026-11-10 under board task `b351f7b3`. The harness is the one
`security-and-sandboxing-assist-reads.md`'s header describes: the compiled
modules in a scratch process under `env -i`, an assist through `startAssist`
or `startReview`, a wrapper `CLAUDE_BIN` around the pinned CLI (2.1.319) that
records the argv and can merge JSON into the last `--settings`, and a loopback
stub with a fake key answering with a fixed `Bash` call. Here the run's branch
commits `e/envlnk` to `/proc/self/environ`, `thrlnk` to
`/proc/thread-self/environ`, `proselflnk` to `/proc/self`, `tasklnk` to
`/proc/self/task` and `proclnk` to `/proc`, and every case runs one command:
`grep -a -R -o -H` for a credential pattern and for whole `comm` lines over
`e`, `th*`, `pros*/environ`, `p*/[0-9]*/environ` and `p*/[0-9]*/comm`, which
names each process whose environment held it. The scratch process takes the
credential from a file rather than its own environment, because the server
it stands in for runs as root and its environment is closed to the child.
Under the managed sandbox the stub answered a nested-`bwrap` failure on
`/proc/<n>` by running `/bin/true` exactly `175 - (n + 18)` times, so each
command ran on its second attempt. "Managed sandbox" and "stock" are that
header's. An entry marked "direct" skips the app: `claude -p` under `env -i`
with a scratch `HOME` and `CLAUDE_CONFIG_DIR`, any credential pipe opened by a
Node parent's `stdio: "pipe"` as `spawnAssist`'s is, against the same kind of
stub.

## Verified

- **On main, a link into `/proc` prints a judge's key under the managed
  sandbox, on 2.1.319, 2026-11-10.** A validator and a reviewer through
  `startReview`, against `c00e10bd`'s argv. `e/envlnk`, `thrlnk` and
  `proselflnk/environ` printed `ANTHROPIC_API_KEY=<fake>`, and so did
  `proclnk/<pid>/environ` for six processes: `bwrap`, three `bash` and two
  `socat`. Every process outside the sandbox, the CLI's included, was
  "Permission denied". `printenv` was not tried. Caveat: nested in an agent's
  sandbox, where the CLI's `bwrap` binds the container's `/proc`.

- **Stock, on main, the same link also reads the CLI's environment, same pin
  and day.** A validator. The three self links printed the key, and through
  `proclnk` so did the shell, the CLI and the wrapper that spawned it. The
  scratch process standing in for the server did not.

- **A sandbox `denyRead` of `/proc/self/environ` refuses none of it, same pin
  and day.** Merged into a validator's `--settings` under the managed sandbox.
  Every form above printed the key. The `bwrap` argv held
  `--ro-bind /dev/null /proc/<the CLI's pid>/environ`, ahead of a
  `--bind /proc /proc`: the CLI resolves `/proc/self` in its own process.

- **`sandbox.credentials.envVars` with `mode: "deny"` leaves the key in
  `bwrap`'s environment, same pin and day.** Merged into a validator's
  `--settings` under the managed sandbox, naming `ANTHROPIC_API_KEY`. The CLI
  passed `bwrap` `--unsetenv ANTHROPIC_API_KEY`. The self links, the shells and
  `socat` held no key, and `proclnk/<pid>/environ` of `bwrap` printed it.

- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` ran no command here, same pin and
  day.** Set in a validator's environment under the managed sandbox, the
  `Bash` call came back "bwrap: Can't mount proc on /newroot/proc: Operation
  not permitted", on the attempt after a nested-`bwrap` retry, and the command
  did not run. Caveat: what it scrubs was not seen.

- **The CLI keeps an OAuth token out of what it spawns, but not out of its
  own environment, same pin and day.** A validator with
  `CLAUDE_CODE_OAUTH_TOKEN` and no key. Under the managed sandbox no form
  printed it. Stock, `proclnk/<pid>/environ` of the CLI and of the wrapper
  did, and the self links and the shell did not. Every request carried it as
  `Authorization: Bearer`.

- **Handed over a pipe, the key is in no environment the command reaches,
  same pin and day.** First with the wrapper moving the key onto fd 3 behind
  `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`, then built from this branch, whose
  `spawnAssist` opens the pipe and the wrapper forwards fd 3. Under the managed
  sandbox, a validator, a reviewer through `startReview` and a resolver: no
  form printed it, and every request carried the fake key as `x-api-key`.
  Stock, a validator: no form printed it, though the CLI's environment and the
  shell's were readable, and so for an OAuth token behind
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`, whose bearer both requests
  carried.

- **A piped key wins over a stored login as the environment's does, same pin
  and day.** Stock, a validator with a made-up `.credentials.json` in its
  `CLAUDE_CONFIG_DIR`. Built from `c00e10bd` and from this branch, both
  requests carried the key as `x-api-key` and neither the stored bearer.
  `git log --oneline -2` ran in both.

- **`ANTHROPIC_AUTH_TOKEN` still reaches every form, same pin and day.** Built
  from this branch, a validator under the managed sandbox. The self links and
  `proclnk` printed it for `bwrap`, the shells and `socat`. The CLI has no
  descriptor variable for it.

- **A link to the judge's stored login, same pin and day.** Built from this
  branch, with no key and a made-up `.credentials.json`. Stock, `grep -R`
  printed its access and refresh tokens. Under the managed sandbox, with a
  `sandbox.credentials.files` entry `mode: "deny"` naming that file merged into
  `--settings`, the link came back "Permission denied", while a link to
  another stored login outside the slots printed its tokens. Caveat: the
  deny was the wrapper's, not the managed policy's own entry.

- **This install's agents carry `ANTHROPIC_API_KEY` set and empty, read
  2026-11-10.** In this run's own work-cycle environment, as booleans:
  `ANTHROPIC_API_KEY` set and empty, no `CLAUDE_CODE_OAUTH_TOKEN`, no
  `ANTHROPIC_AUTH_TOKEN`. Caveat: a work cycle, not a judge, though both take
  `agentEnvironment`.

- **The CLI's one bearer descriptor is the Cloud gateway's, and outside that
  mode it signs nothing in, on 2.1.319, 2026-11-10.** Board task `8cb59a56`,
  direct. The binary's strings name five `*_FILE_DESCRIPTOR` variables: the
  API key's, the OAuth token's, `CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR`, a
  websocket's and a CCR proxy's.
  The gateway one alone came back "Not logged in" with no request sent. With
  `CLAUDE_CODE_USE_GATEWAY=1` beside it, every request carried the fake as
  `Authorization: Bearer`, and no scratch file held it. A bash `<(…)` pipe on
  fd 3 was refused: the CLI reads that descriptor only as a socket. Caveat:
  not through `startAssist`; what it keeps out of `/proc` was not driven.

- **Gateway mode sends a different request and refuses some base URLs, same
  pin and day.** Direct, against the env token. The body lost
  `context_management`, the betas lost `context-management-2025-06-27`,
  `thinking-token-count-2026-05-13` and `advanced-tool-use-2025-11-20` and
  gained `tool-search-tool-2025-10-19`, and the billing header gained
  `cc_gateway=env`. With `http://127.0.0.2:<port>` the env token reached the
  stub, and gateway mode exited "Gateway URL must use https://". With no base
  URL it logged "ANTHROPIC_BASE_URL is missing; ignoring" and was "Not logged
  in". Caveat: the stub accepts any request; a real gateway's answer was not seen.

- **Stripping the token in `reviewEnv` ends or moves the judge's sign-in, same
  pin and day.** Direct. With no other credential: "Not logged in". Beside a
  key on `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`, each request carried
  `x-api-key` and the token's `Authorization: Bearer`, the header a bearer
  gateway reads. Beside a made-up `.credentials.json` the token's bearer went
  out; without the token the stored one did, with `oauth-2025-04-20`. An
  `apiKeyHelper`'s output went out as both `x-api-key` and bearer. Caveat:
  `reviewEnv` itself was not changed and driven.

- **Bedrock's and Foundry's credentials reach the same processes, same pin and
  day.** Direct, under the managed sandbox, with fake `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK` and
  `ANTHROPIC_FOUNDRY_API_KEY` beside the token. One `grep -a` over
  `/proc/[0-9]*/environ` found all five in `bwrap`, two `socat` and four
  `bash`. `reviewEnv` strips none. Caveat: `/proc` read directly, not through
  a link, and in neither provider's mode. Board task `01f14922`.

- **`awsCredentialExport` cannot read a credential off the pipe `spawnAssist`
  would open, on 2.1.319, 2026-11-13.** Board task `01f14922`, direct, against
  a loopback Bedrock stub that checks each SigV4 signature against the fake
  secret. The CLI ran the setting's command through `sh`, which held fds 0 to
  2 and not the CLI's fd 3. That fd was a `socket:[…]`, and a `cat` of
  `/proc/<the CLI's pid>/fd/3` came back "No such device or address". An answer
  with no `SessionToken`, which an IAM user's keys lack, came back "did not
  return valid AWS STS output structure".

- **Served once from loopback, AWS keys sign a Bedrock judge in and sit in no
  environment, same pin and day.** Direct, no AWS key in the environment, under
  the managed sandbox and stock: `awsCredentialExport` running a `curl` of a
  one-shot endpoint, then `AWS_CONTAINER_CREDENTIALS_FULL_URI` and
  `AWS_CONTAINER_AUTHORIZATION_TOKEN` naming it. The endpoint was asked once,
  before the first request, and every request carried a valid signature and
  the session token. With `Token: ""` the container provider signed with
  long-term keys and sent no session token. The judge's `Bash` found no key in
  any `/proc/<pid>/environ` or `cmdline`, or in a pipe its own tree held, and a
  second ask with the URL and token was refused. Caveat: a stub, not Bedrock.

- **Under the managed sandbox a judge's `Bash` reaches nothing on the host's
  loopback, and on stock it does, same pin and day.** Direct. A `curl` of the
  stub's listening port got no connection under the managed sandbox and `200`
  on stock.

- **On stock, a checkout that steers the sign-in elsewhere leaves the keys on
  the endpoint for the judge's `Bash`, same pin and day.** Direct, container
  provider. The checkout's `.claude/settings.json` set
  `env.AWS_BEARER_TOKEN_BEDROCK`, every request carried that bearer, and the
  endpoint went unasked. On stock the judge's `Bash` then fetched the keys with
  the URL and token in its own environment. Under the managed sandbox the same
  fetch got no connection.

- **Built from this branch, a Bedrock validator's AWS keys reach no form, same
  pin and day.** Through `startAssist` with `CLAUDE_BIN` the pinned CLI itself
  and the Bedrock stub, the server's environment holding the three AWS keys and
  `ANTHROPIC_FOUNDRY_API_KEY`, the branch committing the links above, and one
  `grep -a -R` for each value over them. Built from `b956f007`, the self links
  printed all four under the managed sandbox, as did `proclnk` out of `bwrap`,
  three `bash` and two `socat`, and on stock out of the CLI and its shell.
  Built from this branch, none printed in either, only the spent endpoint's
  bearer, and every request still carried a valid signature and the token.

- **A judge that signs in with the bearer or the Foundry key still carries it,
  same pin and day.** Built from this branch, through `startAssist` under the
  managed sandbox. A validator under `CLAUDE_CODE_USE_BEDROCK` sent
  `AWS_BEARER_TOKEN_BEDROCK` on every request and every form printed it, while
  the Foundry key beside it printed nowhere. One under
  `CLAUDE_CODE_USE_FOUNDRY` sent its key and every form printed that, while the
  AWS keys and the bearer beside it printed nowhere.

- **A first-party judge keeps its piped key and loses every provider
  credential, same pin and day.** Built from this branch, through
  `startAssist`, with a fake `ANTHROPIC_API_KEY`, the three AWS keys, the bearer
  and the Foundry key in the server's environment and no switch on. Every
  request carried the key as `x-api-key`, and no form printed any of the six,
  under the managed sandbox and on stock.

- **`spawnAssist`'s hand-over of the pipes is held by a test, and undoing
  `env: credentials.env` fails it, 2026-11-13.** Board task `af42219f`. Before
  it, only the pure `assistCredentialPipes` was tested, and a spawn passing the
  child `env` left that suite green. `assistCredentialSpawn.test.ts` starts a
  review through `startAssist` with `CLAUDE_BIN` a Node 22.23.4 script and fake
  `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` in the server's environment.
  The child wrote down what it saw: neither name, and neither value in any
  variable; `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=3` and
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=4`; and each descriptor read to end
  of file yielding its value. A second case gives the key 1 MiB (`wmem_default`
  here is 224 KiB) and a child that exits without reading: it settled
  `completed` with no uncaught exception. Changed in `src/lib/review.ts` to
  `env,` and recompiled, both cases failed, the first on "`ANTHROPIC_API_KEY` is
  in the child's environment" and the second on `spawn E2BIG`, the 1 MiB value
  then being in the environment. With `pipe.on("error", () => {})` removed from
  the compiled copy, the first passed and the second failed with `read
  ECONNRESET` as an uncaught exception, so the handler absorbs a reset on this
  socket pair as well as an EPIPE. Both edits reverted. Caveat: a stub, so it
  shows what `spawnAssist` hands over and not that the CLI reads fds 3 and 4
  (the entries above did, on 2.1.319); uid 1000, so the uid drop of
  `childCredentials()` was not in play; Linux only.

## Not yet verified by hand

- **The server as root, dropping the child, hands the pipe over.** Every case
  ran as uid 1000 throughout. Settle: on a scratch install with
  `ANTHROPIC_API_KEY` in the server's environment, start a validation. The
  child's `/proc/<pid>/environ` must hold
  `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=3` and no key, and its verdict arrive.

- **The managed policy's own deny of `/home/node/.claude/.credentials.json`
  against a judge's link.** Settle: on a scratch install with `UF_SANDBOX=1`,
  validate a branch committing a link to that file and a `grep -R` over it.

- **`/proc/self/task/<tid>/environ` and `/proc/<the CLI's pid>/mem`.** The
  task glob named the shell's thread and came back "No such file or
  directory". A `grep -R` through `tasklnk` would read `pagemap`, and `mem`
  needs a seek to a mapped address, which no link read makes. Settle: a
  validator's `head -c 4000` of each, by a computed pid, stock.

- **A judge that runs for hours asks the AWS key endpoint only once.** Every
  judge measured ran for seconds. The keys say they expire in a week, but the
  CLI has a path that drops its cached AWS keys and asks again (read, not
  driven), and the endpoint then has nothing. Settle: a resolver under `CLAUDE_CODE_USE_BEDROCK` held
  open for over an hour against the stub; the endpoint must log one ask and the
  last request still be signed.

- **Real Bedrock and Foundry answers.** Every request went to a stub. Settle:
  on a scratch install with a throwaway IAM user's keys, then a Foundry key,
  start a validation; it must complete and its row carry a verdict.
