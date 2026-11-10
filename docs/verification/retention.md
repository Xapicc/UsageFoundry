# Verification: Retention

[← Verification index](../verification.md)

## Verified

- **A transcript's filename is its session id under CLI 2.1.226**, checked
  against every `.jsonl` in a real `~/.claude/projects`.

- **A cached transcript record holds 153.1 bytes, and held 230.4 before the
  repeated strings were interned, 2026-09-13.** Measured against this install's
  own `~/.claude/projects` — 2.0 GB, 2,291 files, 219,991 turns and 135,701 tool
  calls — in a bare `node --expose-gc` holding only `transcripts.ts`: settled
  `heapUsed` with the cache populated, less settled `heapUsed` with the Map
  emptied. 81.90 MB over 355,403 records before, 54.47 MB over 355,669 after, a
  third off; five bounds from 40,000 to 600,000 records regress at 234.8 and
  157.0 bytes a record, the same figures by a second method. The shared table
  holds 1,676 distinct strings (1,313 session ids, 278 checkout paths, 85 the
  rest) in 62,928 characters. **This supersedes the `~330 bytes a turn, so the
  default is ~165 MB` that `config.ts`, `transcripts.ts` and `.env.example` all
  carried**, which was wrong in both terms and in opposite directions:
  `evictToBound` counts turns *and* tool calls against the one bound, so the
  500,000 default now holds ~77 MB where it claimed ~165. The caveat is that
  ~101 MB of this process's heap survives emptying the cache — unchanged across
  three consecutive scans, so a one-off cost of having read the tree rather than
  a growth term, and interning took it to ~71 MB as well.

- **The holdout card's primary, looks and interference sections render at 390 and
  1280 px, and the interference draws cost 0.6 s at fifteen hundred runs,
  2026-11-08.** A standalone build served over a scratch `DATA_DIR`, with
  `/api/holdout-readback` answered by a hand-written payload (before a look and
  after both), shown no console error and no sideways scroll at either width, the
  looks table stacking as the other tables do. The cost is 400 re-deals of 1,500
  runs by the real `inHoldout`, 600,000 SHA-256 hashes, measured at 575 ms alone
  and 638 ms for the whole preceding-hundred regression over 721 held-out runs;
  the stratified permutation over the same 1,500 runs took 73 ms. Synthetic ids
  and readings, so it bounds the readback's CPU and says nothing about the figures.

- **`newestRunPerSlot` ending on `rowid DESC` keeps `idx_runs_created` and costs
  0.08 ms, 2026-11-08.** SQLite 3.53.2 over 50,000 `runs` rows, every tenth an
  isolated checkout, in groups of 25 sharing a `created_at`: the plan is `SCAN runs
  USING INDEX idx_runs_created` before and the same plus `USE TEMP B-TREE FOR LAST
  TERM OF ORDER BY` after, the median of 101 reads moved from 0.377 ms to 0.457 ms
  at the query's 500-row limit, and for one shared stamp the old order returned the
  group's oldest-written checkout row first and the new one its newest. Synthetic
  rows, one machine; the sweep runs every six hours, so it bounds the cost and
  decides nothing else.

- **The storage card and the status gauge read an unlistable transcript
  directory as 0 files, 0 bytes, and read it as not measured with the change,
  2026-11-09.** Board task `994f4288`, branch off `7287a96f`, uid 1000. Driven
  by the new cases in `retentionSweep.test.ts` and `src/app/api/status/route.test.ts`,
  through the compiled `storageReport`, `statusReport` and `sweepTranscripts` over
  a scratch `CLAUDE_HOME` whose `projects/-repo` held one 3,001-byte transcript.
  Readable: the card `measured: true, files: 1, bytes: 3001`, `transcriptsBytes`
  3001, `transcriptsReadable` true. No `projects` directory: both read zero and
  `transcriptsReadable` is true. `chmod 0` on `projects`: the card
  `measured: false`, "this server cannot read the directory (EACCES)" and no
  `files` or `bytes`, `transcriptsReadable` false, and `sweepTranscripts` returned
  `{ removed: 0, bytes: 0 }`. With `transcriptRootState` edited in the compiled
  output to call every failure readable, the same fixture read the card
  `measured: true, files: 0, bytes: 0`, which is the fault as the task measured it.
  Not measured: a server in a container whose uid cannot read the host's
  `~/.claude`, which is the case this is for, only mode 000 on the root under the
  one uid there is; and the Settings page itself, whose badge is typechecked and
  not drawn.

