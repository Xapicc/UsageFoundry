# Verification: Workflows and schedules — the canvas, instances, schedules, and a loop's region, link and board stop

[← Verification index](../verification.md)

## Verified

- **The workflow split into five modules, 2026-11-30** (worktree off `main`
  at b37be70b, `tsc --noEmit`, full `npm test`): spec normalisation and step
  planning moved to `workflowSpec.ts`, a block turn's plan and settlement to
  `workflowBlockTurn.ts`, the plans to `workflowPlans.ts`, the halt walk to
  `workflowHalt.ts`, the instance-row readings to `workflowReading.ts`, and
  `workflows.ts` came down from 11,259 lines to 8,173; the eleven moved names
  that the rest of the file still calls gained `export`, and all 58 of the
  file's former exports are re-exported from it, so no importer changes. The
  moved bodies are a byte-for-byte copy of the pre-split lines, checked
  mechanically against the pre-split file. Typecheck is green, and the suite
  is exactly the pre-split baseline — 5,945 pass, 2 fail (the known
  `docClaims` drift, present before the split), 17 skipped — with
  `workflows.test.ts` untouched. Caveat: no run was driven through the split
  and the smoke page did not run; what moved are function bodies unchanged,
  so the exposed surface is import wiring, which is what the typecheck and the
  suite cover.

- **A loop as a region, 2026-09-21** (production standalone build from this
  branch, scratch `DATA_DIR`, one-repo vault, Chromium): a graph whose section
  holds a run block, an orchestrator block capped at 2 and a merge block at its
  exit POSTed 200 and came back with `bodyNodeIds` `["a","d","m"]` and every
  field on the loop empty — `task` `""`, `templateId`, `agentId` and
  `promptOverride` null, `mountId` and `folder` `""`. A loop sent a task was
  refused 400 with the field named: "frames the blocks it repeats and starts no
  run of its own, so there is no task for it to do." A section ending at a run
  block was refused 400 naming the block and the block to add. The edit page for
  the saved workflow loaded with no console error, Save was enabled, pressing it
  navigated to the detail page, and re-reading the workflow gave the same
  `bodyNodeIds` — so the editor still round-trips a legal graph with the loop's
  own task, workspace, template and agent controls still on screen and their
  values dropped before the wire. Caveat: `CLAUDE_BIN` could not spawn, so
  nothing here ran a pass, and the runtime still carries the previous
  one-branch-all-the-passes contract — what a pass does with a section that
  forks or that ends in a merge block is not covered by any of this.

- **Workflows end to end, live dev server, stub CLI:** save refuses each bad
  graph by name; a four-block graph ran its roots in parallel and continued a
  branch; a failed root left its `on-success` dependent `blocked` while the
  `on-finish` one ran; deleting a workflow keeps its runs.

- **Canvas live check:** `POST /api/workflows/validate` returned each of nine
  refusals as `normalizeWorkflowInput`'s sentence and a valid graph as
  `{"ok":true}`; all four workflow pages answered 200.

- **The link that says what a loop repeats, 2026-09-21** (production standalone
  build, scratch `DATA_DIR`, Chromium 1280×1000): a four-block graph POSTed with
  a `repeats` link from the loop to the first member saved 200 and came back
  with `bodyNodeIds` derived from it; the edit page drew the region labelled
  *Repeated by Repeat it · 2 blocks in order*, the member cards marked *FIRST OF
  2* and the panel listed the section as *first* / *last — its DONE ends the
  loop*; the intra-section link's panel stated the branch rule with a Remove
  button and no pickers; the containment link's panel stated *Nothing waits for
  this link*. The same graph POSTed with `bodyNodeIds` and **no** link rendered
  identically — the link is materialised on the way in — and leaving the
  untouched page raised no unsaved-work dialog. Pressing **Repeat** and then a
  block redrew the section live, at 2 links and no refusal. Caveat: driven
  against a `CLAUDE_BIN` that cannot spawn, so nothing here ran a pass; what a
  pass *does* with the section is `stepPass`' own tests. The duplicate-link
  defect this found — the gesture appending beside an ordinary link the loop
  already had to that block, which `normalizeWorkflowInput` refuses as "set to
  start after … twice" — was fixed and re-measured green in the same way.

- **A loop's board stop condition, 2026-09-21** (production standalone build,
  scratch `DATA_DIR`, Chromium 1280×1600): `/api/workflows/validate` returned
  `{"ok":true}` for `["open"]`/0 and refused `["done"]` and `atMost: -1` as
  `normalizeWorkflowInput`'s own sentences. A graph saved with
  `["open","claimed"]`/2 read back through `GET /api/workflows/[id]` byte for
  byte and re-populated all four controls in the editor. The block's sentence
  on both the editor panel and the instance page named the project, the states
  and the number. `npm run smoke-pages` was 92/92 with no console error.
  **Not measured by hand:** a loop actually declining to start its first pass
  against a clear board — the decision is covered by `planLoopPass`'s unit
  tests and the count by `loopBoardCount.test.ts`, but nothing here drove a
  real instance through `runInstanceStep`. `npm run dev`, save a one-loop
  graph pointed at an empty project, press Run, and read the block's status
  and reason without a run appearing.

