# Per-surface structure: `/settings`

[← UI density audit index](../ui-density-audit.md)

Holds §3.B, `/settings`. Read before regrouping or adding a control to `/settings`. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 3.B — Build run (b): `/settings`

**File:** `src/app/settings/page.tsx` (2850).

### What it holds

Seven sections — not eight. `SECTIONS` at `:84-92` and seven rendered
`<Section>`s. Above them an un-anchored `<dl>` of environment facts
(`:1394-1450`) carrying the Claude sign-in buttons; between them a `<nav
aria-label="Settings sections">` of seven plain anchors (`:1457-1470`); below
them a sticky footer with `Discard` and one `Save` (`:2798-2847`).

| Section | Lines | Emphasis | Settings controls |
|---|---|---|---|
| `Subscription limits` | 1472–1961 | **`primary`** | 10, one conditional |
| `Runs` | 1963–2228 | `default` | 10 |
| `Default guard set` | 2230–2427 | `default` | 7 |
| `Unattended runs` | 2429–2536 | `default` | 5 |
| `Plugins` | 2538–2606 | `default` | *n*, one switch per plugin, saved on press |
| `Storage` | 2608–2692 | `default` | 3 (+ a read-only `ListGroup`) |
| `Prompts` | 2694–2773 | `default` | 4 `Textarea`s |

**39 always-visible settings controls** (23 `Input`, 5 `Textarea`, 5 `Switch`,
2 `Select`, 4 `SegmentedControl`) against `EDITABLE_PATHS`' **38** paths — the
two differ because `weeklyAnchor` is written by two controls, the `Select` at
`:1712` and the conditional UTC-hour `Input` at `:1740`. Plus 7 chips, 2
footer buttons and up to 3 account buttons. **≈50 interactive elements on one
flat scroll.** (Counts exclude the per-plugin `Switch` at `:2596`, which is
data-dependent, and the `Input` at `:968`, which is inside a `Sheet`.)

### What arrived with what

- `1ac708d` *Restructure settings into sections with a sticky save bar* — the
  section machinery and `Prompts`.
- `2b1c1a7` *Group Settings around decisions and mark unsaved fields
  individually* — `Subscription limits`, `Runs`, `Default guard set`,
  `Unattended runs`, and the edited rail.
- `b748b55` *Bound run_events…* — `Storage`.
- `e2220e2` *Let an install choose which Claude Code plugins its agents load* —
  `Plugins`.
- `3b718d5` / `939939a` — the two Claude sign-in sheets, appended to the
  environment `<dl>` at the top.

### What the reader is doing

Almost nothing, almost never. This is the page's defining fact and the source
of its fuzziness: roughly thirty of thirty-eight controls are pressed **once
per install**, and they are drawn at exactly the weight of `Default model` and
`Runs at the same time`, which are touched weekly.

### What is fuzzy — counted

1. **Seven sections at one weight with an inert map.** The chips are plain
   `<a href="#…">` with no `aria-current`, no active state and no scroll-spy
   (grep: neither appears in the file). Seven more peers, not a map.
2. **A chip that does not say what it lands on.** Chip `Default guards`
   (`:87`), heading `Default guard set` (`:2232`).
3. **Two labels used twice each in one section.** `5-hour ceiling` at `:1539`
   and `:1656`; `Weekly ceiling` at `:1568` and `:1681` — told apart only by
   their `ListGroup` label and their `unit`.
4. **Two single-row `ListGroup`s in a row.** `What one chat message may spend`
   (`:2372`) and `What this whole install may spend` (`:2400`). §2.3 anti-rule 4.
5. **Four `Textarea`s with `min-h` of 130/130/110/110px** in `Prompts` — about
   500px of edit surface for the four strings edited least often on the page.
6. **`discard()` (`:1229-1234`) resets `copyGlobsText` and not
   `copyGlobsByRepoText` or `verifyToolsText`.** Not a layout defect; recorded
   because a build run touching these rows will see it.

### Target structure

Seven sections, same names, **same order**. A reader relearns nothing. Four
changes, in increasing size.

