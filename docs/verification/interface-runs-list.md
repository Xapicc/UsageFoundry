# Verification: Interface — the runs list

[← Verification index](../verification.md)

The runs list (`/runs`): its Fleet card and pick-up sheet, its narrowing from
a link, its Review column and its fix rounds. Split out of
[interface-run-pages.md](interface-run-pages.md) on 2026-12-05, which keeps the
run page and `/runs/live`; every other page, the panels and the API payloads
are in [interface-pages-and-api.md](interface-pages-and-api.md).

## Verified

- **The Fleet card follows `/api/fleet` without a reload, 2026-10-17**, the
  standalone bundle built from `ea41bda8`, a throwaway `DATA_DIR`, a
  `CLAUDE_BIN` that cannot spawn, headless Chromium at 1280. `/runs` on an
  empty install read "Nothing is in flight." with Stop everything disabled and
  no badge. A second client then posted `{"action":"pause"}`, and "new work
  held" appeared 4,015 ms later. A `queued` row inserted into SQLite was in
  `/api/fleet`'s counts at once (held, so nothing promoted it), and the card read
  "1 queued." with Stop everything enabled 4,043 ms later, after three
  `GET /api/fleet`s. A second bundle from the same tree with
  `FleetControls.tsx` at `773c89a9`, before the poll, failed both waits at
  12 s: one read at mount, and still "Nothing is in flight." No console error
  on either. Caveat: the run was inserted, not started, so no run that went
  `running` through the loop was watched. That a poll answer landing after a
  press's own is discarded was read from source, not raced.

- **The pick-up sheet pressed in a browser, 2026-10-17**, the bundle above
  rebuilt at the same commit, with two `stopped` rows (limit 5, `iterations` 1
  and 2, `spent_usd` 1.00) under the hold. The sheet opened with "More work
  cycles" at 1. With a spending limit of 0.5 typed, the press was refused
  whole, and the card read "None of those 2 runs could be picked up.
  aaaaaaaa: This run has already spent $1.00. … bbbbbbbb: …", naming both runs.
  Pressed again with the spending field cleared, it read "Picked up 2 runs."
  Both rows were `queued`, with stored caps of 2 and 3. The one console error was
  that refused press's 400. `npm run smoke-pages` 100/100 against this bundle.
  Caveat: neither row had a granted cycle; that arithmetic is
  `fleet.test.ts`'s.

- **An untouched pick-up sheet keeps each run's spending limit, and its inputs are named, 2026-10-25**,
  the standalone bundle built from `1fd87a73`, a throwaway `DATA_DIR`, a
  `CLAUDE_BIN` that cannot spawn, new work held, headless Chromium at 1280, two
  `stopped` rows (one stored with `maxRunCostUSD` 5, one with none). In the open
  dialog `getByLabel(/More work cycles/)`, `getByLabel(/Spending limit/)` and
  `getByLabel(/Remove each run's spending limit/)` each resolved to one control
  (the first holding `1`, the third `role="switch"` with `aria-checked` false),
  and a click on the first label focused its input. Pressed with nothing
  touched, `POST /api/fleet` carried `"budget":{"moreIterations":1}` and the
  limited row's stored `maxRunCostUSD` was still 5. With 8 typed and the switch
  turned on, the spending field was disabled, the body carried
  `"maxRunCostUSD":null` and both rows read `null`. Switched on, then Cancel,
  then reopened: the switch read off. `npm run smoke-pages` 100/100 against this
  bundle. Caveat: the typed-number press (a limit of 8 set on every run) was
  asserted by `fleet.test.ts`, not driven in the browser.

- **`/runs` opens narrowed to a finished status from a link, 2026-11-09**,
  standalone bundle built from the commit "Open /runs and /tasks narrowed from
  the waiting line's links" (named by subject: the branch's hashes were
  rewritten after the run) and served by hand (`npm run
  smoke-pages` on the same bundle: 104 of 104 page loads clean), a throwaway
  `DATA_DIR` holding nine settled runs (two needs-review, four failed, one
  stopped, two completed, ages from 1 hour to 30 days) and one paused run,
  headless Chromium at 1280. `/runs?status=needs-review`: "Finished in the last
  24 hours" held the one needs-review run of the day, the fold was open on
  "Needs review" with the one from 30 days back, "In flight" kept its paused run,
  and "Showing needs-review runs only · Show all" sat under the finished
  heading. `?status=failed`: the day's two failed runs, the fold open on Failed
  with the two older. `?status=paused` still narrowed only "In flight", with the
  fold closed on All. `?status=bogus` and `?status=all` drew "“bogus” is not a
  status this page narrows to." with no run in "In flight". From `?status=failed`,
  Show all went to `/runs` and the fold went back to All and closed. The
  dashboard's strip, clicked from `/`, landed on the first two URLs with the fold
  open, and its counts (2 and 2) equalled the rows on the page (1 + 1, and 2 in
  the day band). No console error; at 390 the document's `scrollWidth` equalled
  its `clientWidth` on three narrowed URLs. Caveat: the fold held at most four
  rows, so a narrowed fold or day band paged past its first page was not driven,
  nor was a URL change under a page that is on the day band's second page. The
  Fleet card's "Pick up N stopped" follows the narrowed day band (2 under
  `?status=failed`, 3 without) — read as the rule it already had, not decided.

