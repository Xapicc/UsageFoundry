# Verification: Dreaming

[← Verification index](../verification.md)

## Verified

- **On Haiku the facts did not help (2026-11-09, `977bef5b`, `claude-haiku-5-5`).** The same eighteen tasks, facts against none: knowledge better in 7, worse in 9, equal in 2 by the same blind judges (sign test p = 0.80; 2–5–1 on full briefs, 3–1–0 by title, 2–3–1 on the environment), and $2.79 against $1.57 (paired log ratio +0.27, s.e. 0.24), 128 against 109 minutes. The earlier three-pair Haiku result that favoured knowledge did not hold up. Caveat: eighteen pairs.

- **The fact design, replicated: a small quality edge at no cost, not yet significant (2026-11-09, `977bef5b`, `claude-sonnet-5-5[1m]`).** The eighteen-task wave under the fact design was run a second time and pooled with the first: 36 pairs. Blind Opus judges, three a pair: knowledge better in 15, worse in 10, equal in 11 (two-sided sign test p = 0.42); by kind 7–6–3 on full briefs, 5–3–0 by title alone, 3–1–8 on the environment. Spend $16.46 against $16.12 (paired log ratio +0.058, s.e. 0.042); wall clock 164 against 156 minutes, with the concurrency limit raised from six to twelve for the second wave. Caveat: one run in each wave lingered in an unbounded background-task wait after reporting and was stopped by hand once its result was recorded.

- **Facts beat sections on the same eighteen tasks, by blind judgement (2026-11-09, Claude Code 2.1.319, `claude-sonnet-5-5[1m]`).** Eighteen tasks (eight open board tasks with full briefs, four by title alone, six that drive the environment: screenshots, the page smoke check, the GUI and daemon harnesses, the FoundryCode check runner and one unit-test file) were each run twice from one commit, with and without knowledge, once under the section design (build `f6cfbcf7`) and once under the fact design (`977bef5b`). Each pair's final reports and diffs went to three Claude Opus 5.5 judges blind, as A and B in alternating order, asked which better did the task. Sections: knowledge better in 3 pairs, worse in 7, equal in 7 (one pair dropped, stalled in a background-task wait), 15% more turns, paired log cost ratio +0.10 (s.e. 0.065), and twice the builds and `make` calls. Facts: better in 8, worse in 5, equal in 5; by kind 3–4–1 on full briefs, 3–1–0 by title, 2–0–4 on the environment; log cost ratio +0.07 (s.e. 0.064) on 8% fewer turns. Caveat: eighteen pairs a design, and 8 against 5 is not significant alone; where the knowledge lost, the reasons were scope and wording that the facts do not explain.

- **Knowledge as picked sections costs nothing extra and prevented the two long detours seen (2026-11-09, Claude Code 2.1.319, builds `9eb8c40d` to `f6cfbcf7`).** Nine more paired runs after the redesign: `runAutoMemory` off and the project note offered to the judge by sections, a picked one inlined (six on `claude-sonnet-5-5[1m]`, three on `claude-haiku-5-5`; three screenshot tasks, two rustfmt checks, two FoundryCode renames, a Go check run and a `/runs` screenshot). Cost tied: $2.06 against $2.01 on Sonnet, $0.11 against $0.11 on Haiku, and the 4–5k extra tokens a request were gone. Wall clock was 21 minutes against 41: in two of the three screenshot pairs the run without knowledge lost 10–14 minutes to a build it had started in the background, which died with its Bash call (each call has its own pid namespace), and waited on; the section "Driving the app and the CLIs" states that, and the three runs given it did not lose time so. On Haiku the run given "Traps" stopped NEEDS_REVIEW saying the SwiftUI target cannot compile on Linux, and the run given "Build and test" checked each libkrun patch at its own step and found one not clean that the final tree hides. The judge missed once: a `/runs` screenshot got no section, and that pair tied. Caveat: nine pairs; the time effect rests on two detours.

