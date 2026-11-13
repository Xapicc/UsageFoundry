# What must not change: cost sources, facts, order and approval gates

[← UI density audit index](../ui-density-audit.md)

Holds §5's opening and §5.1 to §5.5: the three cost sources, display versus guard, facts that stay visible, order and mounting, approval gates and control placement. Read before touching anything that draws a cost, a reading, a guard, or a control that approves or stops a run. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 5. What must not change

Every item here is an invariant a plausible-looking layout change would break
**silently** — nothing throws, nothing fails to typecheck, and the page looks
right. Each names its file so a build run can check itself before it commits.
The doc column is where the reasoning lives; read it if you are about to argue
with the rule.

### 5.1 The three cost sources are never summed or mixed

`CLAUDE.md`; `docs/agent/architecture.md`; `docs/agent/metering.md`.

Three readings of overlapping money, and **any sum double-counts**:

| Reading | What it is | Where it renders today |
|---|---|---|
| **A** | this app's price table over every Claude Code transcript on the machine (`buildSnapshot`) | the dashboard's window card, burn rate and run-out lines included; on `/usage`, `Usage by period`, *Where it went*, *What filled the context* and `Totals`; `RunAgentCost`'s rows |
| **B** | `runs.spent_usd` — what a work cycle's own `result` event reported | dashboard `This install…`; `What each repository cost` on `/usage`; the run page's `Spent` stat |
| **C** | OTLP telemetry — Claude Code's own per-request cost | `LiveTelemetry` on the dashboard; `Telemetry — first-party` on the run page |

Rules a build run must not break:

- **No card, region, header or badge may add two of them.** Adjacency is not
  permission: `budgets-and-guards.md` argues the install limit's separate card
  explicitly *because adjacency implies summability*.   This is why changes **C6** (the run page) and **E1** (the dashboard) each
  forbid a figure at region level.
- **Telemetry reaches a budget decision through one door only** —
  `telemetrySpendSince` → a `*Guard*` figure — and the display half stays
  `result`-derived. Never label `spentGuardUSD` "spent" beside a limit.
  Files: `src/lib/otlp.ts`, `src/lib/installBudget.ts`, `src/lib/orchestrator.ts`.
- **`RepoSpendCard` renders no `Meter` and no percentage of any window.** A
  meter implies a threshold and `repoSpend` is a report that reaches no guard.
  File: `src/components/RepoSpendCard.tsx`, `src/lib/repoSpend.ts`.
- **Chat spend is displayed on the chat page only.** `src/lib/chat.ts`,
  `src/app/chat/page.tsx`.
- **The telemetry card stays gated on `settings.telemetryForRuns`**, and the
  gate reads the *setting*, never the guard figure.
  `src/app/api/usage/route.ts`, `src/components/LiveTelemetry.tsx`.

### 5.2 Display versus guard, and an unknown reading

`docs/agent/metering.md`; `conventions.md`.

- **`costUSD`/`fraction` are what the user is shown; `costGuardUSD`/`guardFraction`
  are what the guard acts on. Never collapse the two.** On a meter the display
  figure is the solid fill and the guard figure is the **hatched band past it** —
  never one summed fill. Files: `src/components/Meter.tsx` (`upperFraction`),
  `src/app/runs/[id]/page.tsx` (`guardBars`),
  `src/app/workflows/[id]/instances/[instanceId]/page.tsx`,
  `src/components/UsagePeriods.tsx`.
- **An unknown reading is a hatched indeterminate meter, never a 0% bar.**
  `Meter.tsx:135-136` clamps an unknown to full width and `:204-214` picks
  `"hatched"` before `severityFor` is consulted; `data-sev` is `undefined` and
  `data-unknown` is `true`. **Losing that tiebreak paints a solid green 100%
  bar.** `src/components/Meter.test.tsx` pins it. Do not swap `Meter` for a
  progress element, do not add an "empty state" that renders 0% when the limit
  is null, and do not change `Meter.tsx` in any of these five runs.
- **The same rule at the run and instance level**: a run whose agents spent
  nothing and one nobody could measure must not look alike; an instance with no
  `maxInstanceCostUSD` gets the indeterminate bar.
