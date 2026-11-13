# Per-surface structure: `/` and `/runs`

[← UI density audit index](../ui-density-audit.md)

Holds §3.E's heading, §3.E.1 (`/`, before `/usage` took its regions) and §3.E.2 (`/runs`). Read before editing `/` or `/runs` — and only after the notes in [updates-after-landing.md](updates-after-landing.md), which §3.E.1 predates. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 3.E — Build run (e): dashboard, runs list, branches, chat, agents, account

### 3.E.1 `/` — the dashboard

> Describes `/` before 2026-11-08, when its analysis regions moved to `/usage`.
> Read the note at the top of this document before acting on anything here.

**Files:** `src/app/page.tsx` (1156), `LiveTelemetry.tsx`, `UsagePeriods.tsx`,
`RepoSpendCard.tsx`, `Meter.tsx`.

**What it holds.** A header with a provenance strip, then **eight cards** and
**five standalone `Notice`s wedged between the first and second**:

| # | Card | Emphasis | Source |
|---|---|---|---|
| 1 | `5-hour session window` **and** the weekly window, in one card | `primary` | A |
| — | five `Notice`s (`:727`, `:755`, `:772`, `:799`, `:817`) | — | — |
| 2 | `Live from runs — first-party` | `quiet` | **C** |
| 3 | `This install, last N hours` | `quiet` | **B** (+C in the hatched band only) |
| 4 | `Rate and totals` | `quiet` | A |
| 5 | `Usage by period` | `default` | A |
| 6 | `What each repository cost` | `default` | **B** |
| 7 | `Where it went — …` | `default` | A |
| 8 | `Recent 5-hour blocks` | `quiet` | A |

Source **A** = this app's price table over every transcript on the machine
(`buildSnapshot`). **B** = `runs.spent_usd`, money this app recorded spending.
**C** = OTLP telemetry, Claude Code's own per-request cost.

