# Verification: Build and release

[← Verification index](../verification.md)

## Verified

- **`npm test` on the tmpfs from inside real work cycles, 2026-12-04.** The
  container recreated from `b21efc43`, `/tmp/uf-test` a tmpfs `rw,nosuid,nodev`
  of 2 GiB, mode 1777. One Claude cycle (run `8f3a7b50`, `claude-opus-5-5[1m]`,
  the CLI's own sandbox, `TMPDIR=/tmp/claude-1000`) and one local cycle (run
  `1d6207da`, Pi under bubblewrap, `TMPDIR` unset), each in an isolated
  worktree with `node_modules` already there, each told to run `npm test` once:
  both printed `run-tests: temp files in /tmp/uf-test/r-…, which is memory`,
  both ended `exit=0` in **19 s** with 6,516 tests and 0 failures, and both
  listed the mount twice in `/proc/self/mountinfo`, read-only then writable, as
  the hand-written bubblewrap argv had. So the Claude CLI's sandbox does carry
  the mount writable under `/tmp`. Caveats: one cycle each; the 19 s is all of
  `npm test` on the worktree's mount, the prune and `tsc` included and not
  timed apart, so it is not the 13 s of the throwaway container's disk; a first
  local run (`846ce069`) measured nothing because its prompt wrote its log to
  `$TMPDIR`, which a local cycle does not have.

- **`npm test` with its temp files on the tmpfs compose now mounts, 2026-12-04.**
  A throwaway container of the live image under the compose seccomp profile, tini
  as pid 1, the tmpfs mounted `exec,mode=1777` at `/tmp/uf-test`, uid 1000, 30
  CPUs, the tree at `ef162af2` plus the uncommitted change. The compiled tests
  alone: **18.8 s** with temp files on the overlay (the old command line) against
  **11.1 s** through `scripts/run-tests.mjs`, 6,507 tests and 0 failures both
  ways. All of `npm test`: 17.7 s on a first build, 13.2 to 13.5 s after, of
  which the prune and the incremental `tsc` are 1.9 s. Inside bubblewrap with a
  local cycle's argv shape (`--ro-bind / /`, `--bind-try` of the checkout and of
  `/tmp`) and `TMPDIR=/tmp/claude-1000` inherited: 13.2 s, 0 failures, and
  `/proc/self/mountinfo` lists the mount twice there, read-only then writable.
  With `/tmp` out of that write set the mount reads as read-only and is refused.
  Caveat: one run of each except where a range is given, and no real work cycle.

- **The launcher beside other runs and after a killed one, 2026-12-04.** Same
  container, the mount at `size=2g`. Three runs started together on an empty
  mount all ran in memory, peaked at **588 MB** between them and passed. With
  427 MB free, three started together: one ran in memory and two printed
  `426 MB free for 2 runs at 256 MB each` and ran on the disk, all three passing;
  the version before the reserve, which asked only for 384 MB free, put all three
  into 394 MB and two ended with 128 and 116 failures on `ENOSPC` while the
  third hung in `git commit-tree`. A run directory six minutes unstamped was
  removed by the next run and one four minutes old was left. A `SIGTERM` to the
  launcher alone ended it with status 1 and no directory; a `SIGKILL` left its
  directory, 5 MB once the orphaned tests had ended. The mount was empty after
  every run that ended by itself. Not measured: the 30 s stamp, since no run
  lasts that long, and more than three runs at once.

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

- **`repoSpend.ts` and `canvasGraph.ts` read as text to git once their NUL
  separators are spelled `\u0000`, 2026-12-03**, git 2.39.5. Before, `git grep`
  answered "Binary file src/lib/repoSpend.ts matches" and a one-line append
  diffed as `0 insertions(+), 0 deletions(-)`; after, the same append is `1 +`
  in each and `git grep` prints the line. `canvasGraph.ts` was already text to
  git, its NUL lying past the 8,000 bytes git inspects, but GNU grep skipped
  both. The compiled `NO_REPOSITORY_KEY`, `keyOf` and `linkKey` values were
  byte-identical before and after, and no other file under `src/` holds a NUL.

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

- **`smoke-pages`' server dies with its starter, 2026-12-09**, at `edc7b42c`
  plus the change, `next` 15.5.29, in an agent worktree's Bash sandbox.
  Before: the pass SIGKILLed while loading pages left its `next-server`
  running, reparented, while Chromium's five processes died with it. After
  (the server preloaded with `scripts/smoke-pages-lifeline.cjs`, which kills
  it when its fd 3 reaches end-of-file): no process of the starter's tree
  survived 3 s after a SIGKILL, on the standalone bundle and on the
  `next start` fallback, nor after a SIGTERM; a full pass still went
  144/144. **Caveat:** `ps`/`pgrep` cannot run in that sandbox ("fatal
  library error, lookup self"), so the tree was read from `/proc`. Why the
  2026-12-04 orphan spun a core was not reproduced: an orphan whose stdio
  pipes, bundle directory and sandbox root were all gone stayed under 1 %
  for 2.5 minutes, and requests to it did not change that.

## Not yet verified by hand

- **The tmpfs from inside a Codex cycle.** A Claude cycle and a local cycle
  were measured on 2026-12-04 (above); no Codex cycle was run. Settle with a
  Codex work cycle asked to run `npm test`: its first line of output is
  `run-tests: temp files in /tmp/uf-test/r-…`.

- **`docker compose up --build` after the H3 fix.** The image runs the same
  `next build` and the load-first sweep covers the mechanism, but the image
  build itself was not run. Settle it with
  `for i in 1 2 3 4 5 6 7 8; do docker compose build --no-cache usagefoundry || break; done`.
- **The image on `next` 15.5.29.** Only the standalone bundle was built and
  served. Settle with `docker compose up --build`, then load `/` and `/runs`
  signed in and expect the meters and the run list to draw.
- **`ci.yml`'s weekly trigger.** Added 2026-12-03 with `checks` skipped and a
  concurrency group of its own. It has never fired, and GitHub runs a schedule
  only from the default branch. Settle with
  `gh run list --workflow ci.yml --event schedule` after a Monday 04:41 UTC on
  `main`, and expect one `npm audit` job and no `checks` jobs.