- **Repository knowledge, as first delivered, made runs no better and about 10% dearer (2026-11-09, Claude Code 2.1.319, `claude-sonnet-5-5[1m]`, builds `5c20ca8d` and `43f07b6e`).** Twelve tasks were each run twice at the same moment from the same commit through `POST /api/runs`, once as usual (the CLI's auto-memory plus the vault project note block and pointer) and once with `knowledge: "none"`: six open board tasks with their full briefs, three by title alone, and three written to hit a trap the note or memory records (a screenshot under `next dev`, rustfmt missing for `make libkrun-check`, Swift app code that does not compile on Linux). Every run completed in one cycle. No run opened the project note it was named; memory files were opened only on the three trap tasks. The knowledge cost 3,300 tokens (Dockrac) to 4,900 (UsageFoundry) on every request, gave the larger peak context in 10 of 12 pairs, and spent $8.10 against $6.97 (mean paired log ratio +0.10, standard error 0.06). Outcomes matched; on the rustfmt task the run without knowledge installed rustfmt from the repository's README and also found a `variants/` patch the other missed. Caveat: twelve pairs and Sonnet only, so a small effect either way is not ruled out; a large benefit is. This is why `runAutoMemory` ships off and the note reaches a run as a picked section.

- **The pane shows a night waiting to land, 2026-10-25**, standalone build at
  `dbd4774e`, served over a scratch `DATA_DIR` and a scratch vault that is a git
  repository, one night started with `startDreamingWriter` and read in Chromium
  at 390px and 1280px in both skins: no console error and no sideways scroll in
  any of the sixteen views (two states, two tabs). With the run ended and its branch untried, the Nights
  tab drew `waiting to land` neutral beside the run's own badge, dated "As of
  07:59 PM", and the Written tab put the same sentence and an `Open run` link
  above `Nothing has been written into the vault yet`. After the operator's
  uncommitted file made the queue refuse, both drew it warn-toned with the
  queue row's own message (status `skipped`, the checkout has uncommitted
  changes) and `Land or purge`, and `/api/dreaming` carried
  `settling: false` with the row's `status` and `message`. Caveat: the boot sweep
  stopped the seeded `queued` run the moment the server started, so the first
  state is a stopped run with an untried branch and not a live one; the live-run,
  in-queue and landed-unrecorded reasons were read only through the DTO cases in
  `dreamingLanding.test.ts`, not rendered.

- **A Dreaming night in a vault that can be isolated puts its notes in the vault
  before its signatures are claimed, 2026-10-24**, at `5c4b5570`, by
  `dreamingLanding.test.ts` against a real repository at a mount root that
  ignores `.uf-worktrees/` and the real merge worker. After the run's branch
  (a note committed by hand on it, or left uncommitted in its checkout for the fallback commit) lands through the merge queue the note is in
  the vault, `git status --porcelain` there is empty, and the two signatures are
  in `dreaming_notes` with `prompt_item` 1 and 2; with an uncommitted note of the
  operator's in the checkout the land is refused, nothing is claimed and
  `dreaming_pending` still holds the night. A mount that is not a repository, and
  a mount-root repository that does not ignore the store, still get a run in the
  folder that claims at the start. Caveat: the agent's commit is made by the test,
  not by a Claude run, and the vault is a fixture, so nothing here says that a
  real night's agent commits on its branch, reports paths relative to its slot, or
  that the vault's own `.gitignore` leaves its checkout clean while Obsidian is open.

- **Dreaming's nightly timer fired unattended at its default time on 16 days,
  2026-10-08**, at `9bf2ef8c`, read from the session transcripts under
  `~/.claude/projects/-workspace2/`. Nineteen sessions open with
  `buildDreamingPrompt`'s first sentence, "You are writing into this knowledge
  vault, which is your working directory." Sixteen of them have a first record
  between 03:04:09 and 03:05:05 UTC, on sixteen distinct days from 2026-09-09
  to 2026-10-08 — the `DEFAULTS` fire time (`dreamingMinutes` 3 × 60 + 4 in
  `dreamingTimeZone` `"UTC"`, `src/lib/settings.ts`) to the minute, with the
  seconds scattered as a 60-second interval timer's phase scatters them. The
  other three start at 03:20:53 on 2026-09-14, 11:46:06 on 2026-09-17 and
  03:33:27 on 2026-09-19. Caveat: this infers the timer from the clock time of
  the prompt and does not read `runs.origin` or `dreaming_nights`, which sit
  under `/data` and are unreadable from a work cycle. It also says nothing
  about the other 14 of those 30 days: a quiet or refused night starts no run
  and leaves no transcript, so a missing session cannot tell a quiet night from
  a timer that did not fire.