**What arrived with what.** `24a886d` shipped cards 1 and 8. `5abcbaa` added
`Where it went`, `22bd9c7` and `e42e3b3` gave the page a hierarchy and added
`Rate and totals`, `f6a3f92` added `Usage by period`, `cc55c24` added the
telemetry card, `e25727d` (#108) added the install limit card, `53c685d`
(#113) added the repository card. **Six of the eight cards were appended by six
separate features and the page has never been regrouped.**

**What is fuzzy — counted.**

1. **Eight cards, no grouping.** Five of them are breakdowns of one reading and
   three are *different readings entirely*, interleaved: A, C, B, A, A, B, A, A.
2. **The three-source separation exists only as prose inside individual
   cards.** `RepoSpendCard.tsx:191-193` and `page.tsx:897-900` each carry a
   sentence saying "not the same reading as the meters above and must not be
   added to them". Nothing in the page's *structure* says it, so the rule is
   re-argued in a footnote every time a card lands.
3. **Emphasis is not doing its job.** `This install, last N hours` — a limit
   the operator set, which stops every agent when it trips — is `quiet`, while
   `Recent 5-hour blocks`, a history table, is also `quiet` and `Usage by
   period` is `default`.
4. **A permanently-visible caveat sits in a stack of four exception notices.**
   `Costs and volumes here cover Claude Code only.` (`:817-850`) renders on
   every load, in the same run as `No percentages available.`, unpriced models,
   unreadable paths and the cache bound.

**Target structure.**

**E1 — Three named regions, and they are the never-sum rule made structural
(required).** This is the one place in this document where I take the larger
change, and here is what it buys: today the prohibition on mixing the three
cost readings is defended by a paragraph at the foot of each card, which means
every future card has to re-derive it. Made a region boundary, a new card lands
in the right place by construction, and a total drawn across a region boundary
is visibly wrong rather than merely undocumented.

| Region | Heading | Cards | What its statement says (verbatim strings below) |
|---|---|---|---|
| — | *(none — card 1 leads the page)* | 1 | — |
| 1 | **`Your subscription`** | 4 `Rate and totals`, 5 `Usage by period`, 7 `Where it went — …`, 8 `Recent 5-hour blocks` | this app's price table over every Claude Code transcript on this machine |
| 2 | **`What this app spent`** | 3 `This install, last N hours`, 6 `What each repository cost` | money runs this app started reported spending |
| 3 | **`Live from runs`** | 2 `Live from runs — first-party` | Claude Code's own per-request cost, for agents this app spawned |

Region headings are `<h2>` at `CardTitle` weight — the same treatment C6 gives
the run page's, and a `<div>` rather than a `<section>` (§5.11). The fourth
column above is the **verbatim sentence** that goes under each heading,
sentence case with a full stop, in `text-xs text-ink-muted`: *"This app's
price table over every Claude Code transcript on this machine."*, *"Money runs
this app started reported spending."*, *"Claude Code's own per-request cost,
for agents this app spawned."* **No figure, meter, badge, total or comparison
may be drawn at a region level, and no region may contain a card from another
region's source.** Every card keeps its own footnote verbatim
— they are now belt and braces rather than the only defence.

Card 1 stays above all three regions and stays the page's only `primary`: it is
the two windows, and it is what the page exists to show.

**E2 — Emphasis, per card (required).** Within a region, the region's lead is
`default` and the rest are `quiet`:

| Card | Emphasis |
|---|---|
| 1 `5-hour session window` + weekly | `primary` (unchanged) |
| 3 `This install, last N hours` | `default` (was `quiet`) |
| 6 `What each repository cost` | `quiet` (was `default`) |
| 4 `Rate and totals` | `default` (was `quiet`) |
| 5 `Usage by period` | `quiet` (was `default`) |
| 7 `Where it went — …` | `quiet` (was `default`) |
| 8 `Recent 5-hour blocks` | `quiet` (unchanged) |
| 2 `Live from runs — first-party` | `default` (was `quiet`) |

Still exactly one `primary`.

**E3 — Separate the standing caveat from the exceptions (required).**
`Costs and volumes here cover Claude Code only.` (`:817-850`, including its
`Reserve headroom` link) moves **into card 1**, as the last line of its
footnote block. It is a caveat about card 1's figures and it renders always.
The four conditional `Notice`s (`:727`, `:755`, `:772`, `:799`) stay where they
are, in that order, unchanged.

**E4 — What does not change.**

- **`Meter`.** Not one line. §5.2.
- **The telemetry card stays gated on `settings.telemetryForRuns`** — do not
  render it unconditionally, and do not read the guard figure to decide.
- **`RepoSpendCard` renders no meter and no percentage of any window.** §5.1.
- **The poll cadence**: 120s, dropping to 60s only while `workingRunCount > 0`.
- **The fleet-hold sentence stays in words on the dashboard.** §5.3.
- **The provenance strip** and every figure in it.
- `UsagePeriods`' unread `granularity` / `onGranularityChange` props, kept so
  its test compiles.

### 3.E.2 `/runs` — the runs list

**What arrived with what.** `ca50657` split the form off and left this page the
overview; `ac6be76` drew the runs as one list view instead of cards and a
table; `5d5a262` added the `waiting` status; `bcba644` (#111) added
`FleetControls`; `e9109e6` (#60) added `RestartClosed`; `d193868` added
set-aside and the archive filter. Six features — and unlike every other page
here, **each one landed in its own tier** rather than at the foot of the
nearest card.

**Verdict: this is the least fuzzy data page in the app, and the provenance is
why. Change two things and nothing else.**

It already has the structure the rest of this document is trying to produce:
three tiers by recency (`In flight` with a count badge, `Finished in the last
24 hours`, and `Older runs (n)` behind a disclosure with the six-option filter
*inside* it, applying only to the older set). The `w-full max-w-0` truncating
cell and the deliberate absence of `overflow-x-auto` are landed decisions.

- **E5 — Migrate `<details>` at `:745-755` to `Disclosure`** with
  `summary="Older runs"` and `count={older.length}`. The rendered text stays
  `Older runs (n)`.
- **E5b — `RestartClosed` (`src/components/RestartClosed.tsx`, 133) does not
  change.** It is a `Notice tone="warn"` with one `Pick up {n}` button and a
  confirming `Sheet`, rendered above `FleetControls` at `runs/page.tsx:652`.
  Its count comes from the same filtered query the press reads, which is what
  stops the badge and the payload disagreeing — see §5.5. Run (e) owns the
  file and touches nothing in it.
- **E6 — `FleetControls` keeps `emphasis="quiet"`** and its `Stop everything`
  `danger` button. A quiet card holding the page's most destructive control is
  correct here: it acts on no run in particular, so §2.3 anti-rule 1 does not
  apply.

**Do not touch:** the three-section split, the filter's placement inside the
disclosure, `fmtCycleInFlight`'s column, the unlabelled `Td`s (all three are
headline cells — status, task, controls — which is what `conventions.md`
permits), or the client-side `REOPENABLE` set. §5.4.
