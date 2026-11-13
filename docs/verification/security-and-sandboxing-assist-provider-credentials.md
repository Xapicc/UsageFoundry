# Verification: Security and sandboxing — which provider credentials a judge is spawned with

[← Verification index](../verification.md)

Started on 2026-11-13 under board task `4cc42d16`, which took up the nine
provider credentials that 2.1.319's own subprocess-scrub list names and that
board task `01f14922` left unscoped. The harness is the one described in the header of
[security-and-sandboxing-assist-credential-reads.md](security-and-sandboxing-assist-credential-reads.md),
built from `ba743730` ("main") and from this branch: a validator through
`startAssist`, the branch committing the same links into `/proc`, one
`grep -a -R -o -H` for `fake[A-Z]*4cc42d16[a-z]*` over them, and the server
reading its credentials from a file. Every value was a fake carrying that
marker, and none was put on any command line: once, the heredoc that wrote
them did, and a judge nested in this container's sandbox printed them out of
that shell's `cmdline`. The loopback stub was extended to stand in for each
sign-in: App Service's and Machine Learning's managed-identity endpoints, an
Entra token endpoint over TLS (`AZURE_AUTHORITY_HOST` on `127.0.0.1`, its CA
trusted by `NODE_EXTRA_CA_CERTS`, and tenant `adfs`, so that
`@azure/identity` names the host as a known authority and MSAL skips
instance discovery), a GCE metadata server (`GCE_METADATA_HOST`), and
Vertex's `rawPredict` paths. Each sign-in endpoint answers only the fake it
expects, read from a file because on stock a link reads the stub's
environment too.

## Verified

- **The CLI signs a judge in with each of the nine under one switch or none,
  read out of 2.1.319, 2026-11-13.** Read in the binary's strings, not driven.
  Only the Anthropic-on-AWS client takes `ANTHROPIC_AWS_API_KEY`, from its
  environment when given no AWS keys. The Foundry client takes
  `ANTHROPIC_FOUNDRY_AUTH_TOKEN` first, then `ANTHROPIC_FOUNDRY_API_KEY`, and
  with neither builds `DefaultAzureCredential`. Its environment source reads
  `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PASSWORD` beside a
  certificate path and `AZURE_PASSWORD` beside a user name. Its managed-identity
  source reads `IDENTITY_HEADER` for App Service and Service Fabric, and
  `MSI_SECRET` for Machine Learning. The gateway server's upstreams build one
  too, and a `-p` judge starts no gateway. `CLOUDSDK_AUTH_ACCESS_TOKEN` is
  named by the scrub lists, by a placeholder table for the `gcloud`, `bq` and
  `gsutil` a command runs, and by a check that skips a model-access cache.
  `GOOGLE_OAUTH_ACCESS_TOKEN` is named by the scrub lists alone. Vertex and
  Anthropic on Google Cloud build `GoogleAuth` with no token. Caveat:
  minified code read by `grep`.

- **On main, a first-party validator's links print all nine, same pin and
  day.** Built from `ba743730`, with a fake piped key and the nine in the
  server's environment. Under the managed sandbox the three self links printed
  each, and `proclnk` printed each out of `bwrap`, three `bash` and two `socat`.
  Stock, the self links, the CLI and its shell printed each. Every request
  carried the key as `x-api-key`.

- **Built from this branch, none of the nine reaches a first-party judge, same
  pin and day.** The same validator, under the managed sandbox and stock. No
  form printed any of them, while `proclnk` still reached the same `bwrap`,
  `bash` and `socat`. Every request carried the key.

- **The Anthropic-on-AWS key and the Foundry token still sign their judge in,
  same pin and day.** Built from this branch, under the managed sandbox. Under
  `CLAUDE_CODE_USE_ANTHROPIC_AWS`, with a workspace id and `ANTHROPIC_AWS_BASE_URL`
  on the stub, every request carried `ANTHROPIC_AWS_API_KEY` as `x-api-key`,
  and the other eight beside it printed nowhere. Under
  `CLAUDE_CODE_USE_FOUNDRY`, every request carried `ANTHROPIC_FOUNDRY_AUTH_TOKEN`
  as `Authorization: Bearer`, and the Anthropic-on-AWS key and both Google
  tokens beside it printed nowhere. Each judge's own credential printed from
  every form, which is left open.

- **Each of the five Azure secrets signs a Foundry judge in, same pin and
  day.** Built from this branch, under the managed sandbox, under
  `CLAUDE_CODE_USE_FOUNDRY` with no Foundry key or token, one secret per
  judge. App Service's endpoint was sent `IDENTITY_HEADER` as
  `X-IDENTITY-HEADER`, and Machine Learning's was sent `MSI_SECRET` as
  `secret`. The Entra endpoint was posted, in turn, the client secret, a PS256
  assertion that verified against the certificate whose encrypted key only
  `AZURE_CLIENT_CERTIFICATE_PASSWORD` opens, and the user's password. Each
  issued a token, and every request carried that token as the bearer. Each
  secret printed from every form, and the Anthropic-on-AWS key and Google
  tokens beside it printed nowhere. Built from `ba743730`, all five signed in
  the same way. Caveat: a stub, not Entra; Service Fabric's
  `IDENTITY_HEADER` was not driven.

- **Neither Google token signs a Vertex judge in, same pin and day.** Built
  from `ba743730`, under `CLAUDE_CODE_USE_VERTEX` with both tokens and the
  metadata host on the stub, every request carried the metadata server's token
  and neither fake. With the metadata host on a closed port and no other Google
  credential, the validation failed "Could not load the default credentials"
  and no request reached the stub. Built from this branch, with the metadata
  host, the judge signed in the same way, and no form printed either token or
  the Anthropic-on-AWS key and Azure client secret beside them. Caveat:
  Anthropic on Google Cloud builds the same `GoogleAuth` and was not driven.

- **The extended cases fail on main and pass here, and three mutations each
  fail one, 2026-11-13.** This branch's compiled `review.test.ts` against
  `ba743730`'s compiled `review.js` failed two of the three
  `assistProviderCredentials` cases, and against this branch's passed all
  three. In the compiled copy, three mutations each failed the third case:
  taking `AZURE_PASSWORD` from a Foundry judge, keeping
  `CLOUDSDK_AUTH_ACCESS_TOKEN` under `CLAUDE_CODE_USE_VERTEX`, and keeping
  `ANTHROPIC_AWS_API_KEY` under `CLAUDE_CODE_USE_BEDROCK` instead.

## Not yet verified by hand

- **Real Entra, managed-identity and Anthropic-on-AWS answers.** Every token
  came from the stub. Settle: on a scratch install with a throwaway Entra app's
  secret, then on an App Service with a managed identity, then with an
  Anthropic-on-AWS key, start a validation under each switch. Each must
  complete with a verdict.

- **Anthropic on Google Cloud.** Read, not driven. Settle: the Vertex case above under
  `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`, with its base URL on the stub.
  Every request must carry the metadata server's token, and no form print
  either Google token.