- **The runs list's Review column, 2026-12-05, branch `runs-review-column` on
  main `a523bcc5`, standalone build, headless Chromium in a throwaway
  container of the image.** Ten ended runs and their reviews seeded through
  `migrate()`, the In flight band answered by a fixture, eight widths from 390
  to 1440px, the ascii skin at 1024 and 1280. `GET /api/runs` carried the
  outcome for each seeded state and `fixRound: 2` for a run two send-backs
  deep. No width scrolled sideways and no console error: at 768px the table
  was 502px in a 504px pane with the column not drawn and its words under the
  status, and from 1024px the column took 76 to 115px, leaving Run 176px there
  and 432px at 1280. Caveat: at 768 to 1023px the line under a 79px Status
  column makes a history row 132 to 152px tall; one engine.

- **Fix rounds grouped under the run they fix, 2026-12-05, uncommitted on
  main `5dd7fd43`, standalone build, headless Chromium in a throwaway
  container of the image.** Eight runs seeded into the database the booted
  server had migrated: a local branch whose original and two fix rounds all
  settled in the last day, a second whose original settled two days ago with
  round 1 settled in the last day and round 2 parked, and two unrelated runs.
  `GET /api/runs` carried `fixChain` (the original's id and the round) on
  every round, the original off the page included. The 24-hour band drew
  "Fix round 1" and "Fix round 2" under their original; the round whose
  original sits in the older fold, and the parked round in "In flight", each
  drew its task with "fix round n of run dddd0001" under it. At 1280, 1024,
  800 and 390px and in the ascii skin at 1280: every load 200, no console
  error, nothing scrolling sideways, and no box wider than a parent that is not
  a scroll container (parents drawn `display: contents` excluded). The id
  link's target measured 45px tall at 390px. Caveat: the seeded rows carry no
  ending and no spend, the older fold was not opened, one engine.

- **Fix rounds drawn apart from the runs they follow, 2026-12-05, uncommitted
  on main `3cfdc05d`, standalone build, headless Chromium in a throwaway
  container of the image.** The seed above plus a third chain whose one round
  is the last row of the 24-hour band. Every nested round's row computed
  `rgb(240, 240, 243)` in light and `rgb(30, 30, 32)` in dark, on a card of
  `--bg-raised`, and every other row was transparent, the two rounds that
  lead their group included; those two drew a `fix round n` badge. At 1280
  in both schemes, 1024, 800 and 390px and in the ascii skin at 1280: every
  load 200, no console error, nothing scrolling sideways, no box wider than a
  parent that is not a scroll container. The id link beside the badge measured
  45px tall at 390px. Caveat: judged by eye from screenshots; in dark the
  wash is 12 levels under the card and reads faint; hover over a round was
  not looked at; one engine.

## Not yet verified by hand

- **The Review column has never drawn `reviewing`.** The review seeded
  `running` above read `review failed`, because the boot's reconcile fails a
  review no process holds. Settles it: let a local run end with
  `localAutoReview` on and open `/runs` while its review runs.

- **The Fleet card has not been watched under `docker compose up --build`.**
  Open: the card's count following a run that a schedule fires or the queue
  promotes into `running`, on the shipped image. The command that settles it:
  bring the image up, open `/runs` on an idle install, start a run from a
  second tab, and watch the card for 10 s without a reload.

- **The runs list and ⌘K search have never been driven in a browser.** Open:
  paging without repeats, Failed over the whole history, debounced search, the
  24-hour boundary (one fold request a minute), old runs in ⌘K.
  `/api/runs?status=nope` should answer `Unknown run status: nope`.

- **Fix rounds have never been grouped over a real install's runs.** The
  install this was written on held 78 `review-fix` runs on 2026-12-05, 74 of
  them from the week before. Open: how the bands read with chains of three
  rounds and more, and with automatic send-backs arriving while the page is
  open. Settles it: `docker compose up --build` with the change, then open
  `/runs` and watch an automatic send-back land.