- **`runs.spent_usd` is a floor** and `spent_usd_est` rides in its own column.
  Never sum them into one figure.

### 5.3 Facts that must stay visible

| Fact | File | Rule |
|---|---|---|
| `BlockStatement`'s sentence | `WorkflowEditor.tsx:883`, called `:1072` | Whole, prose, at every width, **never behind a disclosure**, never line-clamped, never turned back into a row of pickers. It is what a press of Run is approved against. `workflows-and-schedules.md`, `conventions.md`. |
| The chat proposal card's facts | `src/app/chat/page.tsx`, `src/app/api/chat/dto.ts` | The guard set spelled out *including the untemplated one*, a rewritten prompt marked, the dependency order named, what the click starts counted in words, and the explicit list of the ids the page displayed on the wire. `chat.md`, `conventions.md`. |
| The proposed-workflow card | `src/lib/workflows.ts` (`summarizeProposedGraph`) | Every guard-shaped fact a canvas would show, per block, plus the sentence saying it cannot be scheduled. Never collapsed to a block count. |
| The merge queue | `src/app/branches/page.tsx`, `src/lib/mergeQueue.ts` | **No batch the worker still owes an answer for may move behind the disclosure.** A batch is kept whole, not trimmed to its unfinished rows. Cancel is per batch. "Nth in line" is counted across batches within a repository. The poll is unconditional. The closed history case stays cheap — it fetches on open and must not become always-rendered-and-hidden. `isolation-and-landing.md`. |
| `Checkout slots` | `src/lib/land.ts` (`checkoutStores`), `src/app/branches/page.tsx` | Appears at the **first** retired checkout, not at a threshold. Do not add "only show when nearly full". |
| The branches repository filter | `src/lib/land.ts` (`selectBranchCandidates`) | `repos` is counted over the **unfiltered** set — "a filter that hides the repositories you would use to change it is a filter you cannot get out of". |
| `targetInferred` | `src/lib/land.ts:191`, `RunLand.tsx:341` | The deduction caveat stays on the land card. Do not drop it for width. |
| A shortened diff | `src/lib/diff.ts`, `RunDiff.tsx`, `ui/Patch.tsx` | The **file list is always complete**; omitted bodies are counted as "N files listed without contents". Do not paginate or virtualise the list, do not drop the count row. |
| The handoff card's `git merge` | `src/lib/land.ts` (`emitHandoff`), `RunLand.tsx` | **Withheld entirely** while the operator's checkout is dirty — never shown with a warning. Change **C7** folds the card; it must not change what the card withholds. |
| "no live mode" on workflows | `WorkflowEditor.tsx`, the instance page | Said in words on both. The missing-ceiling warning stays **beside the field**. |
| The schedule's next fire time | `WorkflowSchedule.tsx`, `src/lib/schedules.ts` | An **absolute** instant, not a relative one. |
| A held fleet | `FleetControls.tsx`, `src/app/page.tsx` | Stated **in words on the dashboard** — a held fleet and a quiet one are otherwise identical. Not an icon, not a toggle position. |
| `permission_denials` | `src/lib/chat.ts`, `src/app/chat/page.tsx` | Still shown in the thread *because* it should be empty. Grouped by tool **and command** — every entry's `tool_name` is the bare `Bash`. |
| The purge echo | `src/lib/land.ts`, `RunLand.tsx`, `src/app/branches/page.tsx` | Purge names the branch back. Delete and Purge are never offered at once. Do not replace with a generic confirm. |
| `slotExhaustionRefusal` | `src/lib/orchestrator.ts` | Names four numbers. Do not fold the unexamined ones in. |
| The five agent pickers | run form, Settings, canvas, chat mention popover, `/agents` | Each declares the ambient set beside itself, from the one `describeAmbientAgents` sentence. Do not drop it from one during a picker unification. |

### 5.4 Order and mounting

- **The log leads and nothing switches tabs on its own.**
  `src/app/runs/[id]/page.tsx:370`, `:795-808`. A run finishing while you read
  one pane must not move you to another. No auto-switch-to-Changes.
- **A tab is offered only when there is something behind it**, which is why
  `cycleOutputs` runs on the *page* and not inside `RunOutput` — the bar has to
  know whether the agent said anything. Do not move it inside for encapsulation.
