# Verification: Interface — what `npm run smoke-pages` has drawn of `/`

[← Verification index](../verification.md)

The dashboard's states that the sandbox cannot reach for real, drawn from a
rewritten `/api/usage` answer by `scripts/smoke-pages.mjs`, newest first. Every
other page, the panels and the API payloads are in
[interface-pages-and-api.md](interface-pages-and-api.md).

## Verified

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

## Not yet verified by hand

- **No visit draws a warn or danger fill, or the install card over its limit.**
  Every `/` visit's solid fill is under 0.7, so each is the `bg-ok` green.
  `scripts/smoke-pages.mjs` needs a fixture with one window in 0.7–0.9, one at
  0.9 or over and `install.spentUSD` above `limitUSD` (board task 7321ba8b).

- **No visit draws a typed ceiling, a pinned session reset, "Reset since this
  reading" or a trailing "Not projected to run out".** The window card is drawn
  only with no ceiling or provider-backed (board task f70ecd30).

- **The Codex card's *limit reached* badge and a six-run live-telemetry list are
  unseen at 390px.** Both need a second invented fixture beside
  `usageWithCodexAndLiveTelemetry`.
