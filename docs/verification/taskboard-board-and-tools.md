# Verification: Taskboard — the board, its MCP tools and validation

[← Verification index](../verification.md)

## Verified

- **Run briefs named `get_task`, recounted 2026-11-14 from the vault.** 30
  refusals of `get_task` by worker runs since 2026-10-20 (16 on CLI 2.1.319,
  14 on 2.1.280/2.1.310), all `claude-sonnet-5-5`, read only over
  `~/.claude/projects`: every opening prompt in the latest batch named
  `get_task` and none named `get_my_task`, and the first `get_my_task` call
  lacked `taskId` in 24 of 219 Sonnet sessions and 0 of 96 Opus ones; each
  recovered within 1–6 s. No description or system prompt in the source told a
  model to write `get_task` into a brief — the wording was the model's, the
  `list_tasks` description imitated — so the fix is at the doors that decide
  the brief's words (`propose_run`'s and `emit_runs`' `task`, both system
  prompts). Caveat: the recount is evidence of the guidance's absence, not a
  measurement of the fix, which lands unmeasured until a recount over freshly
  written briefs after a deploy.

- **The taskboard in a browser, 2026-09-07**, standalone server, seeded
  `tasks`: a clipped 310-character brief survived a title-only save; every
  operator move worked through its own button; a refusal rendered
  `taskTransitionRefusal` verbatim; all three nothings drew; ⌘1…⌘9 matched the
  sidebar; no console error at 1280 or 390.

- **The board's MCP tools, in-process, 2026-09-07**: the real route handler
  compiled with `tsc`, tokens from `mintCapability`, 23/23 assertions. Block
  tokens lack `create_task`, `status: "done"` is refused by name, unknown ids
  are refused at all three doors; it caught `propose_run` dropping `taskId`.

- **The task link on its three surfaces, 2026-09-07**, Chromium at 1280px,
  rows seeded through `src/lib`: the proposal card names the task or "a task
  since deleted" and still offers Approve; the run page links it, still Open
  after the run completed; the board row lists the run.

- **The `taskboardForRuns` switch is off on a never-written settings file,
  2026-09-07**, Chromium at 1280px, production build; `smoke-pages` drew
  `/settings` and `/tasks` clean at 390 and 1280.

- **The board reads every task, one status at a time, 2026-09-26**, standalone
  server, Chromium at 1280px, 320 urgent Done, 1 Dropped and 30 normal Open
  seeded through `/api/tasks`. The old single `?limit=300` request answered 300
  of 351 rows with **0 of the 30 Open**; the board now draws 30/30 Open,
  320/320 Done and 1/1 Dropped from five requests (one per status, a second
  page of Done), with no truncation notice and no console error. The live
  install at the time held 816 tasks, and the old request hid 77 of 154 Open
  and 5 of 13 Claimed. Caveat: Claimed was empty in the seed, since the
  operator cannot claim, and the page-shift race between two pages of one
  status was reasoned about, not provoked.

- **`get_my_task`, in-process, 2026-09-26**: `src/app/api/mcp/route.test.ts`
  drives the real route with tokens from `mintRunCapability`/`mintCapability`,
  6/6 tests. The run's tool list gained exactly `get_my_task` and the chat and
  block lists did not; a held 808-character brief came back whole while
  `list_my_tasks` still said `bodyClipped`; another folder's task, another run's
  claimed and done ones and an unknown id got one sentence modulo the id; a
  deleted run's token read only what it held. All six failed before the change.
  Caveat: no real CLI and no model was involved.

- **Operator-only and `release_task` through the real MCP route, in-process,
  2026-09-27**: `route.ts` and `src/lib` compiled with `tsc` to a scratch
  `outDir`, `POST` called directly with tokens from `mintRunCapability` and
  `mintCapability` against seeded `runs` rows, **21/21 assertions**.
  `release_task` is on the run's list and `complete_task`'s description points
  at it; `list_my_tasks` marks the operator-only row in `openInFolder` and says
  nothing on an unmarked `held` row; a string `operatorOnly`, a blank reason,
  another run and an unknown id are each refused with nothing written; the
  holder's release left the task open, unclaimed and marked with its reason as
  a note from that run, after which `complete_task` and a second release were
  refused; a run's `create_task` filed a task marked; a chat calling
  `release_task` got its own sentence; chat `list_tasks` narrowed on the flag
  both ways and refused `"yes"`; `get_task` returned it. Caveat: no `claude`
  child was spawned, so what a model does with the descriptions is unmeasured.

