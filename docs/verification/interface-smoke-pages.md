# Verification: Interface — what `npm run smoke-pages` has drawn of `/`

[← Verification index](../verification.md)

The dashboard's states that the sandbox cannot reach for real, drawn from a
rewritten `/api/usage` answer by `scripts/smoke-pages.mjs`, newest first. Every
other page, the panels and the API payloads are in
[interface-pages-and-api.md](interface-pages-and-api.md).

## Verified

- **`npm run smoke-pages` draws typed ceilings, a pinned reset, "Reset since
  this reading" and a trailing "Not projected to run out", 2026-11-09.** Two
  more visits to `/`, built by `withTypedCeilingWindows` with `plan` and
  `currentPlan` set null, so a sandbox that one day held a credential would not
  turn the pin into a provider reset and leave its note undrawn unnoticed.
  `/ [typed ceilings + pinned reset + not projected]`: a session cost ceiling
  of $50.00 less a 20% reserve (effective $40.00) at 46.0% with a token ceiling
  at 38.0% beside it and a run-out in 1h 30m; a week on a 1.50M token ceiling
  less the reserve at 52.0% with no reset, so "Trailing 7 days", "No reset · old
  turns age out" and "Not projected to run out"; `sessionResetOverrideAt` 150
  minutes out, which prints "Window start set by a manual reset: usage before
  11/9/2026, 10:21:12 AM is excluded here and from the budget guard".
  `/ [reset since reading + ceilings without a reserve]`: a session on a
  600.0k token ceiling whose reset is 12 minutes behind the response's `now`
  (head "Reset 12m ago", line "Reset since this reading") and a week on a
  $300.00 cost ceiling that "Lasts to reset". Together they draw all four
  `ceilingDetail` lines: "Ceiling $40.00 API-equivalent: your $50.00 less 20.0%
  reserve · token ceiling 38.0%", "Ceiling 1.20M raw tokens: your 1.50M less
  20.0% reserve", "Ceiling 600.0k raw tokens" and "Ceiling $300.00
  API-equivalent, your estimate". The ceilings are in the browser, not through
  `PUT /api/settings`. Against the standalone bundle: 33 visits, **132/132
  clean**, exit 0; all eight screenshots read, the 390 ones at 2400px. At 390 the
  ceiling line, the run-out line (35px in a 324px box) and, in the ascii skin,
  the week's token-ceiling line wrap to two lines, the pinned note to three
  (52px), and every one has `scrollWidth` equal to `clientWidth`, so nothing
  clips. The session still reads "69% left" beside "Reset 12m ago": the
  stale-reading state `windowOutlook` documents, with the line under the meter
  saying so. The guards were exercised in throwaway copies: with
  `pinSessionReset` false exactly the four typed-ceiling loads failed with "the
  page never printed "Window start set by a manual reset"", and with a
  nonexistent key on the `meta.configuredCeilings` list both visits failed in
  all four combinations with "GET /api/usage no longer carries …".
  **Caveat:** invented figures. Filed from this reading: board task 3c8cbfe4
  (the pinned note prints `toLocaleString()`, a numeric date with seconds,
  where the rest of the card prints `fmtInstant`).

