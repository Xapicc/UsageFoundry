# Per-surface structure: `/runs/new` and `/runs/[id]`

[← UI density audit index](../ui-density-audit.md)

Holds §3.C, `/runs/new` (§3.C.1) and `/runs/[id]` (§3.C.2). Read before editing `/runs/new`, the run page, its tab strip or its regions. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 3.C — Build run (c): `/runs/new` and `/runs/[id]`

### 3.C.1 `/runs/new`

**File:** `src/app/runs/new/page.tsx` (2383).

**What it holds.** Four cards — `What to work on` (`primary`), `What the agent
may do`, `When it stops`, `Save for next time` (`quiet`) — inside one `<form>`
committed by a `Start run` button and ⌘↩. **Nineteen form controls** (6
`Input`, 1 `Textarea`, 5 `Switch`, 4 `Select`, 3 `SegmentedControl`); twelve
`ResetToBaseline` markers; two buttons in the templates card; four buttons
inside two carried-template notices; two footer buttons; eight `<Link>`s; up
to nine focus buttons in the validation list. **Up to 54 simultaneously
reachable interactive elements.**

**What arrived with what.** `ca50657` split the form out of the runs page with
the three limit rows. `28e4f4b` *Make the new-run form say what each guard will
cost* added three of the four card titles, the sticky footer and `GUARD_ROWS`.
`791a83f` put it on the grouped list and added every `SegmentedControl` and
`ResetToBaseline`. `f362497` added the templates card. `ddbe231` / `f3f59a6` /
`9f02047` / `17d8d6a` each added or reworded the agent picker. `b84b382` added
the live spend guard and its hint. Four separate commits appended to
`When it stops`.

**What the reader is doing.** Answering four questions in order, then pressing
one button that starts an unattended agent that spends money. The four card
titles are a genuinely good sequence and they stay.

**What is fuzzy — counted.**

1. **`When it stops` holds 10 of the 19 form controls**, three `ListGroup`s, a
   computed summary paragraph, seven reset markers, one conditional warn
   notice (`:1820`) and three trailing hints — about **20 interactive elements
   in one card**, against 5 / 2 / 2 form controls in the other three. The
   `bypassPermissions` danger notice is at `:2276`, below the last card, not
   in this one.
2. **Three decisions cost six controls.** `Work cycles` + `Cap the work
   cycles`, `Spending limit for this run` + `Cap what this run may spend`,
   `Time limit` + `Cap how long this run may take` — a `Switch` whose label is
   different from the row it governs, and an `Input` that vanishes when it is
   off.
3. **Eight conditional blocks after the last row of controls** — three
   trailing hints still inside `When it stops` (`:2161`, `:2168`, `:2174`; the
   card closes at `:2180`) and five below the last card (`:2258`, `:2268`,
   `:2276`, `:2291`, `:2299`). Five of the eight are about one specific
   control higher up the page.
4. **Ten concept-synonym pairs.** The worst three:
   - *cycle / iteration / pass*: `Work cycles` (`:1884`) beside
     `1 means one pass and then stop` (`:1888`) beside `id="iters"` (`:1910`).
   - *guard / ceiling / limit*: `Window guards` (`:2032`),
     `No 5-hour ceiling is set` (`:2045`), `Spending limit for this run`
     (`:1932`) — **and one genuine misuse**, `each cycle carries what is left
     of it as a ceiling` (`:1938-1939`), which applies the subscription-side
     word to a per-run cap.
   - *checkout / worktree / branch / this folder*: `Own branch` (`:258`),
     `Its own checkout` (`:264`), `ROW_LABEL.isolate = "isolation"` (`:139`),
     under a row labelled `Where Claude writes` (`:1750`).
5. **One control with two names.** Visible label `What it may do without
   asking` (`:1781`); accessible label `What the agent may do without asking`
   (`:1806`).

**Target structure.**

**C1 — Settle the three words, app-wide (required, and it lands here first).**