- **A workflow's history pages, 2026-09-07**, `next start`, 45 seeded
  instances: 20 by default, `?offset=999` clamps to the oldest row and
  `?limit=5000` to 100; the page drew `1–20 of 45`, Next drew `21–40 of 45`.

- **A drawn workflow cannot be discarded without being asked, 2026-09-07**
  (Chromium 1400×900, production build): the sidebar link, breadcrumb,
  Cancel, ⌘3 and quick open each raised *Discard unsaved changes?*; a
  Ctrl-click and an unchanged or typed-back editor did not. Browser Back was
  deliberately not tested.

- **A loop's board condition, thresholds and all, was driven by hand against a
  built standalone server, 2026-09-21.** A scratch `DATA_DIR` and workspace
  holding `terraServe`, `terraServe/docs` and `terraServeWeb`, seven tasks
  filed through `/api/tasks`. `/api/workflows/validate` answered
  `{"total":5,"byPriority":{"urgent":1,"high":1,"normal":2,"low":1}}` for the
  folder alone and `total 6, normal 3` with `includeSubfolders` on — the
  `docs` task and not the `terraServeWeb` one, which is the separator in the
  prefix doing its job. `?priority=urgent` answered 1 and `?priority=bogus`
  answered 400. A workflow POSTed in the pre-thresholds shape (`atMost: 4`, no
  `thresholds`, no `includeSubfolders`) came back stored as
  `includeSubfolders: false` and one `{"priority":"any","atMost":4}`, and one
  with no condition came back `null`. Caveat: no agent ran — `CLAUDE_BIN`
  pointed at a file that does not exist, so nothing here exercises a pass
  actually stopping, only the figures the decision is made from.

- **The threshold rows were measured in the browser at both widths,
  2026-09-21.** At 1280 each threshold is one line — label, number, priority,
  Remove — with the number field at its full 80px. At 390 the row wraps after
  the number and the picker takes a line with Remove, both rows breaking in the
  same place and both numbers at one x (112). The select's chosen option was
  measured against its own content box at both widths and fits in all four
  readings; before the `max-md:min-w-40` floor it had 76px for a 110px "Any
  priority" and drew "Any pr". `document.scrollWidth` equalled `clientWidth` at
  both. Caveat: measured in the default skin only — `npm run smoke-pages`
  covers the ascii one for load, not for this row.

- **The project row's two sentences were read out of the DOM, 2026-09-21.**
  With a project picked it says `5 open now — 1 urgent, 1 high, 2 normal, 1
  low`; set back to off it says `Counted before every pass, including the first
  — a backlog already clear starts no run`, the threshold rows go (0 number
  fields in the DOM) and the block's statement loses its board clause,
  ending at `or after 5 passes.` Caveat: the count is the server's, so this
  says the row draws what the route answered, not that the route counted
  right — the entry above is what says that.

- **The picker and the board were read side by side, 2026-09-21.** The loop's
  project `<select>` offered `ws`, `ws / terraServe`, `ws / terraServe/docs`,
  `ws / terraServeWeb`; `/tasks`' own filter offered the last three, character
  for character. The extra is the mount root, which the board lists only once a
  task is filed there and the picker lists always — that difference is
  deliberate and written down beside `projects`. Caveat: one mount with a label
  equal to its directory name, so this does not exercise a mount whose
  configured label differs from its path.

- **A review block and a local-provider block save, render and edit, 2026-09-28**,
  a production build driven by Playwright against a throwaway install: a graph
  of a run block on `provider: "local"`, a review block at 2 fix rounds and a
  merge block saved through `POST /api/workflows` with both fields intact; the
  same review block at 5 rounds refused with its own sentence; `/workflows/[id]`
  stating the review line and "Runs on the local model"; the editor drawing the
  review card with its "2 fix rounds" badge, its inspector with the statement
  and the fix-rounds select, and the run block's "Runs on: Local model". No
  console error. Nothing was run.

- **A section fan-in's second branch, 2026-09-29** (production standalone
  builds of `c6446d8` and `c2a9f73`, scratch `DATA_DIR` and mount, a stub
  `CLAUDE_BIN` that commits one marker file per run and reports DONE, default
  guards so every run isolates): loop `L` with `maxPasses` 1 repeating e→a,
  e→b, a→j, b→j, j→m, where e→a and a→j carry the branch. On the base build it
  saved 200 and finished with every run `completed` and `m` reporting
  `branchesLanded: 1` and no note, and `main` held e's, a's and j's commits and
  not b's, which sat on its own unmerged branch. On the fix it is refused at
  `POST /api/workflows` with "Nothing lands “B”'s branch … Link “B” to “M” as
  well", and with b→m added it saves, `m` lands 2 branches and `main` holds all
  four. Caveat: one pass, non-overlapping files so no conflict, and only the
  API door was tried, not the editor.

