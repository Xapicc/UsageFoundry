# Verification: Build and release

[← Verification index](../verification.md)

## Verified

- **The standalone build boots and serves**, native SQLite binding included.

- **`npm run build` cannot finish on an agent worktree's virtiofs mount,
  2026-09-08**, at `23a3d45`: 4 of 4 died copying the standalone bundle, a
  different path each time; `rm -rf` gave `ENOTEMPTY` 6/40 there, 0/40 under
  `$TMPDIR`. `scripts/redirect-dist-dir.mjs` made 7 consecutive builds exit 0
  with a serving bundle; `distDir` and a bare symlink were measured and fail.

- **`next build` failing with `TypeError: generate is not a function` in a
  spawned run** is the inherited `__NEXT_PRIVATE_STANDALONE_CONFIG`; with it
  unset, `npm run build` builds cleanly, standalone output included.

- **Four traps for a hand check inside an agent's sandbox.** The ambient
  `NODE_ENV=production` makes `next dev` answer every request with a 500
  (`EvalError: Code generation from strings disallowed`); the ambient
  `WORKSPACE_ROOTS` silently outranks any `WORKSPACE_ROOT`; `UF_ALLOW_NO_AUTH=1`
  does not open the app while `UF_AUTH_TOKEN` is set — export it empty instead;
  and each shell has its own network namespace, so boot, seed, drive and tear
  down in one command.

- **`npm audit` before and after the in-range Next bump, 2026-12-03**, at
  `4a0707ea`, against the public registry. Before (`next` 15.5.24, `sharp`
  0.35.4, `source-map-js` 1.2.1) it reported
  `3 vulnerabilities (2 high, 1 critical)`, and `--audit-level=critical`, the
  CI gate, exited 1. After `npm update next sharp source-map-js` moved them to
  15.5.29, 0.35.6 and 1.3.0 (`semver` 7.8.5 → 7.8.6 came along under `sharp`),
  it reported `found 0 vulnerabilities` and the gate exited 0. On the new
  lockfile: `npm ci`, typecheck and build exit 0, and `smoke-pages` is
  144/144 on the standalone bundle. `npm test` has 2 failures, both also
  failing on the old lockfile in this sandbox. **Caveat:** no
  `docker compose up --build` was run.

## Not yet verified by hand

- **The image on `next` 15.5.29.** Only the standalone bundle was built and
  served. Settle with `docker compose up --build`, then load `/` and `/runs`
  signed in and expect the meters and the run list to draw.
- **`ci.yml`'s weekly trigger.** Added 2026-12-03 with `checks` skipped and a
  concurrency group of its own. It has never fired, and GitHub runs a schedule
  only from the default branch. Settle with
  `gh run list --workflow ci.yml --event schedule` after a Monday 04:41 UTC on
  `main`, and expect one `npm audit` job and no `checks` jobs.