| Word | Means | Never means |
|---|---|---|
| **ceiling** | A number set in Settings that a window percentage is measured against. | A cap on one run. |
| **guard** | A threshold on a window (5-hour or weekly) that steps a run aside or ends it. | A number of dollars or minutes. |
| **limit** | A cap on one unit of work — this run, this chat turn, this workflow, this install: work cycles, spend, time. | Anything about the subscription. |

The page is already 90% consistent with this. Fix exactly one phrase, and note
that it occurs **twice** — once in each branch of the same ternary, at
`runs/new/page.tsx:1938` (the `live` branch) and `:1939` (the other):

- `Read mid-cycle too, and each cycle carries what is left of it as a ceiling,
  so the run stops near this figure`
- `Each cycle carries what is left of it as a ceiling, so the run stops near
  this figure`

In both, `as a ceiling` → `as its own cap`. Nothing else on the page changes
wording. The same three-word table is added to `docs/agent/conventions.md` (§7).

**C2 — Promote the stop summary (required).**
`summaryLead` + `windowLines` + the no-terminus sentence (`:1853-1871`) is
what a press of `Start run` is approved against. It is Tier 1 by §2.2 clause
(c). Today it is unstyled text between the card title and the first group.
Draw it as a `Notice tone="info" quiet` at the top of the card — the same
treatment the chat's standing safety line already uses
(`chat/page.tsx:638` at `3172e0727`) — and **state in a comment that it may never be folded.**

**C3 — Collapse the three switch-plus-input pairs into `LimitField` (required).**
`LimitField` (`Field.tsx:315-374`) is exactly this shape and is already used by
`WorkflowEditor`. Three rows replace six controls, with no capability lost:

| Row | `modeLabel` | `onLabel` | `offLabel` | `unit` |
|---|---|---|---|---|
| `Work cycles` | `Whether the work cycles are capped` | `Stop after…` | `No cycle limit` | `cycles` |
| `Spending limit for this run` | `Whether this run's spend is capped` | `Stop near…` | `No spending limit` | `USD` |
| `Time limit` | `Whether this run's time is capped` | `Stop after…` | `No time limit` | `minutes` |

**Two behaviours must survive and a build run has to check both:** a limit
switched off **keeps whatever number is in its box** (`:1089-1098`), and
`htmlFor` on the row points at a control only when one exists (`:1883`,
`:1931`, `:1977`). The three `restoreRow` markers (`cycles`, `cost`, `time`)
stay on their rows.

**C4 — Move five trailing blocks to the control they are about (required).**

| Today | Moves to |
|---|---|
| `:2161` telemetry hint | the `Spending limit for this run` row's `description` |
| `:2168` no 5-hour percentage | the `Step aside at 5-hour usage` row's description |
| `:2174` keeps editing after DONE | the `Keep going after DONE` row's description |
| `:2258` rolling weekly window | the `When a limit is reached` row's group footnote |
| `:2268` a waiting run keeps its checkout | the same footnote |

Their conditions, tones and text are unchanged — only their position. Note the
prop: a `ListRow` takes `description`, not `hint` (`List.tsx:63-70`); `hint`
is `Field`'s. The two rows that are `Field`s take `hint`; the rest take
`description`.

**Four stay exactly where they are**, immediately above the footer, because
they are about the *submission* and not about a control: `:2276` (the
`bypassPermissions` danger notice — Tier 1 clause (c), and it must be the last
thing read before `Start run`), `:2291` (`formError`), `:2299` (`started`) and
`:2317` (the validation list).

**C5 — What does not change.**
- The four card titles, their order, and `primary`/`default`/`default`/`quiet`.
- All twelve `ResetToBaseline` markers. They are the only route back to a
  template's value, so §2.3 anti-rule 1 keeps them at row level.
- The four buttons inside the two carried-template notices. Tier 1 clause (c).
- Nothing on this page is folded. Every control here is answered once per run,
  which is the definition of Tier 1 clause (a) on this surface.