- **Only the active tab is mounted.** Switching to CSS-hidden tabs to keep
  scroll position leaves four polling cards alive behind the one being looked
  at, per open run page, forever.
- **`emit()` persists then publishes.** The log's reconnect is lossless because
  of that order. A log-pane change that assumes live-first delivery drops events
    on a late page load. `emit()` is `src/lib/orchestrator.ts:482` and the bus
  is the `globalThis.__ufBus` singleton at `:332` — **there is no
  `src/lib/bus.ts`**. Also `src/app/api/runs/[id]/stream/route.ts`.
- **The guard check order** — terminus, cycles, duration, run spend, weekly,
  then session — is in `src/lib/budget.ts` and is not a UI concern. It becomes
  one the moment somebody reorders the form's limit fields and then "aligns the
  evaluator with the form". Do not.
- **Node declaration order is the workflow's tie-break**, so two presses of Run
  on one graph produce the same queue. `src/lib/canvasGraph.ts`,
  `WorkflowCanvas.tsx`. A canvas that reorders `nodes[]` on drag or auto-layout
  breaks it silently.
- **`panes.ts` is read by four things.** A pane added to one and missed in the
  others is a row you can reach and cannot get back from. `activePane` matches
  a path **segment**, not a prefix.

### 5.5 Approval gates and control placement

- **Quick open navigates and does nothing else.** Not a feature gap — a
  constraint on what the component may be. Do not add "Start a run…" or
  "Approve all". `src/components/shell/QuickOpen.tsx`.
- **The toolbar action is only ever a destination.** Start, Run, Approve and
  Land all need page state; a toolbar button wired to one is the shell reaching
  into a body it does not own. Do not "promote the primary action to the
  toolbar". `src/components/shell/panes.ts:72-88`, `Toolbar.tsx`.
- **Chat approval takes the explicit list of ids the page displayed**, in one
  synchronous pass, and the page clears its selection on `res.ok`. An
  "Approve all" that sends a filter, or a virtualised list where *displayed* no
  longer means *rendered*, breaks a gate.
  `src/app/api/chat/[id]/proposals/route.ts:63`.
- **The fleet bulk pick-up likewise takes the ids the page displayed**, and is
  deliberately narrower than `reopenRun`. `src/lib/fleet.ts`,
  `FleetControls.tsx`.
- **`restartClosedRuns` filters the query**, so the notice's count and the press
  that reads that list are the same answer and cannot disagree. Do not derive
  the badge from a separate count. `src/components/RestartClosed.tsx`.
- **Setting a live run aside marks it *before* the stop is signalled**, and the
  route composes the two. Do not implement a combined button as two client-side
  fetches in the other order. `src/app/api/runs/[id]/set-aside/route.ts`.
- **The run page declines to offer the button** for a member of a halted
  workflow rather than letting the operator find out by pressing it.
  `RunDTO.haltedWorkflow`, `src/app/runs/[id]/page.tsx`.
- **The carried-template banners stay above the form**, with their one-click way
  back, clearing when the control is touched. Do not move them beside the
  control they are about or into a fold. `src/app/runs/new/page.tsx:1690`,
  `:1819`.
- **Save stays enabled behind a failed advisory validate**, and
  `/api/workflows/validate` answers **200 for a refusal** on purpose. A form
  refactor that disables Save while there are errors strands the operator with
  no route to the authority. `WorkflowEditor.tsx`.
- **Nothing in the browser decides what a workflow or an agent may be.** Do not
  add client-side validation for a snappier form — it is a second copy of the
  rules that will be confidently wrong the day one changes.
  `src/lib/agents.ts`, `src/lib/workflows.ts`.
- **The edge picker offers the unanswered state as a real option and never
  pre-selects.** `edge: ""` reaches the wire and is refused by name.
  `src/lib/canvasGraph.ts`, `WorkflowCanvas.tsx`, `src/lib/workflows.ts`.
- **The chat mention popover takes Tab, the arrows and Esc, and never Enter or
  ⌘↩**, because this composer sends on Enter. Do not replace it with a shared
  combobox that binds Enter. `src/app/chat/page.tsx`.