- **`sweepCheckouts` removed a checkout and pruned a registry through a link
  planted at the repository root after the root was proved, and now skips and
  logs it, 2026-11-10.** Board task `95b7442a`, git 2.39.5, Node 22.23.4,
  in-process and not run as root. Driven by the last describe of
  `commitDeletePurgeRechecks.test.ts`, on that file's wrapped `spawn` and
  `atRepo`: a landed, clean run past the horizon, its repository moved aside and
  a link to a copy taken at that moment left at the root, planted from a named
  git child's exit. Without the asks, planted as the slot's `status --porcelain`
  exited, `rev-parse` and `rev-list`, then `worktree remove <slot>` and `worktree
  prune`, all with the copy as cwd; `sweepCheckouts` answered `removed: 1`, the
  real slot directory was gone and the copy's registry no longer listed it.
  Planted as `worktree remove` exited, a `worktree prune` ran in the copy, and
  over two repositories one ran in the second's copy when it was planted as the
  first's prune exited. With the asks, no git child had the link or the copy as
  cwd or argument after the plant, `removed` was 0 where the plant came before
  the removal and 1 or 2 where it came after, the checkout was still there in
  the first two cases, and each skip was logged: "<root> is no longer the folder
  it recorded inside its workspace mount, so … and no git was run through it".
  The three asks (after `status`, before `worktree remove`, before each `worktree
  prune`), switched off one at a time in the compiled `retention.js`, failed
  only their own case, the prune one failing both prune cases. With all three off
  all four failed. A single ask, with its log, ahead of the prune loop instead of
  one inside it passed the one-repository prune case and failed the two-repository
  one. A skipped prune leaves nothing stale here: `worktree remove` had already
  deleted its own registry entry.