- The visible/accessible label mismatch at `:1781` vs `:1806` is **left alone**:
  the accessible name is deliberately the fuller one because a screen-reader
  user has no card title in earshot. Recorded so nobody "fixes" it.

### 3.C.2 `/runs/[id]`

**Files:** `src/app/runs/[id]/page.tsx` (1449), `RunLand.tsx` (634),
`RunDiff.tsx` (195), `RunReview.tsx` (164), `RunOutput.tsx` (70),
`RunAgentCost.tsx` (221).

`LiveTelemetry.tsx` and `RestartClosed.tsx` are **not on this page** — the
first is the dashboard's (`app/page.tsx:856` at `3172e0727`), the second the runs list's
(`runs/page.tsx:652`). Run (c) does not touch either.

**What it holds.** A split view: a 21rem `lg:sticky` inspector on the right
(source-ordered first, so it leads at one column) and a pane on the left behind
a five-segment `SegmentedControl` — `Log`, `Report`, `Changes`, `Review`,
`Land`. The inspector is **eleven blocks, seven unconditional and four conditional** —
the conditional four are the reopen form (`{reopenOpen &&`, `:972`), `Agent`
(`{run.agent &&`, `:1202`), `Telemetry — first-party` (`{telemetry &&`,
`:1245`) and `Checkout` (`{isolated &&`, `:1267`).

**What arrived with what — this is the diagnosis.**

- `7164d04` *Put the run on a split view with an inspector* created the column
  and the tab strip and moved `Guards`, `Checkout` and `Task` into it.
- `2cc61c1` added `Telemetry — first-party`, and retitled the handoff card.
- `f3b425c` added `Agent work` / `RunAgentCost`. `ddbe231` and `17d8d6a` added
  the `Agent` section and its two rows.
- The ButtonRow at `:925-959` collects five buttons from five commits:
  `f1f73f8` (`Try now`), `0d88856` (`Resume run`), `a84506b` (`Ask for more`),
  `d193868` (`Set aside` / `Put back`), `1bdd7ff` (the not-owner branch).
- **`6c1a270` *Run several agents on one project at once* added this card, as
`Where the work landed`; `2cc61c1` retitled it `In your own terminal`.
`36a0dbf` *Let a run's work be reviewed and landed* added the Land tab that
does the same job in the UI. Both still render, together, at `:1381-1444`.** That is the single clearest artefact of
  the problem this document exists to fix: two generations of one feature
  stacked, neither ever removed.

**What is fuzzy — counted.**

1. **Eleven inspector blocks, six heading strings, one weight.** Every
   `Section` heading is `text-xs font-semibold text-ink` (`:293`), and so are
   the two labels of the headingless stat grid. `Telemetry — first-party`
   (only when an OTLP row exists) is set identically to `Guards` (always).
2. **Twelve outcomes on one `<h2>`.** `describeRun` (`:114-265`) sets all
   twelve headlines at the same typography. They are not undifferentiated —
   each carries a `tone` that `STATE_ACCENT` (`:86-92`) turns into a left
   border, so `Working` is `info`/`border-l-accent` and `Refused to start` is
   `warn`/`border-l-warn` — but a 3px edge is the whole of the difference
   between a state you see constantly and one most operators never see.
