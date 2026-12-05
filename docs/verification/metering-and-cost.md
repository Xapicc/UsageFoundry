# Verification: Metering and cost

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

- **Dedup verified:** 99 → 31 records.

- **Dedup keeps each turn's highest-output line, 40,885 turns / 1,011 files,
  2026-08-21:** the last line held the most output in 27,228 of 27,228
  multi-line turns; first-seen understated output 15.6% on CLI 2.1.226 and
  74.9% on 2.1.238.

- **Incremental re-scan picks up records appended mid-session.**

- **Model-ID canonicalisation:** `us.anthropic.claude-opus-5-20260101-v1:0`
  and `claude-sonnet-4-5@20250929` resolve, `claude-nextgen-9` stays unknown,
  `claude-opus-4-1` keeps its own $15/$75.

- **A zero-token `<synthetic>` turn is not an unpriced model** and incurs no
  fallback charge.

- **5-hour windows open at their first turn, not on the hour:** the CLI's reset
  formatter emits minutes and nothing local records the instant. On 4,663 real
  turns 86 moved back into the window really open; the old rule re-armed the
  session guard 17 minutes before Anthropic's window closed.

- **Attribution tables reconcile over 998 real turns:** effort, sub-agent and
  skill each match the window total ($138.3639) within rounding.

- **Calendar periods, 9,200 real turns / 303 files, `Europe/Berlin` on a UTC
  host:** days break at local midnight with every turn in one bucket; the
  weekly bucket matched the weekly meter ($1,228.79) and a $700 week pro-rates
  to $100.00 a day. Nine unit tests add DST and the no-ceiling case.

- **OTLP ingest over HTTP:** a captured batch inserts 1 row and its replay 0;
  a non-JSON body still gets 200 so the exporter stops retrying; no column
  holds `user.email` or an account UUID.

- **OTLP transport, captured from a real headless `claude -p`, CLI v2.1.226:**
  uncompressed JSON to `/api/otlp/v1/logs` and `/v1/metrics`; the event is
  `event.name` `api_request`, the documented `claude_code.api_request` being
  the record body. The parser accepts both.

- **OTLP parser, 13 assertions on the captured payloads:** extracts cost,
  tokens and run id, drops `user.email` / `user.account_uuid`, inserts 0 on
  redelivery, and returns empty rather than throwing on malformed input.

- **Live from runs card, real database via the live ingest route:** counts
  only the five in-window, run-attributed requests, takes status from the
  `runs` join, and never reaches `session.costUSD`; it vanishes when *Agent
  self-reporting* is off.

- **Live from runs card rendering, `npm test` 5 cases:** the first-party figure
  never renders without the three sentences that keep it from reading as an
  addend; a `TOP_RUNS`-capped list says how many runs it left out.

- **Plan detection** reads `Claude Max 20x` from `.credentials.json` with no
  identity crossing the wire, caches 60s including misses, and says "plan
  unknown" without error; a redirected `CLAUDE_HOME` reports no plan rather
  than the wrong one.

- **`rate_limit_event`'s shape, read off the pinned binary, 2026-09-09**
  (`grep -ao` in `bin/claude.exe`), then a stubbed event through the
  standalone bundle: `/api/usage` kept `utilization` 0.15/0.06 undivided, the
  card drew "5-hour 15.0%", and `allowed_warning` drew the unhandled notice.
  - `status`: `allowed`, `allowed_warning`, `rejected`
  - `five_hour`, `seven_day`, `seven_day_overage_included`, each
    `{utilization, resetsAt}`: a fraction that can exceed 1, epoch seconds
  - read from `anthropic-ratelimit-unified-*` headers; emitted on change, not
    on a cadence; absent on API-key, Bedrock and Vertex sessions

- **A provider window at 100% is projected at `now` whatever this disk holds,
  measured 2026-11-10 on the compiled build of this branch:** a constructed
  session reading of `utilization` 1 resetting in 2h, no typed ceilings,
  `buildSnapshot` chained into `windowOutlook` and `outlookLine`. With no local
  entries, with turns all newer than `fetchedAt` and idle, and with them
  burning $10/h, the line now reads "Runs out now at <rate> — 2h before reset"
  under "0% left"; the board task's own measurement of the build before the
  change (not re-run here) was a null projection and "Lasts to reset" at
  $0.00/h, $0.00/h and $10.00/h. 99% with the same local history still reads
  "Lasts to reset at $0.00/h", as intended. `windows.test.ts`'s six new
  cases that name this state fail on the old `candidatesFor` and pass on the
  new, 78 of 78 in the file. **Caveat:** the readings are constructed; no live
  response was taken at the wall, so that the real endpoint reaches
  `utilization` 1 in this state is inferred from `fractionOfPercent` not
  capping.

