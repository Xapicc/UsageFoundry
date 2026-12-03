# The density vocabulary

[← UI density audit index](../ui-density-audit.md)

Holds §1: the seven affordances, the closed "never" list, and the one primitive to build (§1.0–§1.3). Read before grouping, folding or adding anything to a page, a pane, or `src/components/ui/Disclosure.tsx`. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 1. The density vocabulary

This app already has a design language (`docs/agent/conventions.md`). What it
does not have is a rule for **grouping** — so every feature that landed picked
its own answer, and the answers do not compose. This section fixes the set.

### 1.0 The order of moves

Before reaching for any affordance below, apply these in order. This ordering is
deliberate and it is the opposite of what a restructure usually does.

1. **Delete redundancy.** A lede that restates its heading, a hint that repeats
   the label, a second name for a concept the page already named. This costs
   nothing and it is the only move that makes a page shorter without making
   anything harder to find.
2. **Group.** Give the peers a named parent. This is where most of the work is.
3. **Reorder.** Common above rare, within the group.
4. **Hide.** Last, and only under §2.

Hiding is not the default fix for a crowded page, and treating it as one is how
a page becomes fuzzy in a second way: a reader who cannot find a control assumes
it does not exist. Every fold in §3 is justified individually.

### 1.1 The affordances, and when each is correct

Seven, and no eighth without a change to this document.

