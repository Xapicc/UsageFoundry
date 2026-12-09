# Verification: Metering and cost — model rates and pricing

[← Verification index](../verification.md)

## Verified

- **Cost math cross-checked by hand:** `$12.843618` vs the API's `$12.8436175`
  on 54 in / 83,517 out / 12,072,025 cache-read / 471,941 cache-1h tokens.

- **Fable 5.1 / Mythos 5.1 rates, read off the pricing page, not measured,
  2026-09-04:** $10 input, $12.50 5m write, $20 1h write, $0.25 cache hit, $50
  output per MTok; cache hits bill at 0.025x base input, other models 0.1x.

- **Claude Sonnet 5.5's rates, read off the pricing page, not measured,
  2026-10-06** (`platform.claude.com/docs/en/about-claude/pricing.md`, fetched
  with `curl`): $2 input, $2.50 5m write, $4 1h write, $0.20 cache hit, $10
  output per MTok. Sonnet 5.5 has no cache footnote, so it is under "All other
  models use the standard 0.1x multiplier". The fast-mode table lists Opus 5.5,
  Opus 5 and Opus 4.8 only. The long-context note gives "Claude 4.6 and later
  models" the full 1M window at standard pricing, and the models overview gives
  Sonnet 5.5 a 1M window. Caveat: this is the published list price. It has not
  been compared with any billed or CLI-reported figure for a Sonnet 5.5 turn.

- **Claude Sonnet 5.5's cache read price was cut from $0.20 to $0.10 per MTok,
  read off the release notes and the pricing page, not measured, 2026-10-08**
  (`platform.claude.com/docs/en/release-notes/overview.md` and
  `platform.claude.com/docs/en/about-claude/pricing.md`, both fetched with
  `curl` that day). The release notes, under October 7, 2026: "We've lowered the
  price of prompt cache reads on Claude Sonnet 5.5 from $0.20 USD to $0.10 USD
  per million tokens: 0.05x the base input price instead of 0.1x. Cache writes
  and all other prices are unchanged." The pricing page agrees: the row reads
  `$2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok`, footnote 2
  puts Opus 5.5 and Sonnet 5.5 at 0.05x, and the fast-mode table still lists
  Opus 5.5, Opus 5 and Opus 4.8 only. The entry above was true when written and
  stays: turns from launch up to the cut were billed at $0.20. `pricing.ts` now
  dates the rate, 0.10x before `2026-10-08T00:00:00Z` and 0.05x from it. Neither
  page names a time of day for the cut, so the cutover is the UTC midnight after
  the note's date, the choice that errs dear. Caveat: published prices, compared
  with no billed or CLI-reported figure; the time of day is open below.

- **Claude Haiku 5.5's rates, and its prompt-length tier, read off the pricing
  page, not measured, 2026-10-08** (`platform.claude.com/docs/en/about-claude/pricing.md`,
  fetched with `curl`). The model-pricing table has two Haiku 5.5 rows. "(for
  prompts up to 100,000 tokens)": $0.10 input, $0.125 5m write, $0.20 1h write,
  $0.01 cache hit, $0.50 output per MTok. "(for prompts over 100,000 tokens)":
  $0.50, $0.625, $1, $0.05, $2.50. Both are 0.1x / 1.25x / 2x of their own input
  rate and the model has no cache footnote, so neither needs a
  `cacheReadMultiplier`; it is not in the fast-mode table. The long-context
  section reads "Claude Haiku 5.5 is priced by prompt length: a prompt of over
  100,000 tokens pays higher prices", and the model page (`/docs/en/models/haiku-5-5/overview.md`)
  puts output in the same step ("$0.50 / MTok for prompts up to 100,000 tokens;
  $2.50 / MTok for prompts over"). None of those pages defines the prompt for
  this purpose; the prompt-caching page's "total input tokens" is
  `cache_read_input_tokens + cache_creation_input_tokens + input_tokens`, and
  that is the rule `promptTokensOf` uses. Caveat: this is the published list
  price and a reading of "prompt" from the neighbouring page. Neither has been
  compared with a billed or CLI-reported figure for a Haiku 5.5 turn, so whether
  the API counts exactly those three fields at the boundary is unmeasured.

- **Model-ID canonicalisation:** `us.anthropic.claude-opus-5-20260101-v1:0`
  and `claude-sonnet-4-5@20250929` resolve, `claude-nextgen-9` stays unknown,
  `claude-opus-4-1` keeps its own $15/$75.

- **A zero-token `<synthetic>` turn is not an unpriced model** and incurs no
  fallback charge.

## Not yet verified by hand

- **The instant Sonnet 5.5's cache read price fell is a choice, not a reading.**
  Anthropic dates the cut 2026-10-07 and names no time, so `pricing.ts` switches
  at the UTC midnight after it, and a turn on the 7th is priced at the old,
  dearer $0.20. If the cut took effect earlier that day, those turns are
  overstated by up to 2x on their reads. Settle it by summing Sonnet 5.5
  `cache_read_input_tokens` from `~/.claude/projects/*/*.jsonl` per UTC hour on
  2026-10-07 and 2026-10-08 and dividing the Console's hourly Sonnet 5.5 cache
  read cost for the same hours by it: the hour the quotient drops from $0.20 to
  $0.10 per MTok is the cutover.

- **No Fable 5.1 / Mythos 5.1 turn has been metered here.** A transcript not
  spelling `claude-fable-5-1` / `claude-mythos-5-1` would price silently at the
  Fable 5 rate.