- **The snapshot's rollups are one pass per span, measured 2026-11-30 on the compiled build of this branch.** A synthetic store under `$TMPDIR` (84,000 entries, 1,200 transcript files, 124 MB of JSONL across 180 days) drove warm `buildSnapshot`, best of 100 calls: **13.7 ms down to 7.3 ms (−47%)**. Before, each call re-folded every 5-hour block from its entry array with an allocation per entry, allocated a filtered copy of the trailing week and walked it five times (the total, three breakdowns, the since-fetch residue), and allocated a second filtered copy of the trailing hour; now it is one pass in `buildSessionBlocks`, one cursor over the week, one cursor over the trailing hour, and the one full reduce the total still needs. The rewrite is bit-identical to the committed implementation across 404 cases — the whole fixture plus randomised boundary, reset and weekly-rollover sets, with and without a provider reading — and `windows.test.ts` pins the block's aggregate and its attribution lists by hand values. **Caveats:** the fixture is not the operator's real store, and the route-level `/api/usage` median moved less (32.9 to 23.6–31.3 ms across three interleaved-bench runs), because what remains there is `scanUsage`'s warm walk, the three unchanged `buildPeriods` calls and the response gzip; the larger poll cost this run measured, the `/api/runs` queue band at 204 ms, sits in `orchestrator.ts` and went to the board task instead.

- **The snapshot gain re-measured after the review fix, 2026-11-30: the function-level win stands at median/p95; the route-level gain does not clear this machine's noise floor.** The branch (`e3384be2` folded the four token-addition sites onto `addTokensInto` and stated the sorted-input contract on `buildSnapshot`) and `b37be70b` were each built standalone and served the same fixture — 1,200 transcript files / 85,975 entries / 69 MB of JSONL over 180 days, three git repos, a DB of 2,710 runs / 15,924 run_events / 420 tasks. Function-level, the compiled `buildSnapshot` on the 85,975 entries, 200 warm calls in three blocks: median **19.4 → 11.5 ms (−41%)**, p95 **33.1 → 12.9 ms (−61%)**, max 47.3 → 14.0 ms, with the 252-case `now`/plan/anchor matrix bit-identical between the builds; `windows.test.ts` and `pricing.test.ts` pin the sum, and the full suite is 5,952 passing with the same two pre-existing `docClaims` index-drift failures that `b37be70b` has, typecheck clean. Served-route, the builds were benched one at a time in six alternating slots (the other stopped, each DB reset to the fixture, 3×50 warm calls per route): `/api/usage` median **45.3 → 39.6 ms** and p95 **67.3 → 47.1 ms**, but the byte-identical-code routes `/api/waiting` (76.7 → 70.4 ms), `/api/branches` (76.1 → 69.5 ms) and `/api/projects` (303.3 → 248.0 ms, ranges 259–328 vs 233–334) also favour the branch's *process* by a comparable or larger margin — a process-placement bias of the shared container, not a code effect. The route-level delta is therefore inconclusive here and the function-level number is the claim to keep; what remains in the route is `scanUsage`'s warm walk, the three `buildPeriods` calls and the response gzip, none of which this change touches.

- **A transcript past V8's string limit is read now, measured 2026-12-03 on Node 22.23.5 against the compiled build of this branch and of its parent.** One synthetic transcript of 100 KB records under `$TMPDIR`, one cold `scanUsage` per process, peak RSS from `process.resourceUsage().maxRSS` (42 MiB for an empty tree). At 600 MiB (6,273 records) the whole-remainder reader returned **0 entries and one read failure**, "Cannot create a string longer than 0x1fffffe8 characters", at 643 MiB peak; the chunked reader returned all 6,273 and every token at 169 MiB. At 200 MiB both returned the same 2,091 entries and tokens, at **463 MiB peak against 160 MiB**. The caveat is the fixture: 100 KB records are longer than a real turn's line, and RSS above the 4 MiB chunk is the collector's slack rather than anything the reader holds, which is why it is near-flat from 200 to 600 MiB.

- **What this container's transcripts make of the reader, measured 2026-12-03 over every transcript on its disk** (4,013 files, 5.5 GB, CLI 2.1.310-2.1.335), by a line classifier written to `parseLine`'s rules and then by `scanUsage` itself on the compiled build of this branch, which agreed. 779,277 lines, every one a JSON object; 184,509 `type: "assistant"` records, **none rejected** (none without `message.usage`, none without a parsable timestamp). 61,323 were the CLI's own `<synthetic>` records — model `<synthetic>`, all-zero usage, no `requestId`, `isVirtual: true`, almost all a lone `tool_use` block — at 0.01% of records on 2.1.319 and **58-65% on every version from 2.1.332**. Of the other 123,186, **none had zero tokens** and **82 (0.067%) had no `requestId`**, all one local-model session (`mlx-community/Qwen3.8-27B-4bit`) whose records carry `requestRef` instead. These are the baselines `recordDrift`'s thresholds are set against; the caveat is that it is one operator's disk, and an install that runs many such local-model sessions through Claude Code would sit nearer the 1% unkeyed threshold.

## Not yet verified by hand

