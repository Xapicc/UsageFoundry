# Verification: Security and sandboxing — which other credentials a judge is spawned with

[← Verification index](../verification.md)

Started on 2026-11-13 under board task `ba50228f`, which took up the
credentials 2.1.319's own subprocess scrub list names that are not a
provider's. The harness is the one described in the header of
[security-and-sandboxing-assist-credential-reads.md](security-and-sandboxing-assist-credential-reads.md),
built from `1837441a` ("main") and from this branch: a validator through
`startAssist`, the branch committing the same links into `/proc`, one
`grep -a -R -o -H` for `fake[A-Z]*ba50228f[a-z]*` over them, and the server
reading its credentials from a file. `CLAUDE_BIN` was the pinned CLI itself,
and the stub was board task `4cc42d16`'s first-party stub without its sign-in
endpoints. The server's environment held a fake for each of the 65 names
`CREDENTIALS_NO_JUDGE_SIGNS_IN_WITH` lists, one for
`AWS_CONTAINER_AUTHORIZATION_TOKEN`, the piped `ANTHROPIC_API_KEY`, and a
control, `RIG_CONTROL`, which no list names. Every value carried the marker,
and none was put on a command line. The `grep` ran past the CLI's inline
limit, so each tally was read from the file the CLI spilled the result to.

## Verified

- **2.1.319's subprocess scrub list names 96 variables, and 65 sign no judge
  in, read 2026-11-13.** Read in the binary's strings, not driven. The `ci`
  array's other 31 are 19 provider credentials, each piped, scoped by a
  switch, served or left open, and 12 names whose value is a path or an
  endpoint a provider signs in through, such as
  `GOOGLE_APPLICATION_CREDENTIALS`. `ANTHROPIC_IDENTITY_TOKEN` is among the
  19: an OIDC-federation profile refuses to start without it or its file.
  `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` is read by a login path that says the
  token "was used for this attempt and cannot be used again", and
  `CLAUDE_CODE_MEMORY_API_TOKEN` is a memory host's bearer. `NPM_TOKEN` is not
  on the list. Caveat: minified code read by `grep`.

- **On main, a validator's links print 61 of the 65 and the container bearer
  under the managed sandbox, same pin and day.** `e/envlnk`, `thrlnk` and
  `proselflnk/environ` each printed 63 fakes: every one but the piped key and
  the four Claude feature tokens. `proclnk` printed the same 63 out of
  `bwrap`, the shells and `socat`. The validation completed, and each of its
  three requests carried the piped key as `x-api-key`. Caveat: nested in an
  agent's sandbox.

- **Stock, on main, the CLI's own environment prints all 66, same pin and
  day.** Through `proclnk`, the CLI's `environ` printed the 65, the bearer and
  the control. The self links and the shell printed the same 63 as under the
  sandbox, so the CLI keeps the four feature tokens out of what it spawns and
  not out of its own environment.

- **Built from this branch, none of the 66 prints from any form, under the
  managed sandbox or stock, same pin and day.** The same validator. The
  control printed from every form above, out of `bwrap`, the shells, `socat`
  and, stock, the CLI, and nothing else carrying the marker did. Each
  validation completed, and every request carried the piped key.

- **The new cases fail on main and pass here, and two mutations each fail
  one, same day.** This branch's compiled `review.test.ts` against
  `1837441a`'s compiled `review.js` failed two of the five
  `assistProviderCredentials` cases, and against this branch's passed all
  five. In the compiled copy, dropping `NODE_AUTH_TOKEN` from the list failed
  the fourth alone, and dropping the bearer's entry the fifth alone.

- **This install's server environment holds none of the 65, read
  2026-11-13.** `docker-compose.yml` has no `env_file`. Of the names its
  `environment:` lists, the scrub list names `ANTHROPIC_API_KEY` and
  `DISCORD_WEBHOOK_URL`, which `docker-entrypoint.sh` unsets before the server
  starts. This run's own environment, a work cycle's, built by `childEnv`
  from the same `agentEnvironment` and so carrying every stack's exports,
  held none of the 65, and its `ANTHROPIC_API_KEY` was empty. Caveat: the
  entrypoint's unset was read, not driven, and the server's own environment
  is root's and was not read.

## Not yet verified by hand

- **A Bedrock judge on ECS or EKS still signs in with the container
  provider's bearer.** Read, not driven. Settle: the stub's container
  endpoint answering only a fake bearer, and a validator built from this
  branch under `CLAUDE_CODE_USE_BEDROCK` with
  `AWS_CONTAINER_CREDENTIALS_FULL_URI` and `AWS_CONTAINER_AUTHORIZATION_TOKEN`
  on it and no AWS keys. Every request must carry a SigV4 signature made with
  the endpoint's keys.

- **The vault pointer's gate.** `runGate` takes the same step and was not
  driven. Settle: the rig in
  [security-and-sandboxing-vault-pointer-credentials.md](security-and-sandboxing-vault-pointer-credentials.md)
  with one of the 65 in the server's environment. The gate's `environ` must
  not hold it.