- **Duplicate in the block inspector, 2026-10-07** (production standalone build
  of this branch, scratch `DATA_DIR` with one mount, a `CLAUDE_BIN` that exits 1,
  Chromium at 1280px and 390px): a run block with a name, a task and a workspace
  and one press of Duplicate gave a second card in the same column 144px below the
  first (348 to 492px), selected, whose inspector read the same name, task and
  workspace. `POST /api/workflows` answered 200 with two nodes carrying the same
  `name`, `task` and `mountId`, `bodyNodeIds` `[]` and no edge. Twenty-four further
  presses reached 25 blocks, where Duplicate was disabled and "A workflow runs at
  most 25 blocks" sat beside it, named by `aria-describedby`. A block framed by
  Repeat opened an inspector with Remove block and no Duplicate. No console error
  at either width. Caveat: the frame case was driven at 1280px only, a copy of a
  block that is inside a section was asserted by `canvasGraph.test.ts` and not in
  the browser, and the copy keeps its original's name, so two cards read alike until
  one is renamed.

- **`/workflows/[id]` states a refusal, a hold and a zone before they bite,
  2026-10-07** (production standalone build of `6d2ae6f` plus the zone change,
  scratch `DATA_DIR` seeded from the compiled test build, Chromium at 1280 and
  390 with the browser in America/Los_Angeles): a workflow whose only live
  member was a `thinking` block and no run rendered Run disabled with
  `aria-describedby` on its notice, and the notice's link read
  `/workflows/<id>/instances/inst-live`; the idle workflow's Run was enabled.
  With the install hold on, both workflows carried the page notice and the
  schedule card of a switched-on schedule carried its own, each linking
  `/runs`. A daily 09:00 Europe/Berlin schedule printed
  "8 Oct 2026, 09:00 (Europe/Berlin)" beside "in 8h 6m" with the clock at
  15:54 Los Angeles time, and the editor's zone field offered 419 names with
  `UTC` first and `Europe/Berlin` among them. No console error and no sideways
  scroll at either width; `npm run smoke-pages` 96/96. Caveat: a `thinking`
  block written before the server booted was settled by its own boot
  reconcile, so the live press was inserted after boot; the open `<datalist>`
  popup was not photographed, only its options read; nothing was pressed.

- **A gate block, held, continued and stopped from the instance page, 2026-10-08**
  (production standalone build of this branch after `6f8ec783`, scratch
  `DATA_DIR`, Chromium): a workflow of two chained gates and an instance of it
  with the first held and `origin` `schedule`, both written into the database by
  hand rather than produced by Run. The instance page led with a "Waiting for
  you" card naming the held gate, with **Continue** and **Stop all** beside it
  and the sentence that a schedule started the run; the heading read "WORKING 1
  waiting for you" with no "block(s) working" beside it, and the gate's row wore
  "waiting for you" in the warn tone. Continue answered 200, the first gate read
  "continued" and the second, now reached, took the card in its place. Stop all
  opened the existing sheet; confirming it left the page "Stopped", both gates
  `blocked` with "…before anyone let it through", and no card. The workflow page
  showed "no agent" in the Guards cell and the gate's own line under its name,
  the schedule card carried the notice that a scheduled run stops at a gate, and
  the editor's palette offered "Waits for you" and drew both gates as cards. No
  console error and no sideways scroll at 1280px or 390px. Caveat: no run, agent
  or merge was involved and no webhook was configured; the 390px read happened
  after the 1280px pass had already pressed Stop, so the narrow card was not
  photographed with a gate held.

- **A press where no block reported a cost reads `—` in the workflow page's
  runs table, 2026-10-25** (production standalone build of this branch at
  `a8f53a05`, scratch `DATA_DIR`, Chromium at 1280px and 390px): one workflow
  with three presses inserted into the database, the first with two Codex
  members, the second with one Codex member and one Claude member that spent
  $1.50, the third with two Claude members that spent $0.75 and $0.25. The
  "Runs of this workflow" table, fed by the real `GET /api/workflows/<id>/instances`,
  read `—`, `$1.50 reported so far` and `$1.00` in the Spent column, and the same
  three under the "Spent" label at 390px. `npm run smoke-pages` on the same
  build: 100 of 100 page loads clean, served from the standalone bundle. Caveat: the `$0.00` this replaces was
  not re-measured on a build before the change; it is the task's report of
  2026-10-17 and what `fmtUSD(0)` with `spentUnmeasured > 0` printed. The members
  were inserted rather than started by a press of Run, so no real Codex run
  produced the zero.