| # | Affordance | Correct when | Cap |
|---|---|---|---|
| 1 | **Pane** (a row in `panes.ts`) | The reader arrives here *from the sidebar* to do a distinct job with its own primary action. | **The list is closed**, and not every row carries a digit — see §1.2. |
| 2 | **Sub-route** (a page below a pane) | A group is both *large* (a screen's worth) and *rare* (used once a week or less), and has its own primary action. | — |
| 3 | **Card** (`Card`, `emphasis`) | The contents are read together and answer **one** question a reader could ask out loud. | ≤ 7 cards **as peers at one level**; ≤ 9 controls in one card without an inner `ListGroup`; **at most one `primary` per page** — a page may legitimately have none. |
| 4 | **Group** (`ListGroup` with `label`) | Rows inside a card share a subject that the card's own title does not name. | 3–9 rows, more than 9 is two. Fewer than 3 only where the **label** states something neither row does. |
| 5 | **Disclosure** (new `Disclosure` primitive, §1.3) | The content is *evidence* (a log, a diff, an older list, a preflight report); or a setting whose default is right for nearly everyone; or an **explanation that is read once** and that no decision on that surface is approved against. | Never nested. Never around a fact a decision is approved against. |
| 6 | **Tab strip** (a `SegmentedControl` that switches **which pane is shown**) | Two to five mutually exclusive views of one subject, where the reader wants one at a time and the page can tell whether there is anything behind each. | ≤ 5 segments. **One strip per page.** |
| 7 | **Sheet** (`Sheet`, native `<dialog>`) | A decision that must be answered before anything else proceeds; or an action that is destructive, irreversible, or handles a credential. | One default action + Cancel. Never nested. |

Notes that are part of the rule, not commentary:

- **Card `emphasis` is the hierarchy, not a border.** `primary` is the one card
  the page exists to show; `default` is what the reader came for; `quiet` is
  scaffolding — a form section, a picker, a footnote table. A page with two
  `primary` cards has none. `Card.tsx:11-17`.
- **A `ListGroup` without a `label` is not a group**, it is a box. `ListGroup`'s
  `label` prop already exists (`List.tsx:24`) and is the cheapest grouping move
  available anywhere in this app. Most of §3 is spending it.
- **`ListGroup`'s `footnote` is where a group's explanation goes** — under the
  box, not as a paragraph above it (`List.tsx:25`, `List.tsx:40-44`). A
  paragraph above a group is a lede for a heading that is already there.
- **The card cap is on *peers*, not on the page.** Seven cards side by side with
  nothing between them is the fuzziness this document is about; seven cards
  under three named regions is a structure. `/` kept all eight of its cards and
  got regions (§3.E.1) rather than losing one; since 2026-11-08 most of them
  live on `/usage` instead (see the note at the top).
- **A group of two is legitimate where its label is the information.** Settings'
  `Raw-token ceilings` holds two rows whose labels are the same two words as the
  `Cost ceilings` group above it; the group label is the only thing telling them
  apart, so it is doing work. A group of two whose label merely restates its
  rows is not — which is why §3.B merges the two single-row spending groups.
- **A tab strip is a view switcher, never a navigation device.** Moving between
  different *subjects* is the sidebar's job. `/runs/[id]` has the app's one
  five-segment tab strip and `/chat`'s side card has a two-or-three-segment one;
  both stay.
- **A `SegmentedControl` used to pick a *value* is not a tab strip** and none of
  rule 6's caps reach it. The runs list's six-option status filter, the
  three pickers on `/usage` (`Period length`, `Breakdown dimension`, `Span`),
  Settings' four and the run form's three are all form controls, governed by
  `conventions.md`'s own rule for the component and by its `max-md:flex-wrap`.
  **Do not "fix" the six-option filter to satisfy rule 6.**

### 1.2 What may never be used

Each of these is a thing a build run would plausibly reach for. None is allowed.

1. **A fourteenth pane.** `panes.ts` is thirteen rows against ⌘1–⌘9, read by
   four things (`panes.ts:3-18`). The digits are spent: the eleventh, twelfth
   and thirteenth rows — Dreaming, API account and Settings — and Usage, the
   second, already have none, and a fourteenth would be a fifth row you cannot
   reach from the keyboard. New
   destinations are sub-routes under an existing pane.

   *This read "a ninth pane" until `/knowledge` was built, and "a tenth" until
   `/dreaming` was.* The ban's whole ground was the digit — "a ninth
   destination has no digit" — and nine rows still had one, so the ninth was
   allowed and the sentence moved up by one rather than being waived. The tenth
   was the row that spent the last digit, and the note here used to say that
   was where the ground ran out for good, so the sentence would not move
   again. Taskboard's insertion (`4bc98a5`) is why that no longer holds: the
   claim only ever covered an append, since `/knowledge` and `/dreaming` both
   landed at the bottom of the list, and Taskboard did not — it went in
   fourth, under Runs, and pushed every row beneath it down one. What moves
   the sentence is the total row count against the fixed nine digits, not
   which end of the list grows, so an insertion partway down spends the same
   ground an append does. The heading above read "a twelfth pane" rather than
   "an eleventh" because of that insertion, and it now reads "a thirteenth"
   because Project manager went in under Branches on 2026-10-16, at the
   operator's own request, taking Dreaming's digit; it read "a thirteenth"
   until Usage went in second on 2026-11-08, also at the operator's request,
   and it will move again the next time any pane is added, wherever in the
   list it lands.
   `/knowledge` earned a row rather than a sub-route because it is not *about*
   any existing pane: a vault is neither a run, a workflow nor a setting, and
   filing it under Settings would have made a destination out of a
   configuration page.

   **Which row loses the digit is the order's business, not the new pane's.**
   The digit follows position, and three insertions have each cost a row its
   own. `/dreaming` was built at the bottom of the list carrying no digit
   (`5bf2502`); moving it up to eighth — beside `/knowledge`, the pane it is
   nearest in kind — took ⌘8, pushed API account from ⌘8 to ⌘9 and left
   Settings, then the tenth row, with no shortcut at all (`700e277`).
   Taskboard then went in fourth, under Runs, and pushed every row beneath it
   down one (`4bc98a5`), so Dreaming held ⌘9 and API account, the tenth
   row, joined Settings in having none. Project manager went in under Branches
   on 2026-10-16 and pushed every row beneath it down one again, so Knowledge
   holds ⌘9 today and Dreaming, the tenth row, has none. See `docs/agent/dreaming.md` for the
   first of those two trades and for why the compromise (moving the row,
   keeping the digits) is the one arrangement that is forbidden.

   **Usage is the one row whose missing digit the operator chose rather than
   the order.** It went in second, under Dashboard, on 2026-11-08 with no
   digit, so nothing under it was renumbered and Dreaming became the eleventh
   row. That is not the forbidden compromise: no reader names a digit for the
   row above the one it lands on, because every reader prints a row's own
   `shortcut` or nothing, so the digits now count the rows that carry one.
   Renumbering ⌘2–⌘9 is what left docs naming stale digits twice (board tasks
   44bf21f8 and 5af3d6ea); `panes.ts`' header carries the reasoning.
2. **An accordion** — a *coordinated* set where opening one panel closes
another. It is cards with extra clicks and a lost scroll position, and the
coordination is a second state machine nothing else here has. **Independent
sibling `Disclosure`s are not an accordion**: four folds in one section, each
opening and closing on its own, are four folds. §3.B requires exactly that in
`Prompts`.
3. **Nested disclosure.** A fact two clicks deep is a fact nobody has read.
4. **A tab strip inside a tab.**
5. **A page-level drawer.** The app has exactly one drawer — the sidebar below
   `md` — and it is a `<dialog>` in the top layer sharing Esc routing with
   `Sheet` (`conventions.md` mobile subsection). A second drawer is a second
   focus trap competing for the same key. **A drawer is the shell's, not a
   page's.** If a page wants a drawer it wants a `Sheet` or a sub-route.
6. **A tooltip carrying anything the reader needs.** No touch equivalent, and
   WCAG 1.4.13 wants dismissable/hoverable/persistent, which a hover title is
   not. If it matters it goes on the page; `Field`'s `hint` and `ListRow`'s
   `description` are where it goes.
7. **A hover-reveal of any kind.** `ListRow` is deliberately inert with no hover
   tint (`List.tsx:51-56`), and a control that appears on hover does not exist
   on a phone.
8. **`data-[…]` Tailwind variants** for any of this. Typed props with
   `Record<Union, string>` lookup maps, per `conventions.md`. Three silent
   failure modes are documented there; this document adds no exceptions.
9. **A second Save.** Where a page has one global Save (Settings), it keeps one.
   Splitting Save per section would make "unsaved" a per-section state and the
   sticky bar's `role="status"` line a lie.
10. **Undoing anything from §5.9** — the landed narrow-viewport work.

### 1.3 The one primitive that has to be built

#### `Disclosure` — `src/components/ui/Disclosure.tsx`

**Why it must exist.** There are seven hand-rolled `<summary>` elements in the
app and they do not agree:

| Call site | Has the 44px touch recipe? |
|---|---|
| `src/app/chat/page.tsx:649` at `68355738d` | yes (`max-md:py-3.5`) |
| `src/app/branches/page.tsx:525` | yes |
| `src/app/runs/page.tsx:753` | yes |
| `src/components/ui/Patch.tsx:150` | **no** |
| `src/components/RunLand.tsx:55` | **no** |
| `src/components/RunReview.tsx:152` | **no** |
| `src/components/RunOutput.tsx:58` | **no** |

`conventions.md` names those four as "the one gap this leaves". They are a gap
because the recipe lives at call sites instead of in the kit — a `<summary>` is
`display: list-item`, so a `min-height` leaves the word at the top of the box a
finger aims at the middle of, and the answer is `max-md:py-3.5` instead. That is
exactly the kind of decision that belongs in one file. §3 also adds folds, and
adding them as an eighth, ninth and tenth hand-rolled `<details>` would make
this worse rather than better.

**Contract.**

```tsx
export function Disclosure({
  summary,      // ReactNode — the always-visible line. A phrase, never a
                // sentence with a full stop.
  count,        // number | undefined — rendered as a muted "(n)" after summary.
  defaultOpen,  // boolean = false — uncontrolled, native. Read at mount only.
  open,         // boolean | undefined — controlled; see the carve-out below.
  onToggle,     // ((open: boolean) => void) | undefined — with `open` or not
                // at all.
  children,
  className,          // the caller's own box and rhythm, on the <details>.
  summaryClassName,   // the summary's own box. See below — a class
                      // passthrough, not the variant hatch.
}: { ... })
```

> **`summaryClassName` was written into this contract after the fact.** It is
> not drift: the component landed with it, argued in its own file, and this
> block was the half that was wrong. It exists for a `<summary>` that has to be
> `sticky` — the header of an open patch scrolls away first and the fact it
> takes with it is which file you are in, and `sticky` on the `<details>` would
> pin a box taller than the pane — and it has since been spent on the summary
> *rhythm* a call site owns as well. Twelve call sites in nine files use it. It
> is a class passthrough, which is why it does not open the hatch the next
> paragraph closes: a second **size** or **tone** is still a union in
> `Disclosure.tsx` with a call site in the same commit.

**It has no variants.** No `tone`, no `size`, no `Record<Union, string>` map:
every call site in §3 wants the same thing, and a variant nobody passes is a
decision nobody made. If a later surface genuinely needs a second size it adds
the union then — with a call site in the same commit.

- **Native `<details>`/`<summary>`.** Not a hand-rolled show/hide. The browser
  gives keyboard operation, the disclosure triangle, find-in-page expansion in
  engines that support it, and correct semantics with no ARIA at all. Do **not**
  add `role`, `aria-expanded` or `aria-controls`: on a native `<details>` those
  are wrong or redundant in at least one engine.
- **Uncontrolled by default.** `defaultOpen` sets the `open` attribute at mount
  and the component never reads it again. A controlled disclosure invites a page
  to *close* one in response to a poll, which is this app's own "nothing
  switches tabs on its own" rule (`conventions.md`, the run-page paragraph) one
  component over.
- **One controlled mode, for one reason: opening has to fetch.** `open` and
  `onToggle` are accepted **together or not at all** — a lone `open` throws in
  development. There is exactly one call site entitled to them today, and a
  build run may not add a second without changing this document:
  `src/app/branches/page.tsx:515-529`, the *earlier presses of Land* history,
  which reads `/api/branches/queue?history=1` on open. `isolation-and-landing.md`
  says why that is not optional: the card polls every three seconds while the
  worker runs, so **the closed case has to stay the cheap one** — an
  always-render-and-hide-with-CSS disclosure would make an idle install pay for
  queue history on every tick. When `open` is supplied the component still
  renders a native `<details>` and still lets the browser drive the toggle; it
  reports the new state and never forces it.
- **The 44px recipe is unconditional**, stated once in the component's own
class string. `conventions.md`'s co-location rule — two candidates for one
property go in the same `Record` entry — does not apply here, because with no
variants there is no entry to split across.
- **Five interaction states with no layout shift**, and the focus ring comes
  from `@layer base` — this component states no outline width or offset.
- `count` exists because a fold that does not say how much is behind it is a
  fold nobody opens. `(0)` renders as nothing behind it — a caller with zero
  items should render an `Empty`, not a fold.

**What it must NOT do:**

- **Must not accept a `nested` prop or render a `Disclosure` in its own
  `children` without this document being changed.** Nesting is banned in §1.2.
- **Must not animate its own height.** `ui-transition` deliberately omits
  `height` and `transform`; an animated fold is content moving under a pointer.
- **Must not close on outside click, on route change, or on a poll.**
- **Must not fetch when it opens, except through the controlled pair.** Every
fold in §3 wraps content that is already loaded, with the single exception
named above — the branches history, which fetches through `onToggle` and must
keep doing so. There is no `onOpen` prop: a caller that needs to fetch uses
`open`/`onToggle` and owns the request itself. `/runs/[id]`'s "only the active
tab is mounted" is a tab-strip decision that is documented and stays a
tab-strip decision; do not generalise it to folds.
- **Must not be used above `md` for something that is visible below it, or vice
  versa.** A fold is the same fold at every width. Anything width-conditional is
  the landed mobile work's business, not this document's.

#### Nothing else is new

I considered and rejected three other primitives:

- **`Section`.** The settings page already has a local `Section` component
  (`settings/page.tsx:422-475`) that wraps `Card` + heading + lede. It is used
  by one page and should stay there. Promoting it to `ui/` would invite every
  other page to grow a lede, and §1.0 says the ledes are what to cut.
- **`Tabs`.** `SegmentedControl` plus the page's own conditional rendering is
  the existing pattern on `/runs/[id]` and it carries decisions (which tab is
  offered, what is mounted) that belong to the page, not to a primitive.
- **`Accordion`.** Banned in §1.2.