- **Operator-only on the board, 2026-09-27**, standalone build on a scratch
  `DATA_DIR`, three tasks seeded through `POST /api/tasks`, Chromium at 1280px
  and 390px: the badge drew under the marked row's title, the "Who does it"
  filter left one row on Operator only at 1280px (the 390px pass ran after the
  flag was cleared and showed none, as it should), the task page's toggle cleared the
  flag through its own `PATCH` (read back `false`), the new-task toggle drew
  below Folder, no console error and no sideways scroll at either width.
  `GET /api/tasks?operatorOnly=yes` and a `PATCH` sending `"false"` were both
  400s. `npm run smoke-pages` 92/92 on the same build.

- **A restart mid-check closes the task, 2026-09-27**, standalone build of
  `7d9449c` on a scratch `DATA_DIR` seeded as a server killed mid-check: a
  `running` run holding two claimed tasks, each with a `running` validate row,
  one then released by the operator. After boot the held task was `done` with
  `completed_by_run_id` the run, the released one stayed `open`, both rows were
  `failed` with a null verdict, and the run's log said which was closed and why
  the other was not. Caveat: no child was spawned; the rows were written by
  hand, not left by a real validation.

- **The open-tasks chart, 2026-09-27**, standalone build of `7b1e1af` on a
  scratch `DATA_DIR`, with 160 rows over twenty days served by intercepting
  `GET /api/tasks` in Chromium, since the API cannot backdate `createdAt`:
  the filter row stayed 96px tall at 2056px (1758px wide) and at 1280px, the
  chart sat at its right end, choosing a project redrew the line (84→75 on
  every project, 38→44 on one), and light, dark and ascii rendered with no
  console error or sideways scroll; at 390px it wrapped under the selects.
  Caveat: the rows were made up, so no real board's history has been drawn.

- **The closed-per-day chart beside it, 2026-09-27**, standalone build of the
  working tree on `b3c1a80`, `TZ=Europe/Berlin`, forty tasks filed through the
  API with their times and statuses rewritten in Chromium: at 2056px both charts
  sat on the selects' row, at 1280px the pair wrapped to a second row at the
  card's right edge, at 390px each stacked under the selects; light and dark had
  no console error or sideways scroll, and the labels read open 16→17 with 12
  closed. Caveat: made-up rows, and the ascii skin was not rendered with rows.

- **The operator's claim, in a browser, 2026-10-01**, standalone build of this
  branch, scratch `DATA_DIR`, Chromium, three tasks filed through `/api/tasks`.
  `PATCH {status: "claimed"}` on an operator-only task answered 200 with
  `claimedByOperator: true`, no run id and the mark kept; Claim on a task's page
  drew "Held by you", offered Release in its place and stored the same; the
  board drew "Held by you" on both held rows and Claim on the open row only, no
  console error or sideways scroll at 1280 or 390; its Release, Claim and Done
  left the row open, held, then done with no holder. Caveat: no run, chat, block
  or MCP door met an operator-held task outside `tasks.test.ts`. (The
  2026-09-26 entry's "the operator cannot claim" was the rule then.)

- **A save that leaves the project alone keeps it, in a browser, 2026-10-17**,
  standalone build at `2bb95b6a`, scratch `DATA_DIR` and mount, Chromium at
  1280. A task on the mount root (form drew folder "— pick a folder —") and one
  whose folder was removed after filing were each retitled on their page with
  Save changes: both PATCH bodies carried no `mountId`/`folder`, both answered
  200, and both rows kept their stored pair. Picking another folder in the same
  form sent and stored it, and a retitle after that sent no pair. No console
  error. Caveat: 390px, the ascii skin and an absent mount were not rendered.

- **A mount root is drawn, picked and filed as a folder, in a browser,
  2026-10-25**, standalone build at `e78308b5`, scratch `DATA_DIR` and mount
  holding `RepoOne` and a symlink out of the mount, Chromium at 1280. A task on
  the mount root opened with the Folder select on "Scratch (the whole
  workspace)" (value `.`), no placeholder and no scan warning, and a retitle
  kept its mount and an empty `relPath`. A task in `RepoOne` was moved to the
  root by picking that option and saving (`relPath` `""`), and read back as the
  root after a reload. On `tasks/new`, choosing the mount offered the root
  beside `RepoOne`, and filing on it stored the root. `POST /api/tasks` with
  folder `..`, `./..`, `/` and `./escape` answered 400 naming the mount, the
  last as "resolves outside". No console error; `npm run smoke-pages` 100 of
  100. Caveat: 390px, the ascii skin and a mount that is not available were
  not rendered, and the stored-mount-removed branch of `taskProjectDraft` is
  pinned in `format.test.ts` only.