**B1 — Make the chip nav a map (required).**
Add an active state driven by the location hash: the chip whose `id` matches `location.hash` carries `aria-current="true"` and
the selected styling. **That styling does not exist yet and this document
specifies it:** a typed `Record<"current" | "plain", string>` in the page,
`current: "bg-tint text-tint-fg border-tint"` and `plain: ""` — the same
selected-chip treatment `QuickOpen`'s result rows already use
(`QuickOpen.tsx:34-38`), so it is the app's existing answer rather than a new
one. Everything else about the chip is unchanged.
Update on click and on `hashchange`. Keep plain anchors — the comment at
`:1452-1456` says why, and it is right.
**Explicitly out of scope: an `IntersectionObserver` scroll-spy.** The pane is
its own scroll region, so the observer needs a `root` that is not the viewport;
that is a second mechanism with a second failure mode for a marginal gain.

**B2 — Fix the three naming defects (required).**
- Chip label `Default guards` → `Default guard set`.
- `Raw-token ceilings`' rows: `5-hour ceiling` → `5-hour token ceiling`,
  `Weekly ceiling` → `Weekly token ceiling`. The `ListGroup` label stays.
- Merge the two single-row groups into one `ListGroup label="Spending limits"`
holding both `Orchestrator chat limit` and `Install limit, rolling 24 hours`,
keeping both hints verbatim. **`limits`, not `ceilings`** — both rows are
dollar caps on a unit of work, which is what C1's table calls a limit.

**B3 — Fold what is set once, using `Disclosure` (required).**

**Four fold sites — seven `Disclosure` elements**, because `Prompts` gets one
per prompt. No others:

| Section | Fold summary | What goes in | Why |
|---|---|---|---|
| `Subscription limits` | `When a window turns over` | the existing `ListGroup` of that name — `Weekly reset`, `Reset hour, UTC`, `5-hour window reset` | Hand-corrections for a boundary that could not be observed; `metering.md` calls the override "the one number a user supplies about a window". |
| `Subscription limits` | `Estimate a ceiling from your own history` | the `Where a ceiling can come from` group: `Scan history`, the result `Table`, the `<dl>`, the caveat `Notice`, `Copy peaks into the fields above` | A tool, pressed once. Nothing in it is stored until Save. |
| `Runs` | `Isolated runs` | the existing group — `Files copied into a new checkout`, `Per-repository overrides`, `Landing a branch`, `Checks a conflict resolution may run` | Once per repository. |
| `Prompts` | one fold **per prompt**, summary = the field's own label | each `FormField` | Four strings, ~500px, edited least on the page. |

**The open-by-default rule from §2.2 governs the six folds that hold
settings** — `When a window turns over`, `Isolated runs` and the four prompts
— and it is what makes them safe rather than a way to hide a surprise. The
seventh, `Estimate a ceiling from your own history`, holds **no settings key
at all**: it is a tool, it is governed by §1.1 rule 5's evidence clause, and
it takes **neither `defaultOpen` nor `count`** — a `count` there would be
permanently 0, which §1.3 forbids.

> `GET /api/settings` gains a `nonDefaultKeys: string[]` field, computed
> server-side with the **existing** `sameValue` in `src/lib/settings.ts:706`
> (export it; do not write a second definition — the structural-not-`JSON.stringify`
> reasoning in the doc comment above it is load-bearing). A `Disclosure` whose
> fold contains any key in that list renders `defaultOpen` and its `count` is
> the number of such keys.

Three details of that, because run (b) would otherwise have to guess and the
wrong guess is silent:

- **`nonDefaultKeys` is a third top-level key on the GET response, beside
`settings` and `env`.** Not inside `env` — that object is about the
environment the container was given, and this is about the stored blob.
`src/app/api/settings/route.ts:32-64`.
- **It is spelled in `EDITABLE_PATHS`' dotted form**, not in `SETTINGS_KEYS`' top-level form. `saveSettings` compares
whole top-level keys (`settings.ts:684-690`), but the page's folds and its
edited rail both key on the 38 dotted paths at `settings/page.tsx:147+` (e.g.
`chatDefaultGuards.budget.maxIterations`). So the route walks
`EDITABLE_PATHS`, resolves each against the effective settings and against
`DEFAULTS`, and compares the two with `sameValue`. Top-level spelling would
make a fold holding one guard row open for a change to any of the seven.
- **`PUT` returns it too.** `:388` currently answers `{ settings: saveSettings(patch) }`
  and the page sets both `s` and `savedS` from that response
  (`settings/page.tsx:1252-1253` at `589bb440c`). Without the field on the PUT, every fold's
  `count` is stale the moment the operator saves.