- **`npm run smoke-pages` draws a warn fill, a danger fill and the install
  card over its limit, 2026-11-09.** A sixth visit to `/`, `/ [warn + danger
  meters + install over limit]` (`usageWithSeverityAndInstallOverLimit`), built
  by `withProviderWindows` and a new `withInstallSpend` that
  `usageWithInstallLimit` now calls too: the session provider-backed at 78.0%
  (the `warn` fill, 0.7 up to 0.9) and run out in 40 minutes, the week at 93.0%
  with a guard reading of 97.0% (the `danger` fill, 0.9 and over, with the
  hatched band past it) and the install $12.50 of a $10.00 limit with the guard
  at $13.40. Every earlier visit drew solid fills at 62% or less, so each was
  the green `bg-ok`. Against the standalone bundle (Next 15.5.24, headless
  Chromium), one full pass run once this visit and the two entered above it were
  in: 33 visits, **132/132 clean**, exit 0; all four screenshots read, the 390
  ones at a 2400px viewport. Standard skin: an amber fill on the session,
  red on the week with the band visible at 93–97%, and a full red bar on the
  install card; ascii skin: filled cells in the same two colours, hatched cells
  at 93–97%. The install head prints "125.0% – 134.0%" over a bar that is full
  with no band visible, because fill and band both clamp to the track; its
  detail line "$12.50 of $10.00; the guard reads $13.40" is one line at 390.
  Contrast from computed styles, not antialiased pixels, and new:
  `interface-styles.md` records the buttons' and not the meter fills'. Fill
  against the track, light / dark: warn 5.19:1 / 8.79:1, danger 4.94:1 /
  6.41:1; against the card surface warn 5.65:1 / 6.96:1, danger 5.38:1 /
  5.07:1, all over the 3:1 WCAG 1.4.11 asks of a graphical object. In the ascii
  skin the track box is transparent and the cell colours are those two against
  the card. At 390 the run-out lines wrap to two lines in 324px boxes (35px
  tall) and every head stays on one line, with nothing clipped (a Range count
  of "2" on a head is the smaller-font band span's own rect; the box is 20px).
  `expectText` names 78.0%, 93.0% – 97.0%, 125.0% – 134.0% and the detail line.
  **Caveat:** invented figures; the green fill's contrast was not measured, and
  the install card was drawn only in danger. Filed from this reading: board
  tasks cd4bc686 (the head's range names a band the clamped bar cannot show) and
  0f049267 (the ascii install label wraps at 390, which the plain visit already
  draws).

- **`npm run smoke-pages` draws the per-model wall line, the guard's hatched
  band, "Lasts to reset" and the install card with a limit, 2026-11-09.** Two
  more visits to `/`, built from the server's own response:
  `/ [model wall + guard band + lasts to reset]` (`usageWithModelWallAndGuardBand`,
  Opus 71.0% and Sonnet 22.0% over a 38.0% weekly bar, whose band runs to the
  wall, a session band 34.0% to 41.0%, and a session that is not projected to run
  out) and `/ [install limit]` (`usageWithInstallLimit`, $4.20 of $10.00, guard
  $6.10, two Codex runs). `install` is rewritten in the browser, not through `PUT
  /api/settings`. Against the standalone bundle: 30 visits, **120/120 clean**,
  exit 0; all eight screenshots read, the 390 install ones at a 2000px viewport.
  At 390 the wall line wraps to three lines and "Runs out … 1d 20h before reset"
  to two, the install detail line stays on one, and nothing clips. The burn rate
  moved onto the week's line, as `rateOnWeekly` says. `scopedWeekly` sits inside
  `snapshot.plan`, which is null in the sandbox, so `requireKeys` cannot see it;
  a fixture's `expectText` fails the visit instead, and did on its first run when
  the string said "71%" for the page's "71.0%". **Caveat:** invented figures. The
  meters' `aria-valuetext` for the band reads "once unpriced models are charged"
  (filed as board task fa2de3a5). Still not drawn: a warn or danger fill, an
  install over its limit, a typed ceiling, a pinned reset and the "Reset since
  this reading" and trailing outlooks (board tasks 7321ba8b and f70ecd30).

- **`npm run smoke-pages` draws `/`'s meters filled, with a percentage and a
  run-out line, 2026-11-09.** A third visit to `/`, named `/ [plan ceilings +
  run-out]`, answers the page's `/api/usage` polls with the server's response
  rewritten by `usageWithPlanCeilings`: both windows provider-backed (62% and
  38% used, `fractionMetric` and `limitMetric` "plan", `limit` null), a `plan`
  and `currentPlan` fetched a minute ago, `meta.hasSessionCeiling` and
  `hasWeeklyCeiling` true, and both windows projected to run out before their
  reset. A fixture rather than a staged install because the sandbox has no
  Claude credential and a ceiling set through `PUT /api/settings` would be read
  by every later visit. Against the standalone bundle: 28 visits, **112/112
  clean**, exit 0. A throwaway copy cut down to the three visits of `/`
  (not committed) read the body text in all four skin and width combinations:
  the plain visit still carries "No percentages available", "no ceiling set" and
  "Nothing to project against" and no "% left"; the codex visit is unchanged
  (the same three strings plus `Codex` and "working"); the new one has none of
  the three strings, "38% left" and "62% left", and a "Runs out" line under each
  meter. All four screenshots were read. At 390px both run-out lines wrap to two
  lines inside a 324px box with `scrollWidth` equal to `clientWidth`, so nothing
  clips. **Caveat:** the figures are invented, so this is the page's drawing of a
  provider reading, not the server's; the weekly heading first read "Trailing 7
  days" beside a reset instant because the fixture kept the sandbox's label, and
  `buildSnapshot` calls a week with a known reset "Weekly quota", which the
  fixture now sets. Not drawn: a per-model wall line, a guard band above the
  fill, the "Lasts to reset" and "Reset since this reading" outlooks, and the
  install card with a limit. The `requireKeys` guard that stops the fixture
  overriding a field the response no longer carries was exercised: with a
  nonexistent key added to its list in the cut-down copy, exactly the four new
  visits failed with "GET /api/usage no longer carries
  `snapshot.session.noSuchWindowKey`", the other eight loads stayed clean, and
  the pass exited 1.

- **`npm run smoke-pages` draws `CodexWindows` and the live `LiveTelemetry`
  card on `/`, 2026-11-09.** A second visit to `/`, named `/ [codex + live
  telemetry]`, answers the page's `/api/usage` polls with the server's own
  response plus invented `codex` and `telemetry` keys (`page.route` on the
  pathname, `usageWithCodexAndLiveTelemetry` in the script) — a fixture rather
  than a staged credential, because `codexUsage()` needs a stub `codex
  app-server` on top of `auth.json`, and no run lives long enough under a
  `CLAUDE_BIN` that exits in milliseconds. Against the standalone bundle: 27
  visits, **108/108 clean**, exit 0, with the fixtured one clean at 390px and
  1280px in both skins. That it was *drawn*, not just clean, was read from a
  throwaway copy cut down to the two visits of `/` (not committed), which found
  the `Codex` title, two meters labelled *5-hour window used* and *Weekly window
  used*, the *1 working* badge, two run links and the "cheaper run is in the
  total above but not listed" line in all four combinations, and none of them
  on the plain visit; the 1280 standard, 390 standard and 1280 ascii screenshots
  were read (the 390 one at a 2600px viewport, since the shell scrolls inside
  its pane). The guard that the fixture was served is a harness check: with the
  route predicate broken to `/api/usagex`, all four fixtured visits failed with
  "usage fixture was never requested". **Caveat:** the figures are invented, so
  this is the page's drawing of a Codex plan and of one running run, not the
  server's reading of either; one plan (`plus`, no limit reached) and one
  working run are drawn, so the *limit reached* badge and a six-run list are
  still unseen at 390px. The text above was read by the uncommitted copy; the
  script still asserts about load and never about content.

- **`npm run smoke-pages` now opens every page file and draws `/`'s meters,
  2026-11-09.** Against the standalone bundle built in the worktree, the pass
  derived 26 pages from `src/app` and ran 104/104 loads clean at 390px and
  1280px in both skins, exit 0. A copy of the script cut down to `/` and logging
  the body text found "Session consumed" in `innerText` and `textContent` in all
  four combinations, no "Nothing to measure yet", three meters, and the headings
  *5-hour session*, *Trailing 7 days*, *What this app spent* and *This install,
  last 24 hours*; the 1280 standard screenshot read $0.14 over 3 turns for the
  session and $0.18 over 4 for the week, which is the four invented turns
  `seedTranscripts` writes (one 30 hours old, in its own session). In a scratch
  copy, a throwaway `src/app/zzprobe/[slug]/deeper/page.tsx` and
  `runs/[id]/extra/page.tsx` made the script exit 1 naming both routes before
  any build was read, and a throwaway static `aaprobe/page.tsx` raised the
  count to 27 and was requested (a 404, the build predating it). **Caveat:**
  `CodexWindows` is still not drawn — it needs a stored Codex sign-in — and no
  live-telemetry card appears in the screenshot, because no run is in flight
  (the seeded one fails in milliseconds), so that card's live state is still
  unseen by the pass. The check that `/` is not on `FirstRun` is an API
  precondition (`requireSeededUsage` reads `meta.entryCount`), not a text
  assertion, so the script still asserts about load and never about content; the
  text above was read by the cut-down copy, which is not committed.

- **The dashboard's manual-reset note prints "usage before 11:31 AM", and the
  pinned-reset visit asserts it by pattern, 2026-11-09.** `src/app/page.tsx`
  printed the pin with `toLocaleString()` ("11/9/2026, 10:21:12 AM", month first,
  with seconds, in whatever order the reader's locale gives) where the rest of
  the card prints `fmtInstant`. It now calls `fmtInstant(startsAt, now)`: a bare
  time when the pin is today, a date and time when it is not, never seconds.
  Against `.next/standalone/server.js` (Next 15.5.24, headless Chromium),
  `/ [typed ceilings + pinned reset + not projected]` printed "Window start set
  by a manual reset: usage before 11:31 AM is excluded here and from the budget
  guard." in all four skin and width combinations (the minute differs by run: the
  fixture pins 150 minutes before the server's clock), the box 324px wide and 35px
  tall at 390 — two lines where board task 3c8cbfe4 measured three (52px) before —
  and 458 by 35 at 1280. `expectText` on that fixture gained a RegExp for the
  line, because the instant is the server's clock and the harness's `expectText`
  was strings only; `printed.includes` is now `text.test(printed)` for a
  RegExp. The pattern was run against the old text, with and without seconds, and
  matched neither; the full pass is 132/132 clean. **Caveat:** the pattern
  assumes the harness browser's en-US 12-hour clock, which is Playwright's
  default and what every other time on the page already assumes, and it accepts
  a bare time or "Nov 8, 11:58 PM", but the date branch was not drawn on a page
  (it needs a run in the first 150 minutes of a day); `windowOutlook.test.ts`
  pins it, this visit does not. I did not check how Settings prints the same pin.

- **A ninth visit to `/` draws both window meters past their ceilings,
  2026-11-09.** `/ [windows past their ceilings + guard above]`
  (`usageWithWindowsPastCeiling`, built by `withTypedCeilingWindows`, whose
  window spec now takes an optional `guardFraction`): the 5-hour window at 108%
  with the guard at 115%, the week at 131% with the guard at 140%, run-outs at
  the response's own `now`. `expectText` is `/^108\.0%$/m` and `/^131\.0%$/m`,
  lines of their own, so a head that printed its band ("108.0% – 115.0%") fails
  the visit; that was checked by injecting the old head's markup into the page
  and running the regexp over `document.body.innerText`. The full pass was
  136/136 clean with the fixture's run-outs still null (its first version);
  after they were set to `now`, the visit alone was 4/4 clean, which is the only
  run of the final fixture. Read in `interface-window-meter-band.md`.

- **The run page's Spend bar and the workflow instance's "Spent across blocks"
  meter are drawn at their limits, and the visits fail on a head that prints a
  range, 2026-11-09.** `/runs/[id] [spend past its cap + guard above]` and
  `/workflows/[id]/instances/[instanceId] [spend past its limit + guard above]`
  answer `GET /api/runs/<id>` and `GET /api/workflows/<id>/instances/<instanceId>`
  from `RECORD_FIXTURES`: the run with `maxRunCostUSD` 10, `spent_usd` 12 and
  `spent_usd_est` 1, the instance with `maxInstanceCostUSD` 20, `spentUSD` 22 and
  `spentGuardUSD` 24, over the seeded rows' real answers (`requireKeys` on the
  keys the real response carries; `spent_usd_est` is absent from it, so only
  `expectText` sees that one). `expectText` is `/^\$12\.00 \/ \$10\.00$/m` and
  `/^\$22\.00$/m`, each a line of its own, plus the detail lines "The guard reads
  $13.00" and "of $20.00; the guard reads $24.00". Against
  `.next/standalone/server.js` (Next 15.5.24, headless Chromium) the full pass was
  144/144 clean, 36 visits. With `bandReading` in `guardBars` and `spendBand` on
  the instance page changed locally to take the band at a full fill (not
  committed), a cut-down copy of the script that visits only these two failed 8/8
  loads, in both skins at both widths, each on the head's pattern and on nothing
  else. **Caveat:** the two detail-line strings still passed under that change, so
  they pin where the guard's figure went and not that the head lost its range; the
  head's regexp is the only part that discriminates. Measured through
  `document.body.innerText`, so `aria-valuetext` and the hatched node are not
  asserted, and the head was not looked at in a screenshot.

## Not yet verified by hand

- **The install card in the warn fill, a window meter past 100% and the `ok`
  fill's contrast are undrawn or unmeasured.** The sixth visit draws warn on a
  window and danger on the week and the install card. A meter past 100% prints
  the raw figure, which no window fixture sets. Contrast for the green fill:
  `getComputedStyle` on `[data-sev="ok"]` against `.uf-meter`, in both themes.

- **The other ceiling pairings are undrawn.** A weekly cost ceiling with a
  reserve and a session token ceiling with one print the same two shapes as the
  lines drawn, with other figures. A pinned reset beside a provider reading
  cannot be drawn, by design: the provider's instant outranks the pin
  (`windowCardNotes`).

- **The Codex card's *limit reached* badge and a six-run live-telemetry list are
  unseen at 390px.** Both need a second invented fixture beside
  `usageWithCodexAndLiveTelemetry`.

- **The run page's and the instance page's meters below their limits, and what a
  screen reader is told at the limit, have no visit.** Both fixtures draw the
  limit only, and `expectText` reads `innerText`. Board task 35a2879d recorded
  `aria-valuetext` "$12.00 / $10.00" and "$22.00" at the limit, and below it
  (spent 9 and 16) the band in the head ("$9.00 – $10.00 / $10.00",
  "$16.00 – $18.00") with a hatched node, from a throwaway copy; this pass did not
  repeat that. A second fixture of each with those spends, and
  `page.getAttribute('[role=progressbar][aria-label="Spend"]', 'aria-valuetext')`
  read in the visit, would settle it.
