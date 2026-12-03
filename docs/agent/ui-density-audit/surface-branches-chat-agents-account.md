# Per-surface structure: branches, chat, agents, account, and every dialog

[← UI density audit index](../ui-density-audit.md)

Holds §3.E.3 to §3.E.6 with run (e)'s acceptance criteria, and §3.F, every dialog and every drawer. Read before editing `/branches`, `/chat`, `/agents`, `/account`, a `Sheet` or the drawer. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

### 3.E.3 `/branches`

**What it holds.** Three cards, **none with an `emphasis` prop**, plus a
`fixed` selection bar: `Merge queue` (self-updating, polls unconditionally),
`Checkout slots`, and the branch inventory (an 8-column `Table stack` with a
repository filter and a pager). Twenty distinct controls.

**What arrived with what.** `36a0dbf` the table, `9c4b98a` the merge queue and
the selection bar, `96f3ba7` purge/commit row actions, `1747e26`
`Checkout slots`, `1dd2932` the filter and pager, `afcb1cd` the history
disclosure. Six features, one page, no regrouping.

**What is fuzzy — counted.**

1. **No card declares an emphasis**, so the only self-updating card on the page
   — the merge queue, which is landing branches right now — reads as a peer of
   a static pressure gauge.
2. **Weight is inverted on the destructive controls.** Arming a purge is
   `variant="ghost"` (`:1485-1491`) — the lightest weight in the kit, for the
   only irreversible destruction of committed work on the page — while
   `Refresh` (`:995`) is `secondary`.
3. **`Land N branches` has no confirmation** (`:1218-1226`), and
   `Have Claude resolve conflicts` defaults to **on** (`:709`), so one click
   starts paid unattended model work. A single dead branch takes two presses to
   delete.
4. **The land-strategy `select` is hand-written and label-less**
   (`:1201-1217`, `aria-label="How to land them"`), beside a kit `Select` with
   a visible `Repository` label 200 lines up. Its own comment calls it "the
   last hand-written select in the app".

**Target structure.**

- **E7 — Emphasis (required).** `Merge queue` → `primary` when it has any
  active item and `default` otherwise — the same conditional the chat's
  `PROPOSALS_EMPHASIS` (`chat/page.tsx:170-173` at `3172e0727`) already uses, so this is an
  existing decision applied a second time rather than a new one.
  `Checkout slots` → `quiet`. The branch inventory → `default`.
- **E8 — Convert the land-strategy `select` to the kit `Select` inside a
  `Field label="How to land them"` (required).** Both options keep their exact
  strings. This is the second of the two hand-written text-taking controls
  `conventions.md` names, and converting it means `Field`'s `CONTROL_BASE`
  supplies the `max-md:text-[16px]` floor instead of the call site repeating
  it. **`conventions.md` must be updated in the same commit** — it says there
  are "exactly two"; after this there is one, the chat composer. §7.
- **E9 — Raise the auto-resolve consequence (required).** The sentence at
  `:1190-1192` keeps its text and its `text-warn` tone and goes from 12px to
  the row's own `text-sm` **when the toggle is on**. It is the only statement
  on the page that a press of Land will spend money.
- **E10 — Confirm a paid landing (required, and it is the one control this
  document adds).** When `Have Claude resolve conflicts` is on, `Land N branches` opens a `Sheet`
— `danger` variant, so it opens with Cancel focused. Its strings, since §3.F
gives every other sheet exact ones: `title` = `` `Land ${n} branch${n === 1 ?
"" : "es"}?` ``, `confirmLabel` = `Land them`, and a body reading `A branch
that conflicts is reconciled by Claude on that branch, in a throwaway checkout
— billed, unattended, and against the same 5-hour window your runs use. Your
own checkout is not involved.` The count is the one already on the button.
  When the toggle is off, the button behaves exactly as today with no sheet.
  *Rejected alternative: defaulting `autoResolve` to off. That changes what the
  app does rather than how it reads, and it is a decision for a person — §6.*

**What does not change.**

- **The merge queue stays on the page and out of any disclosure**, batches stay
  whole, `Cancel {n} waiting` stays per batch, and the poll stays
  unconditional. §5.3 — this is the strongest "do not tidy this" in the
  document.