## Not yet verified by hand

- **No review block has run against a real model (2026-09-28).** The block's
  loop is driven end to end only by `reviewBlockRun.test.ts`, against a stub
  reviewer and with no fix rounds: no real frontier review has been read by
  it, no fix run has been started by it, and none has been inside a loop pass.
  Open: whether a real reviewer ends on the bare `APPROVE`/`REJECT` the parser
  requires, whether a fix run on the local model answers a review well enough
  to be approved, and what the merge queue does with a batch the review block
  thinned. Settles with one loop pass of a local orchestrator block, a review
  block at 1 fix round and a merge block, and the instance page read after.

- **The pager has not met live instances**: all rows were inserted `finished`
  with no member runs, and none arrived while a page was open.

- **No loop has actually stopped on a board threshold.** The figures the
  decision reads were driven by hand against a built server and are recorded
  above, and `planLoopPass`'s any-of reading is unit-tested, but the two have
  never met: nothing has watched a pass finish, the count fall past a number
  and the block end with `tasks` and that threshold's sentence on it. Settle:
  point a loop at a scratch project holding two tasks with a stub `CLAUDE_BIN`
  that closes one per cycle, set one threshold at 1, press Run, and read the
  block's stop reason for the priority and both figures.

- **No real restart has been taken over a live loop block**; the
  `reconcileBlocksOnBoot` fix is unit-tested only. Settle: park a pass inside
  `resumeGraceHours`, `docker compose restart`; the block must still read as
  repeating and the pass resume, and a loop whose pass that boot failed must
  still read `failed`.

- **No workflow schedule has ever fired.** `decideSchedule` and its helpers are
  unit-tested, both Europe/Berlin DST boundaries included; its card has
  rendered (entry above) but `reconcileSchedulesOnBoot` has not seen a real
  restart. Settle: fire one a few minutes out, stop the container over the next
  and expect *missed*.

- **An unhalted instance's `working`/`finished`/`blocked` badges.** Tested
  against a real db; no browser has rendered them. The risk is cosmetic.

- **Stopping a whole workflow instance against real runs.** `haltPlan` is unit
  tested; no child has been signalled by `stopInstance`.

- **An orchestrator block, end to end.** Its planners are unit tested; no
  block has spawned a child, called `emit_runs` or created a run.

- **The workflow canvas, touched in a browser.** Dragging, linking, keyboard
  routes and the stored layout are all unexercised.

- **A pre-canvas workflow opened on the canvas and saved back**, to confirm
  every link survives; the derived layout is unit tested.

- **A workflow instantiated against the real CLI.** Every run so far came from
  a stub that committed nothing.

- **The rollback path.** Its stop-everything-and-record-`failed` branch has
  never run; read it rather than trust it.

- **"Stop after this pass" has not been pressed in a browser against a loop that
  was really `looping` (2026-10-08).** The card was rendered at 1280 and 390px
  from a built standalone server over a seeded instance with the loop's status
  and `stopAfterPass` patched into the page's own `GET` in the browser — the
  server restarts reconcile a seeded `looping` loop to `failed`, so a real one
  could not be held there — and the route's refusals were read by `curl` (409
  for an ended loop, 400 for a missing or non-boolean field, 404 for an unknown
  block or workflow). `loopSection.test.ts` drives `setLoopStopAfter` and the
  loop's real advance through the pass, its landing and the block behind it, so
  what is open is the click and the page's re-read on a refusal, never the
  decision. Settle: a stub `CLAUDE_BIN` that holds one cycle open, a loop over a
  run and a merge with a run block behind it, press Run, press the control while
  pass 1 works, release the cycle, and read the loop's stop reason and the block
  behind it.

- **A gate through a real Run, a real restart and a real schedule (2026-10-08).**
  `gateBlock.test.ts` drives hold, Continue, Stop, the boot sweep and a loop's
  passes against a real database, but through `advanceInstances` over inserted
  rows: no press of Run, no container restart, no schedule firing and no webhook
  receiver has seen a gate. Open: that a gate behind a real run is reached when
  that run completes, which is the `releaseDependents` path the tests skip; that
  a held gate survives `docker compose restart` with the page still offering
  Continue; that a window skipped behind a held gate is recorded as an overlap on
  the schedule card; and that `workflow.gate_held` arrives signed at a receiver.
  Settles with a workflow `run → gate`, `run → merge`, `gate → merge` over a
  scratch repository and a stub `CLAUDE_BIN`, Run pressed, the gate card read,
  `docker compose restart`, Continue pressed after it and the merge's note read,
  with `UF_WEBHOOK_URL` pointed at a local listener.