- **The transcript-format notice has not tripped on a real CLI change, nor been drawn in a browser.** Its markup is pinned by `UsageNotices.test.tsx` and its counts by `transcriptRecordCounts.test.ts`; that a renamed field on a future CLI lands in `zeroTokens` or `rejected` rather than somewhere uncounted is an assumption about that CLI. Settle it on the next CLI that renames a usage field by reading `meta.records` off `/api/usage`, and draw it with `npm run smoke-pages` against a fixture whose answer carries a `drift` entry. Its `foreignUsage` count — token counts on a record of another `type`, which is how a renamed `type` shows — expects zero on real records, and **that zero is unmeasured**: the 2026-12-03 reading classified all 779,277 lines and named only `assistant`. Settle it by reading `foreignUsage` beside the `types` tally off `/api/usage` on a disk with history; the share has no threshold, so one record lights it. Not settled here — this container's `$CLAUDE_HOME/projects` held 0 files on 2026-12-05.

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

- **The metering figures measured on 2.1.226 have not been re-measured on
  2.1.260** (the pin moved 2026-09-04). Each parser degrades quietly, so a
  green build proves nothing about metering. One assist's 2.1.260 stdout has
  been parsed (2026-09-09); nobody has compared a 2.1.260 work cycle's spend,
  OTLP records or transcript against the 2.1.226 readings.

- **The pin moved to 2.1.280 on 2026-09-24, and nothing on this page has been
  re-measured against it.** Every figure above that names a CLI names 2.1.226
  or 2.1.260, because those are the builds they were taken from: the
  `stream-json` shapes `handleStreamLine` parses, the OTLP records `otlp.ts`
  reads, the compaction threshold `readCompactions` keys on, the mount points in
  `sandboxMountPoints.ts`, and the
  nine sandbox answers in `scripts/sandbox-probe/RUNBOOK.md` (whose probe pin
  follows the shipped image's and has moved with it). Those readings stand as
  history and are not claims about what the image now installs. What **was**
  checked before the bump is the cheap half, the same half 2026-09-04's was:
  every flag `buildArgs` and `sessionAgentArgs` emit is in the 2.1.280 binary
  (entry above), so a run will at least start, an unknown flag being the one
  failure here that is loud. `modelCatalogue.ts`'s `[1m]` list has since been
  read off the 2.1.280 arm64 binary and is no longer on this list (entry under
  *Agents, templates and models*); the amd64 build of that version still has
  not been read. What was **not**: a single container run on the
  new pin, so no `stream-json` line, no `result` event, no OTLP record and no
  transcript written by 2.1.280 has been through this app's parsers. Each of
  those degrades *quietly* — an unparsed line becomes a log entry, a missing
  `result` understates spend, an unrecognised compaction boundary is simply not
  seen — so a green build here proves nothing about metering. Nor does `npm
  test`: the two lists `sandboxMountPoints.test.ts` asserts are read out of
  whatever `claude.exe` is installed beside it, which in the container this
  entry was written in is still 2.1.260 (`claude --version`, checked), so that
  suite keeps passing against the build the pin just left and will not notice a
  2.1.280 change to either list until the image is rebuilt. No image has been
  built on this pin at all: the container the bump was made in carries no
  Docker client and no daemon socket, so the `npm install -g
  @anthropic-ai/claude-code@2.1.280` line is unexercised beyond the registry
  confirming that the version resolves. The first `docker compose up --build`
  with a real cycle is what settles all of it. Note also that 2.1.280 was
  **not** npm's newest that day — `latest` was 2.1.281 and `next` 2.1.282, both
  read from the registry after the pin was chosen. It was held at 2.1.280
  deliberately, so that the model-id list being measured against exactly this
  build stays a claim about the program the image installs.

- **The pin moved to 2.1.310 on 2026-10-25, and nothing measured on 2.1.280
  has been re-measured against it.** The entry above applies one version on:
  the `stream-json` shapes, OTLP records, compaction boundary, hook events and
  background-task names read off 2.1.280 stand as history. Checked before the
  bump: the flags (*Run lifecycle*), the model ids and the sandbox binds
  (*Agents, templates and models*), each read out of the linux-arm64 binary
  rather than run; and, on the host's darwin build of 2.1.310, the vault gate's
  calls, about 300 of them, which parse. What settles the rest is the first
  `docker compose up --build` with a real cycle. Chosen as npm's newest, two
  days old, and the build the host's own CLI was already on.

- **No browser has rendered the Usage by period card.** Its rollup ran against
  9,200 real turns, but its sandbox could not execute Next's edge runtime.
  Unseen: the tab strip at a narrow width, a fourteen-row daily table, and a
  798% meter clamping to a full bar.

- **A 413 from the OTLP ingest route, on the wire.** `readCappedBody` is unit
  tested; no oversized request has reached a running server.

- **The derived 5-hour boundary against a live `/usage` reading.** Argued, not
  watched; the residual offset against the real reset time is unmeasured.

- **The Live from runs card, looked at on a real telemetry-enabled run**:
  whether it reads apart from the meters and moves within one cycle.

- **What the usage endpoint sends when a window is full has not been read.**
  `fractionOfPercent` keeps a percentage above 100, and the projection treats
  1 and above alike, but every reading used above is constructed. Settle it by
  polling `/api/usage` while a real window is at its wall and printing
  `plan.session.utilization` and `plan.session.resetsAt` from each answer.
