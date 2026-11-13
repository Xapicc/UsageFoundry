# Verification: Security and sandboxing — what the vault pointer's children are handed of a credential

[← Verification index](../verification.md)

Started on 2026-11-13 under board task `299474db`, on the pinned CLI
(2.1.319). The harness is a scratch Node process under `env -i`, holding only
`PATH`, a scratch `HOME` and a scratch `TMPDIR`, that loads the compiled
modules (`tsc -p tsconfig.test.json`) and calls `resolveVaultPointer` directly.
Its vault is a scratch directory with one note, and its `_Meta/vault_search.py`
reads `/proc/self/environ`, records every credential name and value it finds
there, and answers that note as a hit. `CLAUDE_BIN` is a `sh` wrapper that
records which credential variables its own `/proc/self/environ` holds, by name
only, and `exec`s the pinned CLI. A loopback stub of the Messages API answers
the gate's `StructuredOutput` tool by the schema it was sent, and records each
request's `x-api-key`, `Authorization` and `x-amz-security-token`.
`CLAUDE_CONFIG_DIR` is scratch, so no stored login was readable. Every value is
fake: the scratch process puts it in its own environment, where `reviewEnv`
reads it. "Main" is `ba743730`, compiled from `git archive`. Every child ran as
uid 1000 with `childCredentials()` empty, so nothing was separated.

## Verified

- **On main, a vault search script prints every Anthropic and provider
  credential the server holds, on 2.1.319, 2026-11-13.** The server held a
  fake API key (or OAuth token), the three AWS keys, the Bedrock bearer and the
  Foundry key. The planted script found every one of those names and values
  among 19 variables. The gate's own environment held the same six. The pointer
  still answered `picked`, so nothing on the run showed it.

- **Since this change the search script is started with no credential, same
  pin and day.** Same harness and fakes. The script found no name and no value
  among three variables: `HOME`, `PATH` and `TMPDIR`, the only three of
  `searchEnv`'s names this scratch process held. Its hit still reached the
  judge, which picked it. Caveat: a stub script. The real `vault_search.py` was
  not run with the narrowed environment (below).

- **The gate signs in with its key on a pipe, and the key is in no variable of
  its environment, same pin and day.** With the API key, the gate's environment
  held `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` and no credential variable. Both
  requests carried the fake key as `x-api-key`. Both calls completed, and the
  pointer answered `picked` with no failure. With the OAuth token, the
  environment held only `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`, and both
  requests carried `Authorization: Bearer` and the fake token. On main both
  sign-ins also worked, with the key in the environment. Caveat: the stub
  accepts any key.

- **Under `CLAUDE_CODE_USE_BEDROCK` the gate signs with AWS keys served once
  from loopback, same pin and day.** The fake keys and session token were in
  the server's environment, and `ANTHROPIC_BEDROCK_BASE_URL` pointed at the
  stub. The gate's environment held `AWS_CONTAINER_CREDENTIALS_FULL_URI`, the
  two descriptors and `ANTHROPIC_AUTH_TOKEN`. It held no AWS key and no Foundry
  key. On main it held all three AWS keys and the Foundry key. All five
  requests carried a SigV4 `Authorization` whose credential was the fake access
  key ID, and `x-amz-security-token` was the fake session token. There was one
  `GET /inference-profiles`, and the rest were `invoke`s. Caveat: the stub
  answered JSON rather than Bedrock's binary event stream, so the gate failed
  on the reply on both builds. The stub did not check the signature against the
  secret. The sibling file
  `security-and-sandboxing-assist-credential-reads.md` did check it, for the
  same endpoint serving a judge.

- **`vaultPointerCredentialSpawn.test.ts` fails on main and passes with this
  change, same day.** Against main both cases failed, one with
  "ANTHROPIC_API_KEY is in the search script's environment" and the other with
  "… in the gate's environment". With the change both pass. In the compiled
  build, removing `writeCredentialPipes` from `runChild` failed both cases.
  Skipping `assistProviderCredentials` in `runGate` failed the gate case with
  `AWS_ACCESS_KEY_ID` in its environment.

## Not yet verified by hand

- **The real `vault_search.py` under the narrowed environment.** The vault is
  on the operator's Mac and is not in this container. Settle: on the host, from
  the vault's root, run
  `env -i PATH="$PATH" HOME="$HOME" python3 -B _Meta/vault_search.py --json -n 8 credentials`.
  It must print the same hits as without `env -i`. Or start a run with the
  vault skill on, and its log's pointer line must name no search failure.

- **Under privilege separation.** Every child here ran as uid 1000 with no uid
  drop. Settle: on a scratch container install with a fake `ANTHROPIC_API_KEY`
  and the vault skill on, start a run and, as root, read the gate's
  `/proc/<pid>/environ` while it answers. It must hold
  `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=3` and no key, and the run's log must
  carry the pointer's line.

- **A real Bedrock, Mantle or Foundry answer through the gate.** Every request
  here went to a stub, and Mantle and Foundry were not driven. Settle: the
  sibling file's settle, with a throwaway IAM user's keys and then a Foundry
  key, on a run with the vault skill on. The pointer must answer without a
  failure.