3. **Three cost readings adjacent and unlabelled as such.** The `Spent` stat
      (`runs.spent_usd`), `Agent work` (transcript-derived, `RunAgentCost`) and
   `Telemetry — first-party` (OTLP). **Two of the three say in user-visible
   copy that they must not be added** — `RunAgentCost.tsx:211` ("never added
   to either") and `:1256-1257` ("Kept apart from the figure above rather than
   added to it") — while the `Spent` block says it only in a source comment
   (`:1091-1093`). Nothing in the *structure* says it at all.
4. **A superseded card inside the tab that superseded it** — the `Card` is
   `:1386-1441`; the Land branch that renders both is `:1381-1444`.
5. **Five names for one action.** The same button reads `Resume` / `Try again`
   / `Ask for more` (`:931-935`) and its submit reads `Resume run` (`:1078`);
   the page elsewhere says `picked up again` and `Try now`.
6. **Three headings for one list.** `Left uncommitted in the checkout`
   (`RunDiff.tsx:174`), `Uncommitted in this folder` (`:175`),
   `Uncommitted in its checkout` (`RunLand.tsx:124`).
7. **Tab noun versus card title.** Tab `Changes`, card `What changed`, button
   `Show changes`, and the adjacent Review tab says `diff` twice.

**Target structure.**

**C6 — Give the inspector four regions (required).**
Eleven blocks become a headingless top plus three named regions. Nothing leaves
the column, nothing is folded, and every block keeps its own heading.

| Region | Heading | Blocks, in order |
|---|---|---|
| 1 | *(none — the state headline is the heading)* | state headline + detail + stop reason + `needs_review_reason` + workflow/set-aside sentences; the ButtonRow; the feedback region; the reopen form |
| 2 | **`What bounds it`** (first built as `Against its limits`, which named neither the window guards nor the context reading under it) | `Guards` (the up-to-three meters and the five rows) |
| 3 | **`What it has spent`** | the `Spent` / `Work cycles` stat grid; `Agent work`; `Telemetry — first-party` |
| 4 | **`How it was set up`** | `Agent`; `Checkout`; `Task` |

> **Region 4 is what keeps the agent *beside* the guards rather than among
> them.** `agents-and-templates.md` forbids an agent row inside a guard group,
> because a row there would claim it bounds something and an agent bounds
> strictly nothing. `Agent` sits in its own region, two regions away from
> `What bounds it`. A build run that "tidies" it into region 2 has broken
> that rule and nothing will say so. See §5.8.

Region headings are `<h2>` styled as `CardTitle` (`text-sm font-semibold`);
block headings stay `<h3>` at `text-xs font-semibold`. That is the existing
two-step in `conventions.md`, not a new token, and it is what stops a rare
block reading as a peer of a constant one. The inspector `Card` has no
`CardTitle` today (`:864`) and the state headline is already an `<h2>`
(`:885`), so the region headings are its siblings.

> **Region 3 carries a prohibition, and it is the reason the region exists.**
> The three blocks under it are the three cost sources `CLAUDE.md` says are
> never summed or mixed. **No figure, meter, badge or total may be drawn at the
> region level**, and every one of the three keeps its own footnote verbatim —
> `:1098-1101`, `RunAgentCost.tsx:208-217`, `:1255-1263`. A build run that adds
> a region subtotal has broken a correctness invariant that will not throw and
> will not fail typecheck. See §5.1.

**C7 — Fold the superseded terminal card (required).**
`In your own terminal` (the `Card` at `:1386-1441`), with its `Review it` and
`Bring it in` sub-headings, its uncommitted-changes `Notice` and its `Empty`, moves **whole
and unchanged** into a `Disclosure summary="Do it in your own terminal"` at the
foot of the Land tab, below `RunLand`. It is Tier 2 evidence: an escape hatch
consulted when the in-app path will not do. **Nothing in it is deleted** — its
outright removal is a question for a person and is in §6.

**C8 — One primary action in the ButtonRow (required).**
Up to four buttons render together. Assign variants so the row says which one
the page is for:

| Button | Variant |
|---|---|
| `Stop run` / `Give up` (`:940`) | `danger` |
| `Resume` / `Try again` / `Ask for more` (`:931`) | `primary` |
| `Try now` (`:926`) | `secondary` |
| `Put back` (`:949`) | `secondary` |
| `Set aside` / `Stop and set aside` (`:956`) | `ghost` — it is documented at `:647-654` as the one control that does not change what the run *is* |

Order is fixed: the action on the run's state first, `Set aside` last.

**C9 — Make the reopen form's submit agree with the button that opened it
(required).** `Resume run` (`:1078`) takes whichever of `Resume` / `Try again`
/ `Ask for more` was pressed. §2.3 anti-rule 3.

**C10 — One name for the uncommitted list (required).**
`RunDiff.tsx:174`, `RunDiff.tsx:175` and `RunLand.tsx:124` all become
**`Uncommitted in the checkout`** for an isolated run and **`Uncommitted in
this folder`** for a direct one. The two-branch distinction at `RunDiff:174/175`
is real and stays; what goes is the third wording.

**C11 — Migrate the three remaining `<details>` in run (c)'s files to
`Disclosure`** — `RunOutput.tsx:57`, `RunReview.tsx:151`, `RunLand.tsx:54`;
`runs/[id]/page.tsx` itself contains none — which is what closes the
touch-target gap `conventions.md` names. (`ui/Patch.tsx` is run
(a)'s.) Summaries and `count`s:
`{n} earlier work cycle{s}`, `{n} earlier review{s}`, and `RunLand`'s
per-file conflict summary unchanged.

**C12 — What does not change.**
- **The tab strip.** Five labels, the order, the conditions each is offered
  under, the log leading, only the active tab mounted, and nothing switching
  tabs on its own. See §5.4. **One label has since been reworded** — the third
  reads *Files* rather than *Changes*, because three of the four groups the
  touched/changed reconciliation adds under it are about files that did **not**
  change, and the *"grouping has a closed vocabulary"* paragraph of
  `docs/agent/conventions/design-language-and-grouping.md` requires a label to
  cover what is under it.
  The `RunTab` value is still `"changes"`, so no reader of the selection moved.
  What this line froze is the **count and the order**, and both stand: a sixth
  segment is still refused, and so is a sub-strip inside a tab (§4.2, `:178`).
- **The split's geometry**: `lg:grid-cols-[minmax(0,1fr)_21rem]`, the explicit
  `lg:col-start-*`/`lg:row-start-1` placement, and the inspector's
  `lg:sticky` cap. §5.9.
- The three `Guards` meters staying absent when their limit is unset. A meter
  for an unset limit would be an unknown reading, and §5.2 governs those.
- `RunAgentCost`'s poll cadence (30s) and its own route.
- The `Task` box's `tabIndex={0} role="group"`.
- The `Report` tab's dependence on `cycleOutputs` running on the *page*.

### Acceptance criteria for run (c)

1. `/runs/new`: `LimitField` replaces the three switch-plus-input pairs; a
   limit switched off still keeps its number; all twelve reset markers still
   render on the same rows; `Start run` and ⌘↩ both still submit.
2. `/runs/new`: the stop summary is drawn as a `Notice tone="info" quiet` at
   the top of `When it stops`, with a comment forbidding a fold.
3. `/runs/new`: `grep -c 'as a ceiling' src/app/runs/new/page.tsx` returns 0
(it is 2 today).
4. `/runs/new`: exactly four blocks remain between the last card and the
   footer — the `bypassPermissions` notice, `formError`, `started`, and the
   validation list.
5. `/runs/[id]`: three region headings exist, at `text-sm font-semibold`, and
   every one of the eleven blocks is under exactly one of them or in region 1.
   **No region is a `<section>` element** — see §5.11.
6. `/runs/[id]`: **no figure is rendered at the level of `What it has spent`**,
   and the three footnotes are byte-identical to today.
7. `/runs/[id]`: `In your own terminal` renders inside a `Disclosure`, with
   every string it holds today.
8. `/runs/[id]`: at most one `primary` button renders in the ButtonRow in
   every reachable state — check `running`, `paused`, `queued`, `waiting`,
   `completed`, `failed`, `blocked`, `needs-review`, and set-aside.
9. No `<details>` element remains in `runs/[id]/page.tsx`, `RunOutput.tsx`,
   `RunReview.tsx` or `RunLand.tsx`.
10. `npm run typecheck` and `npm test` pass.

**Run (c) must not touch:** `LiveTelemetry.tsx`, `RestartClosed.tsx`,
`src/app/runs/page.tsx` (run (e)), `src/app/page.tsx`, `src/app/settings/`,
`src/components/Workflow*`, `ui/Patch.tsx` (run (a) owns it).
