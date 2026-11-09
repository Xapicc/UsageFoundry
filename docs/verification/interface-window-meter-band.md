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

- **The sentence is wrong for a typed ceiling whose band is cache writes with
  no declared lifetime.** Measured through `buildSnapshot` (a known model,
  1,000,000 `cacheWriteUnattributed` tokens, a $100 session ceiling: `fraction`
  0.18765, `guardFraction` 0.30015, hint `once unpriced models are charged`),
  not read off a page, and `UsagePeriods` and `RunAgentCost` are inferred to
  share it. Filed as board task 17082235.
