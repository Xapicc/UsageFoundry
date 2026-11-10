# Verification: Interface — what a screen reader is told the guard band is

[← Verification index](../verification.md)

## Verified

- **The dashboard's two window meters announce the cause of their hatched
  band, before and after, 2026-11-09.** A throwaway copy of
  `scripts/smoke-pages.mjs`, not committed, ran only the `/ [model wall + guard
  band + lasts to reset]` visit (standard skin, 1280px, against
  `.next/standalone/server.js`) and printed every `[role=progressbar]`'s
  `aria-valuetext`. Before, with `src/app/page.tsx` passing `once unpriced
  models are charged` to both: session `34.0%, up to 41.0% once unpriced models
  are charged` and weekly `38.0%, up to 71.0% once unpriced models are
  charged`. After, with each meter's hint taken from `windowCardNotes`: session
  `34.0%, up to 41.0% counting spend since Anthropic’s last reading` and weekly
  `38.0%, up to 71.0% set by the highest per-model weekly reading`. In that
  fixture the 41.0% is spend since the provider's reading, the 71.0% is the Opus
  wall (`scopedWeekly`, which the weekly meter's `guardFraction` equals), and no
  model is unpriced. Both readings came from builds of this commit's tree, the
  before with the two literals put back. **Caveat:** the fixture's figures are
  invented and its `guardFraction`s are written by hand rather than computed by
  `makeWindow`; no screen reader has been run over either sentence.

- **A typed ceiling's band keeps its sentence, and a provider window's never
  names unpriced models, 2026-11-09.** `windowCardNotes.test.ts` builds a real
  `buildSnapshot` for each case and first asserts the band is drawn: a typed
  ceiling with one unpriced model announces `once unpriced models are charged`
  on both windows; a provider-backed pair with spend since the reading and no
  wall announces the spend on both; an Opus wall of 0.71 over a carried-forward
  0.375 announces the wall on the week and still the spend on the session, and
  one of 0.30 under it announces the spend. Putting the old unconditional
  sentence back in the compiled module failed the first two cases and not the
  third. **Caveat:** a unit test over a built snapshot, not a page.

- **The install card at its limit says "Limit reached" and speaks it,
  2026-11-09.** Against `.next/standalone/server.js` (Next 15.5.24, headless
  Chromium), `npm run smoke-pages` was 132/132 clean, and a throwaway copy of
  it printed every `[role=progressbar].uf-meter`'s head, `aria-valuenow` and
  `aria-valuetext` on `/ [warn + danger meters + install over limit]` ($12.50 of
  a $10.00 limit, guard $13.40). The install meter: head "Limit reached",
  `aria-valuenow` 100, `aria-valuetext` "Limit reached", every ascii cell filled
  and no hatched cell. Before, from board task cd4bc686's reading of the same
  visit: head "125.0% – 134.0%" over a bar with no band. The session (78.0%, no
  `aria-valuetext`) and the week (93.0% – 97.0%, "93.0%, up to 97.0% counting
  spend since Anthropic’s last reading") are as they were, in both skins.
  `InstallSpendCard.test.tsx`'s two new cases and `Meter.test.tsx`'s end-of-track
  case went red with the change reverted in the compiled modules (3 of 27).
  **Caveat:** invented figures, one fixture. A window meter at or past 100%
  with a guard band was not drawn — there is no fixture — and by reading
  `fractionOf` (unclamped) prints the same range on a clamped bar; filed as board
  task 4e628739. No screen reader has announced "Limit reached".

- **Past 100% the head is the measured figure alone, on five callers,
  2026-11-09.** `src/app/page.tsx` (session, weekly), `UsagePeriods` and
  `RunAgentCost` hand `Meter` no band from a fill of 1 or more
  (`upperBelowFullFill`), the run page's Spend bar and the workflow instance's
  "Spent across blocks" do the same and move the guard's dollars to the detail
  line, and `CodexWindows` never passed one (the board brief listing it was
  wrong). Against `.next/standalone/server.js` (Next 15.5.24, headless
  Chromium): `npm run smoke-pages` was 136/136 clean, and a new visit,
  `/ [windows past their ceilings + guard above]`, served typed-ceiling windows
  at 108.0% (guard 115.0%) and 131.0% (guard 140.0%). A throwaway copy of the
  script printed every `[role=progressbar].uf-meter` and took full-page shots in
  both skins at 390 and 1280, all four read: head "108.0%" and "131.0%" alone,
  `aria-valuenow` 100, `aria-valuetext` the same figure, no `.hatched` node, a
  full red bar (ascii: every cell filled). Before, by the board brief and by
  `Meter.tsx`'s own markup, the head was "108.0% – 115.0%"; injecting that
  markup into the page made the fixture's `/^108\.0%$/m` fail, so the fixture
  does catch the range. The seeded run (spent $12.00, estimate $1.00, cap
  $10.00) printed "$12.00 / $10.00" with detail "The guard reads $13.00", and
  the seeded instance ($22.00 of $20.00, guard $24.00) "$22.00" with "of $20.00;
  the guard reads $24.00", neither with a hatched node; at $9.00 and $16.00 both
  still drew their bands ("$9.00 – $10.00 / $10.00", "$16.00 – $18.00"). Those
  two came from the real GET answers with the figures overridden, 8 of 8 loads
  clean in both skins and widths. `UsagePeriods.test.tsx`'s full-fill case failed
  with the caller reverted in the compiled module (1 of 8). **Caveat:** invented
  figures; the 136/136 pass ran with the fixture's run-outs null and the final
  fixture (run-outs at `now`, so the page does not say "Lasts to reset" under
  108%) was run through the same checks on its own, 4/4, not as part of a full
  pass. The run page and instance page have no committed fixture (board task
  35a2879d). The banded sentence past 100%, which no caller now reaches, still
  reads as a sentence ("105.0%, up to 112.0% counting what this app estimated as
  well as what it measured") from the compiled `Meter`. Filed from this
  reading: board task 147a1ec5 (an idle window over its ceiling is projected
  null and reads "Lasts to reset" under the meter).

- **A typed ceiling's band names a cause only when the window settles it,
  2026-11-10.** `windowCardNotes.test.ts`, each case a real `buildSnapshot`
  over turns priced by `costOf` and `guardCostOf` at the `"request"` basis, as
  `scanUsage` prices them, and each first asserting the band is drawn: one
  `claude-opus-4-1` turn with 1,000 input and 1,000,000 `cacheWriteUnattributed`
  tokens ($18.765 shown, $30.015 to the guard) and no unpriced model announces
  `once cache writes with no declared lifetime are charged the dearer rate` on
  both windows; an unpriced turn alone, `once unpriced models are charged`;
  and `at the budget guard’s dearer rates` for a week holding both (the session,
  holding only the unpriced turn, keeps the unpriced sentence), for a write
  beside a scan-listed unpriced model not in the window, and for a band neither
  explains. The pre-change module, compiled in its place, failed 2 of the 3 new
  cases. `UsagePeriods` and `RunAgentCost` now pass the last sentence; the
  first is asserted through its own render, the second only through `Meter` in
  `Meter.test.tsx`'s `ANNOUNCEMENTS`. **Caveat:** unit tests over built
  snapshots and static markup, not a page; no screen reader.

## Not yet verified by hand

- **No screen reader has announced either new sentence.** `aria-valuetext` is
  asserted in `Meter.test.tsx` and read off the DOM above; what VoiceOver or
  NVDA make of "up to 71.0% set by the highest per-model weekly reading" is not
  known.

- **A typed-ceiling window has not been drawn and read on the page.**
  `smoke-pages.mjs` has no fixture for one (board tasks 7321ba8b and f70ecd30).
  The command that would settle it: start the standalone bundle over a scratch
  `DATA_DIR` whose settings carry `sessionCostLimit`, with a transcript for a
  model the price table cannot place, and print the `[role=progressbar]`
  `aria-valuetext` on `/`.

- **`RunAgentCost`'s band sentence has not been read off its own markup.** No
  test renders the card, whose `@/` imports the node test build does not
  resolve; that it passes `BAND_HINT.guardPricing` is read from the source and
  typechecked. The command that would settle it: open `/runs/<id>` for a run
  whose delegated turns include an unpriced model or an unattributed cache
  write and print the "Outside the main thread" `[role=progressbar]`'s
  `aria-valuetext`.