- **`defaultOpen` is read from the *first* GET and never again; `count` follows
  the latest response.** `Disclosure` is uncontrolled precisely so that a fold
  cannot close under the reader — and a fold snapping shut in the same frame as
  a successful Save, because the value it holds just became the default, is that
  failure in its most confusing form. The badge may change; the open state may
  not.

This is also the answer to the objection already recorded in the file. The
comment at `:1645-1647` says the raw-token ceilings are
`"On screen rather than behind the disclosure this used to be: the two fields
are what a scan writes into, and an unsaved edit the operator cannot see is
worse than one they did not ask for."` That objection is correct and the
open-by-default rule is what retires it — **but `Raw-token ceilings` is still
not folded**, because `Copy peaks into the fields above` writes into it and a
fold whose contents another control writes to is a fold that opens while you
are not looking. Leave that group on screen.

**B4 — What deliberately does not change.**

- **`Unattended runs` is not folded.** Five rows is not a crowd, and a section
  whose entire body is behind one summary reads as an empty section.
- **`Storage` is not folded.** Three retention rows plus a read-only figure
  group, already the smallest section.
- **`Plugins` is untouched.** Its switches POST on press and its lede says so;
  a fold around a control that saves itself is a fold that hides a write.
- **No lede is deleted.** I checked all seven against §1.0 rule 1: none
  restates its heading, and each names something the heading does not.
- **The `Subscription limits` card keeps `emphasis="primary"` and it stays the
  only one.**
- **One Save.** §1.2 rule 9.
- **The two sign-in `Sheet`s stay inside the row's `<dd>`** — `939939a` moved
  them there and a `<dl>` may hold only `dt`/`dd`/`div`.
- **The calibration result table keeps no `stack` and no `Td label`s.** That is
  correct rather than an oversight: it is a three-column suggestion table
  (`Ceiling` / `Set now` / `Observed peak`), not a presentation of a record, and
  after B3 it lives inside a fold. `conventions.md` used to name the *storage
  report* as the settings page's un-stacked table; that sentence has already
  been corrected — see §7 — so run (b) does not need to touch it.

### Every control, accounted for

Nothing is deleted. Of the 38 settings controls: 3 move into the
`When a window turns over` fold, 4 into `Isolated runs`, 4 into the four prompt
folds, 2 change `ListGroup`, 2 are renamed, and the remaining 23 do not move.
The 7 chips, 2 footer buttons, the calibration `Button`s and every account
button stay, in place, with the same labels — except the one chip renamed in B2.

### Acceptance criteria for run (b)

1. The seven section headings and their order are byte-identical to today.
2. Exactly one chip carries `aria-current` at a time, and it tracks
   `location.hash` across click and `hashchange`.
3. `Default guards` no longer appears anywhere in the file.
4. `sameValue` is exported from `src/lib/settings.ts` and used — not
   reimplemented — by whatever computes `nonDefaultKeys`.
5. A prompt whose stored value differs from the shipped default renders its
   `Disclosure` open on load, with a non-zero `count`. Saving that prompt back
   to its default updates the `count` and **leaves the fold open**.
6. Every one of the 38 `EDITABLE_PATHS` is still reachable and still writes the
   same key. Save still commits every field in one press.
7. `blocked` still refuses Save for both existing reasons (`:1290-1302`). One
of them names `5-hour window reset`, which B3 puts inside a fold, so the
sticky bar's `Cannot save:` line must **name the section that control is in**
— the operator has to be able to find it. This is deliberately a copy change
and not a fold change: `Disclosure` is uncontrolled, `blocked` is recomputed
from live form state after mount, and a fold that opened itself in response
would be the "nothing switches on its own" failure. In practice a stored
override that trips this is non-default, so the fold is already open on load;
the copy covers the case where the operator typed it and closed the fold.
8. `npm run typecheck` and `npm test` pass; `src/lib/settings.test.ts`
   still asserts on the stored blob.

**Run (b) must not touch:** anything outside `src/app/settings/page.tsx`,
`src/app/api/settings/route.ts` and `src/lib/settings.ts` (the `sameValue`
export only). **No documentation** — §7 assigns every `conventions.md` edit to
run (a) or run (e).