- **An empty branch diff shown beside the commits already in the history,
  2026-11-08**, production `buildValidationPrompt` from a compiled build at
  `7f86291f`, the judge a Claude Code subagent on Sonnet 5.5 with no
  repository access, 28 requests built from seven spike cases labelled
  `finished` (`scripts/validator-spike/history.mjs`, `history-report.md`). With
  no history the judge called **7 of 7** `not-finished` for work that was in the
  history; with the case's own commit as history **7 of 7** `finished`; with
  another case's commit, two pairings, **0 of 14** `finished`. Caveat: one
  sample per request, so 0 of 14 bounds the false-finished rate only below
  about 21%; not `spawnAssist`'s child; the shipped preamble was scored on
  these empty-diff inputs only, not on the spike's 40.

- **The shipped judge preamble scored on the spike's 40 cases, 2026-11-08**,
  `score.mjs --shipped` over production `buildValidationPrompt` from a build at
  `4fd7c103`, the judge a Claude Code subagent on Sonnet 5.5 with no repository
  access, one sample per case (`scripts/validator-spike/RESULT.md`,
  `score-report-shipped.md`, `io-shipped/`). **32/37** on the held-out set
  against `prompt.md`'s 34/37; false-finished **0 of 1** (0 of 2 all-in) as
  before; false-not-finished 0 of 29 held-out as before; 5 of 7 labelled
  `unjudgeable` answered so, as before. Agreement is two cases lower: cases 7 and
  20, both with patch bodies dropped to fit, moved from `finished` to
  `unjudgeable`, and case 8 (labelled `unjudgeable`) from `finished` to
  `not-finished`. A control re-judging those three by this judge gave the same
  answers under `prompt.md`, so the preamble is not shown to be the cause; case
  20 answered `finished` on a second sample under the shipped preamble. Caveat:
  not `spawnAssist`'s child under `plan` mode, and the subagent's tools could
  not be restricted to the one file it was told to read; the older 34/37 was
  Sonnet 4.5 so the two are not a clean A/B; `runs.task` stands in for the
  board's title and brief; 16 of 40 replies were saved by hand from chat.

- **The shipped preamble's 40 judged twice more, 2026-11-08**, the same
  requests regenerated by `score.mjs --emit --shipped` from a build at the head
  of `uf/usagefoundry-721638d11c0b-6`, 80 Claude Code subagents on Sonnet 5.5
  reading only their one request file (`scripts/validator-spike/repeat-report-shipped.md`,
  `io-shipped-repeat/`). **38 of 40 cases got the same verdict in all three
  samples**; cases 7 and 17 moved (`finished` ↔ `unjudgeable`, neither involving
  `not-finished`), and held-out agreement across the three was 32, 31 and 32 of
  37 with false-finished 0 of 1 each time. Both movers have a shortened patch,
  0 of the 21 whole-diff cases moved, and the chance of that by luck is 0.22; only
  case 7 names the cut as its reason. Caveat: one judge model and preamble, two
  moving cases, so the spread is a bound on sampling noise and not on another
  judge; the original judge's instructions were not recorded; 45 of 80 judges
  answered in chat and were asked to write the same reply (written verdict equals
  chat verdict in 45 of 45).

- **A task worked across two runs: the later half as the branch diff beside the
  earlier commits, 2026-11-08**, production `buildValidationPrompt` from a build
  at `4fd7c103` plus a candidate framing appended by the script, the judge a
  Claude Code subagent on Sonnet 5.5 with no repository access, 27 requests
  (`scripts/validator-spike/history.mjs --arms split`, `history-split-report.md`,
  `io-history-split/`). Six multi-commit cases the spike labelled `finished` and
  the shipped preamble also called `finished` whole (12, 16, 17, 25, 33, 37) were
  cut in two with each commit's real diff read from its repository
  (`wholeCommitDiff`). The later half alone, as today: **0 of 6** `finished`,
  3 `not-finished` (12, 17, 37, where the diff plainly lacked files the task
  names) and 3 `unjudgeable`. The later half with the earlier commits: **5 of 6**
  `finished`, 1 `unjudgeable` (12, whose `page.tsx` patch was cut). The later
  half with another case's earlier commits, two pairings: **0 of 12**
  `finished`, each the verdict that case's diff alone had got. A diff skipping the
  middle commits with only the first as history, 3 cases: 0 `finished`. Caveat:
  false-finished 0 of 15 bounds the rate below about 18% and no tighter; n = 6 an
  arm, one sample per request; the splits cut one run's commits in two, so no
  task worked across two real runs was observed; the six were chosen after
  seeing the whole-branch verdicts (7 and 19, which the preamble could not
  settle whole, and 14 and 29, whose earlier commit is larger than the history
  budget, were not run); 3 of the 12 mismatch pairs touch a file the task's own
  work touched; not `spawnAssist`'s child; 5 of 27 replies were saved by hand
  from chat.