- **The history disclosure keeps fetching on open** (the controlled carve-out
  in §1.3) and is migrated to `Disclosure`, not to always-rendered markup.
- **`Checkout slots` still appears at the first retired checkout**, not at a
  threshold. §5.3.
- **The repository filter is still computed from the unfiltered set.** §5.3.
- **Purge keeps its two-press arming and names the branch.** Delete and Purge
  are still never offered at once. §5.3.
- **The four unlabelled `Td`s** (Land, State, Branch, Actions) are compliant —
  each is a headline or a control cell, never a figure.
- The `fixed` bar's `left-[var(--sidebar-w)]` / `max-md:left-0`, its
  `env(safe-area-inset-bottom)`, its `--keyboard-inset` and its over-reserved
  spacer. §5.9.

### 3.E.4 `/chat`

**What it holds.** A header row, a standing `Notice tone="info" quiet`
containing a `<details>`, then a two-column grid: the conversation `Card`
(`emphasis="primary"`) with a pinned composer, and a 360px side card whose
emphasis is already conditional on pending proposals.

**What arrived with what.** `9061ac0` created the page whole. Then, one feature
per paragraph of the proposal card: `433182a` added the `prompt rewritten`
marker, `4643fa6` the dependency line and workflow proposals, `515bfe7` the
mention popover, `17d8d6a` the `as {agent}` phrasing. `b728243` and `a5e3f09`
reworked the thread into a conversation and then into an assistant pane;
`8e6a437` added `Stop`; `eb40307` added the side tab bar and the standing
disclosure. **The proposal card grew a fact at a time and its facts never got a
consistent treatment** — which is the finding below.

**What is fuzzy — counted.**

1. **The most consequential fact on a proposal card is its least visible one.**
   `prompt rewritten` (`:1289`) — the model having rewritten the operator's own
   text — renders as a bare `<span>` with **no icon and no tone**, in the same
   `text-2xs text-ink-muted` row as the folder and the guard set, both of which
   carry an `<Icon>`.
2. **`as {agentName}` (`:1276-1288`) likewise carries no icon** while its two
   row-mates do, so the row reads: icon, icon, bare text, bare text.
3. **Two display strings are compared as literals.** `"template deleted"` is
   produced at `:1268` and compared at `:1386`; `"agent deleted"` produced at
   `:1285`, compared at `:1396`. Rewording either copy silently drops the
   danger colour on a workflow block.

**Target structure.**

- **E11 — Give `prompt rewritten` a warn tone (required).** It is Tier 1 by
§2.2 clause (c): a decision on this surface is approved against it, and today
it is a bare `<span>` beside two facts that carry glyphs. Render it
`text-warn`, and add `font-medium` so it holds weight against the muted row.
**No icon**, and that is a decision rather than an omission: `IconName` is a
closed union of nineteen (`Icon.tsx`) with no warning or edit glyph in it,
`guard` is ruled out by E12's own reasoning, and `Icon.tsx` belongs to run
(a). **The text does not change** and it stays in the same row. Whether it
should eventually have a glyph of its own is in §6.
- **E12 — Give `as {agentName}` its own `<Icon name="agents" />` (required),
  and keep it outside the guard mark.** The comment at `:1271-1275` and
  `agents-and-templates.md` both say why: a phrase under the shield would claim
  the agent bounds something, and it bounds nothing. Its own glyph, not the
  guard's.
- **E13 — *withdrawn.*** An earlier draft required replacing the two
rendered-copy comparisons at `:1386` and `:1396` with booleans on the DTO. It
is a real defect — rewording either label silently drops the danger colour on
a workflow block — but the labels are produced by `summarizeProposedGraph` in
`src/lib/workflows.ts` and typed in `src/lib/apiTypes.ts`, neither of which
run (e) owns, `src/lib/workflows.test.ts` asserts on those very strings, and
§5.3 pins that function's output. It is not a density change and it does not
belong in this pass. **It is in §6 instead, and run (e) must not touch those
two comparisons** — which also means run (e) must not reword `template
deleted` or `agent deleted`.
- **E14 — Migrate the `<details>` at `:644-664` to `Disclosure`.** Contents
  unchanged.

**What does not change — and one question I am deliberately not answering.**