- **The dreaming pane's cold read, streamed rather than read whole,
  2026-09-11**, at `8b7f1e2` on Node 22.23.2 over a real 1.91 GiB corpus (2,260
  `.jsonl` files). A fresh `next start` per run was asked for `/api/usage` and
  then `/api/dreaming`, in that order, with the peak read out of
  `/proc/self/status` by a `--require` preload; three runs each way at each heap
  cap. At the shipped `--max-old-space-size=2048`, VmHWM **1,478-1,552 MB before
  against 1,252-1,316 MB after**; at this install's 1,024, **898-949 MB against
  687-697 MB**. The readout is identical in all twelve runs — 2,260 walked,
  3,341 instances, 1,549 signatures, 128 recurring — and the cold scan is a
  little slower, 6.4-6.5 s before against 6.6-7.8 s after. Caveat: VmHWM is a
  high-water mark of RSS under a lazy collector rather than a live-set figure, so
  the saving moves with the heap cap and is not a fixed number of megabytes.

- **Dreaming end to end, 2026-09-02**, built app over the real corpus: the
  readout matches `git show a74a1bb:"proposals/implemented - Dreaming/"` (77 signatures, 1,260 of 2,553
  instances); warm scan 21 ms, 0 files re-read. One night ($9.40) wrote notes
  passing `_Meta/qc.py`'s ERROR gate for nine of twelve signatures, and found
  the scan double-counting the 5.1% of records resumes rewrite.

- **The Nights tab shows how a night's run ended, 2026-10-08**, standalone build
  at this change's commit, served over a scratch `DATA_DIR` seeded with eleven
  nights over runs in every state and read in Chromium at 1280px and 390px:
  `failed`, `completed`, `stopped` and `needs-review` each drew a second badge
  beside `run started`; a night whose run was `running` or `paused`, one whose
  run row was deleted, and a night with no run drew none. Two runs on one night
  showed the later one's `completed`. Caveat: seeded rows, not a real night; the
  boot sweep rewrote the seeded `running` and `paused` runs to `failed` and
  `stopped` the moment the server started, so those two states were set after
  boot with an `UPDATE` through a second connection.

- **`python3 _Meta/qc.py` refuses only on errors (2026-10-31, vault `main` at `3af27e3`):** run with `-B` in `/workspace2`, `python3 -B _Meta/qc.py --quiet` printed `2335 notes checked — 0 errors, 401 warnings.` and exited 0. The script's own source (`main` returns `1 if errors else 0`) says the same, so a vault carrying about 400 warnings passes a gate of that command and only an ERROR-level finding refuses. Measured on `main`, not on a branch with a bad note; that a deliberately broken note makes it exit 1 is the source's word and was not run.

## Not yet verified by hand

- **The project pass (2026-11-09) has not run a real night, and no run has
  been shown a project note.** Pinned only by `dreaming.test.ts` and
  `dreamingLedger.test.ts` against seeded rows; no billed night has read real
  reports, so it is unknown whether the writer finds or creates the note with
  the exact `repo:` field, keeps it in topic sections, leaves out what the
  repositories' own docs say, or fits twenty runs a repository in the night's
  cost and cycle caps. Settle, after the first night on a build that carries
  it, from a shell that can read `DATA_DIR`: `SELECT night, writer_run,
  repository, count(*) FROM dreaming_project_runs GROUP BY night, repository`
  in `usagefoundry.db` should show the night; `grep -rl "^repo:" "/workspace2/1
  Projects"` should list a note per repository; and the next run started in
  one of them should log "The opening prompt names <name>'s project note" and
  carry `projectNote` on its first `iteration` event. The board half is as
  unseen: no night has been shown closed tasks, written a `## Keeps breaking`
  entry or a `REGRESSION` line, and `landedRunPaths` has not been run against a
  real landed run. Settle with `SELECT count(*) FROM dreaming_project_tasks`
  after that night, and `SELECT task_id, outcome, filed_task_id FROM
  dreaming_regressions` once a night has reported a regression, checking any
  filed task's two ids by hand.