- **`/tasks?lane=operator` opens on the lane, 2026-11-09**, the same bundle and
  seed with six tasks (open: one agent's and two operator-only; claimed: one
  operator-only; done: one of each), headless Chromium at 1280. The select read
  "Operator only (4)", Claimed held the operator-only one, Open held the two
  operator-only rows and not the agent's, Done the one. `?lane=agent` drew the
  agent's open and done rows; `?lane=bogus` drew "“bogus” is not a lane the board
  has. Show all" over the whole board with All work chosen. From
  `?lane=operator`, the sidebar's Taskboard went to `/tasks` and the select
  returned to All work; choosing All work by hand left the address at
  `?lane=operator`, which is the rule that the page reads the lane and never
  writes it. The dashboard's "2 operator-only tasks open", clicked from `/`,
  landed on the lane with Open holding those 2. No console error; at 390 the
  document's `scrollWidth` equalled its `clientWidth` on both URLs. Caveat: the
  seed had no project on any task, so the lane's counts "within the chosen
  project" were not seen with a project chosen beside a lane from the URL.

## Not yet verified by hand

- **No model has called the board tools over stdio**; that needs a billed run.

- **The taskboard tools (2026-09-07) have never met a real CLI**: unseen are
  the tool list on a first and a `--resume` cycle beside the operator's MCP
  servers, a refused `complete_task`, the token dying with the run; settle
  with a task's run after `docker compose up --build`. Unrendered: refusals
  to non-operators, chat live view, Backups, sign-out, queue priority, Open PR.

- **The external validator, end to end.** No verdict has come from the pinned
  CLI via `spawnAssist`. It rests on the spike's 40 cases, 34 of 37 on
  `prompt.md` and 32 of 37 on the shipped preamble, zero false-finished in both
  (subagent transport, judged against `runs.task`); what is unmeasured is the
  real CLI's answer under `plan` mode, a repeat of `prompt.md` to put a variance
  on its 34/37 (the shipped 32/37 now has one), and a same-model
  `prompt.md`-versus-shipped comparison over more than the three cases the
  control covered.

- **`get_my_task` is called by models, but only behind a brief that named the
  one they lack; the healthy call is unmeasured.** What was added with it —
  a run told to read its brief in full digging the body out of transcripts on
  disk — is what is unmeasured: whether a cycle handed a clipped `bodyPreview`
  calls it, once, without a refused call in front of it, before working.
  Settle it after `docker compose up --build` by starting a run from a task
  whose body is well over 200 characters and reading the first cycle's
  transcript for a `get_my_task` call and for no read under
  `~/.claude/projects`.

- **No model has called `release_task`, and the judgement it asks for is
  unmeasured.** The write is covered in `tasks.test.ts` and through the route
  in process; what is not is whether a cycle that cannot finish reaches for it
  rather than stopping with the task held, and whether it keeps `operatorOnly`
  for blockers outside the container rather than for work that was merely
  hard. Settle it after `docker compose up --build` with *Let runs use the
  taskboard* on: start a run from a task that needs a Mac, and read whether
  the task comes back open, marked, with a reason naming the blocker.

- **No model has read `claimedByOperator`.** `list_tasks` and `get_task` carry
  it, and `propose_run`/`emit_runs` refusing an operator-held id in `taskIds` is
  pinned in `tasks.test.ts`; unmeasured is whether a chat reading a claimed row
  with a null run id proposes a run for it anyway. Settle it after `docker
  compose up --build`: claim a task on the board, ask the orchestrator chat for
  a run that does it, and read the proposal or the refusal it took.

- **No local run has called `release_task` with `needsFrontier` (added
  2026-10-07).** `route.test.ts` pins in process that only a local run's tool
  list offers it and that the flag reaches the row; unmeasured is whether the
  pinned CLI hands a local model the swapped schema, and whether a model that
  gave up keeps the flag for work beyond it rather than for a run out of
  cycles. Settle it with a local sign-in and *Let runs use the taskboard* on:
  start a local run from a task beyond the model, and read whether the task
  comes back open, marked needs-frontier, with a reason.

- **No chat has searched `list_tasks` with `query` (added 2026-10-07).** The
  duplicate filing it answers was measured for runs (2026-09-25), not chats.
  Settle it on a project with more open tasks than one page (100): ask a chat
  to file something already on the board, and read whether it calls
  `list_tasks` with `query` before `create_task`.

- **The history evidence has never been shown to a validation `spawnAssist`
  ran.** Unseen: `git log --grep` with the trailer format on a real run
  branch, `wholeCommitDiff` on a real commit, and the run-log line that says
  which commits were shown. Settle with a run whose branch starts after another
  run's commit for the same task, then read `run_reviews` and the run's log.
  The same for a diff with files (widened 2026-11-08): a second run on the same
  task that commits only its share, whose `runs.worktree_base` and diff start
  are unobserved; if that base is the original fork point the earlier share is
  already in the diff and the search finds nothing new.