- **`branchIsSettled` ran its later reads in a copy through a link planted at the
  root after the branch's tip was read, and now asks the root before each of its
  git children and keeps the checkout, 2026-11-10.** Board task `10901aa9`, git
  2.39.5, Node 22.23.4, in-process, uid 1000. Driven by two cases in the sweep's
  describe of `commitDeletePurgeRechecks.test.ts`, each planting `atRepo` as the
  first `rev-parse refs/heads/<branch>` in the root exited: a branch merged with
  `--no-ff`, whose next read is `rev-list --count main..<branch>`, and a branch
  squash-landed with `landed_tip` and `landed_commit` on its row, whose next read
  is `isLandedTip`'s `merge-base --is-ancestor`. With the asks, no git child had
  the link or the copy as cwd or argument after the plant, `removed` was 0, the
  checkout was still there, and the skip was logged ("… so the checkout at <slot>
  was kept with its branch's reads unfinished"). Each ask switched off in the
  compiled `retention.js`: all of them, both cases failed; only the one passed to
  `isLandedTip`, the squash case failed; only the one before `rev-list`, both
  failed. The one before `rev-parse` failed neither when switched off, because
  the sweep's own ask after `status` runs with nothing awaited before that spawn;
  it is kept so the function does not depend on its caller's ordering, and no case
  can make it load-bearing while that holds.

- **The sweep's removal and prune ran probe steps in a copy through a link at
  the root planted between them, and handed git a link at the slot planted
  while the root was probed; both now ask before every child, 2026-11-10.**
  Board task `3a361500`, git 2.39.5, Node 22.23.4, in-process, uid 1000, on
  `commitDeletePurgeRechecks.test.ts`' wrapped `spawn`, a landed clean run past
  the horizon, planting at the exit of each child `git()` spawned for `worktree
  remove <slot>` (three probe steps in the root, three in the slot, the call)
  and for `worktree prune` (three, the call) in turn. Before: a root link to a
  copy at any probe step ran no write in the copy, as the probe's location watch
  refused the call, but at the first step its `config` read ran there, at the
  second its `ls-files`, and nothing was logged. A slot link to a directory
  holding a copy of the slot's `.git` file, at any of the root's three steps,
  had the slot's three steps run in that directory and `worktree remove` handed
  the link; git declined it, and the directory survived. With `stands`, planted
  at the first step: no git child had the link or its target after the plant,
  `removed` 0 and the copy's registry intact for the removal, `removed` 1 for
  the prune, and each root skip logged. Switched off in the compiled output,
  `git()`'s ask after each step failed all six new cases here and in Delete
  and Purge, its ask before the first child the seven earlier cases whose
  explicit asks it replaced, and the slot half only the slot case.

## Not yet verified by hand

- **The retention sweep under a CLI that names transcripts differently.** On a
  moved pin, compare basenames with each file's first `sessionId`.

- **A pruned transcript's run being reopened, against a real CLI.** Both
  halves are unit tested; the whole sequence has not run.

- **The holdout export against this install's real database.** It was written and
  tested against scratch databases only, because a work cycle cannot read
  `/data`. After the first boot on the new build, `holdout.lastExport` in
  `settings` holds the counts per arm and `oldestEventTs`; check that
  `failed` is 0 and that `SELECT COUNT(*) FROM holdout_runs` is not zero, and
  compare `MIN(first_event_ts)` with the oldest `run_events.ts`:
  `sqlite3 "$DATA_DIR/usagefoundry.db" "SELECT value FROM settings WHERE key='holdout.lastExport'"`.
  Also open the first pass's wall time, which was never measured: it reads every
  considered run once.

- **The holdout readback against this install's real database.** Built and tested
  on scratch exports only, because a work cycle cannot read `/data`. Open the
  `/usage` band *Does the prior-read pointer change what runs do*, or
  `GET /api/holdout-readback`, and record under *Verified* the date, each arm's
  runs read, its compliance pairs, and the runs left out by reason. Check that the
  two arms lose alike: a lopsided *No file to name* would mean the list is not
  dealt alike. The figure to copy for the sample size is `population.read`.

- **The holdout's primary, looks and interference check on real runs.** Built and
  tested on scratch exports. On the first real reading, record how many runs the
  stratified estimate set aside (`displacement.primary.estimate.setAside`), the
  smaller arm's count against 205 and 410, each look's `z` and whether it crossed,
  `queryMs` (the 0.6 s above assumed fifteen hundred runs on one repository), and
  the interference rows' `exposureSd` and `runs`: `live` is empty until runs
  started after 2026-10-31 settle.

- **The checkout sweep's root re-proofs through the built app, as root.** The
  result above is in-process. The sweep runs once at boot
  (`startRetentionSweeper`), so there is no route to press. To settle it: build
  with `env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build`, seed a scratch
  `DATA_DIR` with a completed isolated run past `checkoutRetentionDays` on a
  landed branch in a clean slot, and serve the standalone server as root with a
  `GIT_BIN` stub that holds the slot's `git status --porcelain`. While it is
  held, move the repository aside and link a copy of it at the root, release the
  stub, and compare the copy's `.git/worktrees` and the slot directory before
  and after the boot sweep.
- **What follows the last ask.** `stands` closes the probe's children
  (*Verified*, board task `3a361500`); left are the synchronous stretch from
  the last ask to `spawn` and the slot path the child git resolves after it
  starts. A `GIT_BIN` stub that swaps the link in before exec-ing git for
  `worktree remove`, comparing the target before and after, would measure it.
