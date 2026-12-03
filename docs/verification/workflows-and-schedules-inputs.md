# Verification: Workflows and schedules — inputs a press of Run fills in

[← Verification index](../verification.md)

## Verified

None yet. What was measured on 2026-12-03 is a suite run, a typecheck and a
build, recorded in the first item below because none of it exercised the
feature the way an entry here means: no browser, no container, no agent.

## Not yet verified by hand

- **Nothing about workflow inputs has been exercised outside the suite,
  2026-12-03.** Measured on the working tree that added them, on a macOS host:
  `npm run typecheck` clean, `next build` green, and `npm test` green apart
  from 21 failures that are that host's environment and not this change's
  (Codex-home, mount-point, index-lock and case-sensitive-path cases written
  for the Linux container). The
  suite covers the pure rules, `startWorkflow` down to `runs.prompt` under a
  paused fleet, and the run and schedule routes called in-process. Every item
  below is what that leaves open. Settle the suite's own caveat first, in a
  checkout inside the Linux container those 21 were written for:
  `NODE_ENV=development npm ci --include=dev && npm test`.

- **`npm run smoke-pages` has not opened the seeded input, 2026-12-03.**
  `scripts/smoke-pages.mjs`' seed now declares one input whose default is
  longer than a 390px line and names it in the block's task, which is what
  puts the Run page's Inputs card, the editor's populated *Inputs asked at
  Run* and the instance page's Inputs under its four assertions. The script
  exited 2 on the host above: Playwright is not installed there. Settle:
  `npm i -g playwright && npx playwright install chromium && env -u
  __NEXT_PRIVATE_STANDALONE_CONFIG npm run build && npm run smoke-pages`, and
  read its first line for which artifact it served.

- **The editor's *Inputs asked at Run* card has never been drawn.** Unseen at
  any width: adding a row, *Move up*, *Remove*, *Add input* switched off at
  twelve with its sentence, the refusal under the canvas after a rename leaves
  `{{old}}` in a block, the info note after the last input is removed with a
  placeholder still in a task, and the leave-page question after only a
  default was edited. Settle: start the built app against a scratch
  `DATA_DIR` with a `CLAUDE_BIN` that exits 1, open `/workflows/new` in
  Chromium at 1280px and 390px, declare two inputs, use one in a task, and
  walk that list reading the notice under the canvas at each step.

- **The Run page's input fields have never been drawn or pressed.** Unseen: a
  label of 80 characters and a name of 40 with no space in it at 390px, the
  "(required)" suffix, a press with a required field emptied (the refusal in
  the notice and the page's re-read), a field nobody typed in following a
  default saved in another tab at the next poll, and a paste past 8,000
  characters refused by the server with the length it saw. Settle: on the
  install above, `POST /api/workflows` the body `scripts/smoke-pages.mjs`
  seeds with a second, optional input, open `/workflows/<id>` at both widths,
  clear the required field and press Run, then fill it and press again.

- **The instance page's Inputs card and its provenance line have never been
  drawn.** Unseen: a value of several thousand characters scrolling in its own
  box above the breakpoint and released below it, a pasted stack trace keeping
  its spaces, "Left empty" for an optional input sent empty, "Started from a
  chat proposal" in the header, and "you, from a chat proposal" in the
  workflow's history. Settle: press Run as above with a 6,000-character value
  and an empty optional one, open the instance at 1280px and 390px, then
  approve a chat card for the same workflow and open that instance and
  `/workflows/<id>`.

- **No agent has been started on a filled task.** Every case stops at
  `runs.prompt` or the instance's graph, with the fleet held or a
  `CLAUDE_BIN` that cannot spawn. Unread: the prompt a child was actually
  handed, an orchestrator block's deciding turn on a filled brief and the
  standing instructions its emitted runs took, and a loop's second pass and a
  block created after a merge still reading the instance's filled text after
  the workflow was edited. Settle: with a stub `CLAUDE_BIN` that writes its
  stdin and argv to a file and exits 0, press Run on a graph of a run block,
  an orchestrator block and a two-pass loop that each use one input, edit the
  workflow's task while it runs, and read the files.

- **No schedule has fired on saved defaults, and none has met an input added
  after it was saved.** `runOrigin.test.ts` calls `startWorkflow` with a
  schedule's trigger; `tickSchedules` has not fired a workflow that declares
  inputs. Also unseen: the schedule card's refusal for a required input with
  no default, and what a fire records once such an input is added to a
  scheduled workflow. `fireIfDue` records every `scheduleRefusal` sentence
  under `last_code` `unbudgeted`, so the card's wording for that code is
  what a reader would see beside a sentence about an input. Settle: schedule
  a budgeted workflow whose input has a default every hour, let a window
  fire and read the run's prompt; then clear the default, wait for the next
  window, and read the card and `sqlite3 $DATA_DIR/usagefoundry.db "select
  last_code, last_reason from workflow_schedules"`.

- **The container has not been built with this change, and the migration has
  not met an existing database.** `docker compose up --build` was not run.
  The five new columns (`workflows.variables`,
  `workflow_instances.variable_values` and `proposal_id`,
  `chat_proposals.workflow_run` and `instance_id`) have been added only to
  the suites' fresh databases; `schemaMigration.test.ts` names none of them.
  Unseen: an install with saved workflows, live instances and pending
  proposals booting on them, an instance from before the columns drawing no
  Inputs card and reading "you" in the history, and a workflow saved before
  them whose task holds `{{x}}` still starting with the braces as written.
  Settle: copy a production `usagefoundry.db` into a scratch `DATA_DIR`,
  `docker compose up --build` against it, then `sqlite3
  $DATA_DIR/usagefoundry.db "pragma table_info(workflow_instances)"`, open
  an old instance page, and press Run on an old workflow under the new-work
  hold.