Everything that makes a proposal card approvable stays: the guard set spelled
out including the untemplated one, the dependency order named, what the click
starts counted in words, and the explicit list of the ids the page displayed on
the wire. §5.5.

The sentence `The chat itself runs with no tool restrictions, so it can read,
run commands and reach GitHub…` stays **inside** the fold. The comment at
`:629-637` argues that trade explicitly — what stays visible is the sentence
that has to be read before anything is pressed, and the rest is read once. I
read that argument and I am not overriding it from outside. Whether it should
be promoted is in §6.

### 3.E.5 `/agents`

**What it holds.** A header with a lede and `New agent`; a conditional editor
`Card emphasis="primary"` of four stacked `Field`s; a `Saved` card whose
emphasis is already dynamic (`editing ? "default" : "primary"`); an
`On disk` card (`quiet`, zero controls).

**What arrived with what.** `d4e4cf5` *Give the agent registry a page, so a
specialist can be created at all* created the whole page; `afcb1cd` and
`be79fe8` touched it visually. **One feature, one page** — and it shows.

**What is fuzzy.** *Nothing that this pass should change.* An earlier draft
said the page's three `CardTitle`s render outside their `Card` (`:206`,
`:312`, `:418`) and that this was unique to `/agents`. **It is not:**
`workflows/[id]/page.tsx:371`, `:531`, `workflows/page.tsx:82` and the
instance page do the same, while the dashboard, branches and the run form put
the title inside. The app has **two undocumented conventions** for where a
card's title sits, and `/agents` follows one of them. Making this page match
the dashboard would make it mismatch the workflow pages, which run (d) is not
told to change either.

- **E15 — *withdrawn.* `/agents` gets no change.** Which of the two conventions
  the app should keep is a question for a person, and is §6 item 12.

**What does not change.** The four editor fields and nothing else — no tool
list, no permission mode, no budget, no folder, no isolation choice. That
absence is asserted by a test that counts the keys. §5.7. The `On disk` card
stays, with its full explanatory `Hint`, and stays uncontrollable.

### 3.E.6 `/account`

**What it holds.** An `<h1>`, a two-paragraph `Lede`, then one of five
mutually exclusive states. The loaded state is `Billed cost — last 30 days`
(`primary`), a `Daily cost` card and `Configured rate limits`. **Zero controls
when it is working.**

**What arrived with what.** `24a886d` shipped it; `128f024` moved it onto the
kit; `13d304c` *Say on the API account page why a Pro/Max plan is not on it*
added the second lede paragraph. Three commits, and the only one that added
content is the one this section is about.

**What is fuzzy.** One thing: the `Lede`'s second paragraph (`:53-59`) is three
sentences of `text-xs` explaining why a Pro or Max subscription is invisible
here — permanently visible, on a page a reader visits to look at four figures.

- **E16 — Fold the second lede paragraph (required)** into a
  `Disclosure summary="Why a Pro or Max subscription is not shown here"`. The
  first paragraph stays visible. This is textbook Tier 2: read once, and no
  decision on this page is approved against it.

**What does not change.** The `Daily cost` table is deliberately not a `stack`
table and deliberately has no `<thead>`. Its comment at `:210-215` says why and
`conventions.md` names it as the shape to check for. Leave it. The `Not
configured` branch keeps its full explanation — that is the state where the
sentence is load-bearing.

### Acceptance criteria for run (e)

1. `/` renders three region headings; every card is under exactly one region
   except card 1; **no figure of any kind is rendered at region level**; **no
   region is a `<section>` element** — see §5.11.
2. `/` renders exactly one `primary` card, and card 3 `This install, last N
   hours` is `default`.
3. `/` renders `Costs and volumes here cover Claude Code only.` inside card 1
   and nowhere else; exactly four conditional `Notice`s remain between card 1
   and region 1.
4. `Meter.tsx` is unmodified; `src/components/Meter.test.tsx` passes.
5. `/branches` renders the land-strategy control as a kit `Select` inside a
   `Field` with a visible label, and `conventions.md`'s "exactly two"
   hand-written text controls becomes one, named.
