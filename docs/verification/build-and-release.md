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

- **Audit H3's `Cannot access 'i' before initialization` did not reproduce in
  8 clean builds, 2026-12-03**, at `4a0707ea` in an agent worktree (30
  cores): 8 of 8 exited 0. It reproduces on demand instead. Required as the
  first module of a fresh Node process, the built `/api/tasks/[id]/comments`
  route threw it every time; after `/api/tasks` or `/api/runs` it loaded
  clean. Of 123 built `route.js` and `page.js` files each loaded first, only
  that one threw. So a build fails only when a page-data worker is handed
  that route before any route that loads the orchestrator.

- **H3's edge is `taskRelease.ts` reading `MAX_TASK_COMMENT` at load,
  2026-12-03**, at `4a0707ea`. The throwing frame in the built chunk is
  `MAX_RELEASE_REASON`'s initialiser, whose `e.HL` is `taskComments.ts`'s
  getter for `MAX_TASK_COMMENT`, reached through
  `taskComments → tasks → orchestrator → taskRelease`. In the test suite's
  CommonJS build the same order leaves `MAX_RELEASE_REASON` `NaN` instead of
  throwing, and `9912` when `taskRelease.ts` loads first.

- **With `tasks.ts` importing its folder helpers from `workspaceFolder.ts`,
  no built route throws when loaded first, 2026-12-03**, on branch
  `uf/usagefoundry-721638d11c0b-19-b406f6a6`: 0 of 123 threw, the comments
  route loaded clean on its own, 8 of 8 clean builds exited 0, and
  `MAX_RELEASE_REASON` is `9912` in either order. The 8 builds alone show
  nothing, since 0 of 8 failed before the change either; the load-first
  sweep is the evidence.

## Not yet verified by hand

- **`docker compose up --build` after the H3 fix.** The image runs the same
  `next build` and the load-first sweep covers the mechanism, but the image
  build itself was not run. Settle it with
  `for i in 1 2 3 4 5 6 7 8; do docker compose build --no-cache usagefoundry || break; done`.