- **No real Dreaming night has landed through the merge queue**: the code that
  queues a night's branch and claims after it (`dreamingLanding.ts`) has run only
  against fixtures. Unseen on the real vault at `/workspace2`: that the agent
  commits on its branch (it is granted `git commit` and told to, and
  `commitPending` is the fallback, which has never run on a real night's slot),
  that the land is not refused by the operator's own uncommitted Obsidian files
  (the one open question, filed as its own board task), and that the pane's
  paths for the landed notes read as present. Settle, after the first night
  Dreaming runs on a build that carries it, from a shell that can read
  `DATA_DIR`: `git -C /workspace2 status --porcelain` should print nothing;
  `SELECT run_id, night, attempted_at FROM dreaming_pending` should return no
  rows once the land finished, or one row whose night's last
  `SELECT status, message FROM merge_queue WHERE run_id = <it> ORDER BY
  created_at DESC LIMIT 1` says why; and `git -C /workspace2 log --oneline -3`
  should show the merge. A night refused with "has not landed in the vault yet"
  is that last case.

- **Dreaming's timer has not been read off a live install, and nothing has
  shown a restart leaving it armed**: the 16 fires above are inferred from
  transcript times, the 14 days without a 03:04 session cannot be told apart
  as quiet, refused or never fired, and the three off-time sessions are
  unexplained. `reconcileDreamingOnBoot` and `armDreaming` have not been seen
  to run across a restart; two faults a press cannot expose were found only by
  reading the code. Nothing enforces that an agent reads `CLAUDE.md` first.
  Settle, from a shell that can read `DATA_DIR`: `SELECT night, outcome,
  run_id FROM dreaming_nights ORDER BY night` and `SELECT origin, started_at
  FROM runs WHERE origin_ref LIKE 'dreaming:%'` in `usagefoundry.db`, then
  compare each night with the data directory's restart times.

- **`repairDreamingNotePaths` has not been run against a real ledger**: it
  re-derives `note_path` once per install for rows attached while the parser
  kept the last line of an item's report, which in the 19 transcripts read on
  2026-10-08 was a hub for 45 of 49 multi-file items. It was written without
  `/data` readable, so the number of live rows holding a hub, and what they hold,
  are unknown, and it has been exercised only on seeded rows in
  `dreamingLedger.test.ts`. Settle, from a shell that can read `DATA_DIR`,
  before and after one boot of the build that carries it: `SELECT signature,
  note_path FROM dreaming_notes WHERE note_path LIKE '%MOC.md' OR note_path LIKE
  '%Standing Failures%'` in `usagefoundry.db` should return rows before and none
  after, `SELECT value FROM settings WHERE key = 'dreaming.notePathsRederivedAt'`
  should hold an instant after, and the boot log should say how many notes it
  repointed. Rows still listing a hub afterwards belong to a run whose events
  retention has deleted, or whose report never listed the note first, and are
  the ones to `forgetNote` or fix by hand.

- **The vault's per-repository check has not gated a real Dreaming night**: `landVerifyCommandByRepo` is built and tested against scratch repositories with a stub command, and the operator has not entered a value for the vault. Unseen: that `python3` resolves on the verify child's `PATH` (`agentEnvironment`'s) in the container, that `_Meta/qc.py` run with the night's slot as its working directory checks the slot's notes and not `/workspace2`'s (it reads `Path(__file__).parent.parent`, so it should), and how long it takes against 2,335 notes. Settle, after entering `/workspace2: python3 _Meta/qc.py` in Settings and a night's branch is queued: `SELECT status, message FROM merge_queue WHERE run_id = <the night's run> ORDER BY created_at DESC LIMIT 1`, where a pass shows the land and a refusal quotes qc's last output.