6. `/branches` opens a `Sheet` on `Land N` only when auto-resolve is on.
7. `/chat` renders `prompt rewritten` with `text-warn font-medium`; the two
rendered-copy comparisons at `:1386` and `:1396` are **untouched**, as are the
strings they compare.
   8. `/agents` is **unmodified** — E15 was withdrawn, and its `CardTitle`
   placement is §6 item 12's question, not run (e)'s to answer.
9. No raw `<details>` element remains in run (e)'s own files —
`runs/page.tsx`, `branches/page.tsx`, `chat/page.tsx`. Run (e) is the last of
(b)–(e), so if runs (a), (c) and (d) have landed, `grep -rn '<details' src/`
also returns nothing repo-wide; assert that too, and if it does not hold,
report which file still has one rather than reaching into it.
10. `npm run typecheck` and `npm test` pass.

**Run (e) must not touch:** `src/app/settings/`, `src/app/runs/new/`,
`src/app/runs/[id]/`, `src/components/Run*.tsx`, `src/components/Workflow*`,
`src/components/ui/` (run (a) owns the kit), or `src/components/Meter.tsx`.


## 3.F Every dialog and every drawer

The app's whole top-layer surface is **eleven `Sheet`s and one drawer**. Listed
because the brief asks for every dialog, and because a modal is where a
restructure most easily loses a rule.

| # | Surface | File:line | Title / purpose | Owned by | Verdict |
|---|---|---|---|---|---|
| 1 | Claude sign-in | `settings/page.tsx:940` at `995905259` | `Sign in to Claude` | (b) | No change. Stays inside the row's `<dd>` — `939939a` put it there because a `<dl>` may hold only `dt`/`dd`/`div`. |
| 2 | Claude sign-out | `settings/page.tsx:978` at `995905259` | `Sign out of Claude?` | (b) | No change. `confirmVariant="danger"`, so it opens with Cancel focused. |
| 3 | Purge branch | `RunLand.tsx:609` | `Purge {branch}?` | (c) | No change. It names the branch and counts the commits and uncommitted paths. Never replaced by a generic confirm. §5.3. |
| 4 | Delete workflow | `workflows/[id]/page.tsx:349` | `Delete "{name}"?` | (d) | No change. |
| 5 | Remove schedule | `WorkflowSchedule.tsx:464` | `Remove this schedule?` | (d) | No change. |
| 6 | Stop all blocks | `instances/[instanceId]/page.tsx:447` | `Stop {n} unfinished block(s)?` | (d) | No change. Its body states that an interrupted cycle's spend is estimated rather than measured — that is the display-versus-guard split in words. §5.2. |
| 7 | Delete agent | `agents/page.tsx:489` | `Delete "{name}"?` | (e) | No change. Its second paragraph names every surface that refuses rather than quietly starting without a specialist. |
| 8 | Stop everything | `FleetControls.tsx:158` | `Stop every run in flight` | (e) | No change. |
| 9 | Pick up N stopped | `FleetControls.tsx:180` | `Pick up {n} run(s)` | (e) | No change. It carries two form fields inside the sheet; it takes the explicit id list the page displayed. §5.5. |
| 10 | Pick up restarted | `RestartClosed.tsx:116` | `Pick up {n} run(s)?` | (e) | No change. |
| 11 | Quick open | `QuickOpen.tsx:188` | `Quick open` | (a), read-only | No change. **Navigates and does nothing else.** §5.5. |
| 12 | The sidebar drawer | `Sidebar.tsx:242` | the nav drawer below `md` | (a), read-only | No change. It is the app's **only** drawer and §1.2 rule 5 keeps it that way. |

Three rules apply to all twelve and none of the five runs may bend one:

- **One default action and Cancel.** `Sheet` has no informational mode and must
  not grow one. A `danger` sheet opens with Cancel focused, because one Return
  on a destructive confirmation is not a confirmation.
- **Always rendered, never conditionally mounted; nothing sets `display`;
  `cancel` is prevented so Esc routes through `onDismiss`.** All three are
  correctness decisions about using the element rather than imitating it.
- **A `Sheet` is in the top layer, so it owes the window's edges itself** —
  all four `env(safe-area-inset-*)`, and its panel cap subtracts
  `--keyboard-inset`. §5.9.

**Change E10 adds the thirteenth** — a confirmation on `Land N branches` when
auto-resolve is on. It is the only dialog this document creates, and it obeys
all three rules above.
