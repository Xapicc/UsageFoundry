# Verification: Interface — the dashboard's top row and the live-telemetry card

[← Verification index](../verification.md)

Split off [interface-pages-and-api.md](interface-pages-and-api.md), which holds the other pages, the panels and the API payloads; what `npm run smoke-pages` draws of the dashboard's states is in [interface-smoke-pages.md](interface-smoke-pages.md).

## Verified

- **The dashboard's three-column top row was measured in headless Chromium**
  against the built stylesheet and a stand-in shell: from 1280 to 1920 the
  window card is 50.0% of the row and the tile 256px; at 1180 and 1024 it is
  two columns, as half of a 760px row leaves the middle track 85px.

- **The collapsed live-telemetry card fits its 533px cell, 2026-09-04**:
  rendered alone via `renderToStaticMarkup` in headless Chromium with six runs
  and the widest plausible figures, all five columns fit unwrapped; at 390px
  `Table stack` turns each run into a labelled block.

- **`/` fits 1280×800 in the common state, 2026-11-08** (branch
  `uf/usagefoundry-721638d11c0b-1-7bda2526`, after `5d53ab75`). The built
  standalone server was run over a scratch install in headless Chromium, with
  `GET /api/usage` answered by a patched copy of its own response. The common
  state had both windows on the provider's reading, a run working, one Codex
  sign-in and no notice. `main`'s content ended 27px above its 748px viewport,
  counting the 48px bottom padding. The same layout with no run working left
  19px; with no telemetry and a trailing week, 157px. It overflowed by 18px
  with the fleet-held notice and a per-model wall line showing. Nothing ran
  sideways at 1280 or 390, and the console was clean. **Caveat:** the data was
  mocked, not read from transcripts, and only 1280 and 390 were measured.

- **`/` carries the waiting line and still fits 1280×800, 2026-11-08**
  (branch `uf/usagefoundry-721638d11c0b-1-7bda2526`, after `13abb5a4`). The
  previous entry's harness, run again over the built standalone server: with
  the line showing "Nothing is waiting on you.", five counts, three counts with
  one unknown and one floor of zero, and a 500 from `/api/waiting`, `main`
  ended 3px above its 748px viewport at 1280×800 with a run working and with
  none. The line alone overflowed it by 17px (a 20px line and 16px below it
  against the 19px the page had, derived from that overflow); the grid's foot
  margin applying only while a notice follows it, and 12px under the line,
  brought it back. Nothing ran sideways at 390 or 1280. The only console error
  was the browser's note of the injected 500. Separately, the real route over a
  scratch database seeded with two `needs-review` runs, one recent failure,
  two pending proposals, three open operator-only tasks and one branch a commit
  ahead of its target answered 2, 1, 1, 2 and 3, and the page drew all five as
  links to `/runs`, `/runs`, `/branches`, `/chat` and `/tasks`; 70 branches in
  one scratch repository answered a floor of 60, in about 50ms a call, the same
  as `/api/branches` over that repository. **Caveat:** the usage figures were
  mocked as before; only 1280 and 390 were measured; no one has looked at the
  page in their own browser; and that repository was tiny, so the 50ms says
  nothing about the install's real checkouts.

## Not yet verified by hand

- **The dashboard's top row has not been seen over real transcripts.** Its
  composition at 1280 and 390 was measured over a mocked `/api/usage` (above).
  Still unseen: 1920 and the `lg`-to-`xl` band with real figures, and a real
  run's telemetry switching between the card and the idle line. Open `/` at
  1920 and about 1100 with a run in flight.

- **The live-telemetry card has not been seen in the real row (2026-09-04)**:
  its bottom edge beside the 16rem tile, and the phone case with a six-run list
  between the meters and everything below. Open `/` at 1920 and about 390 with
  a run in flight.
