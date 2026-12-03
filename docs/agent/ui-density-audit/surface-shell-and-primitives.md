# Per-surface structures: the shell and the shared primitives

[← UI density audit index](../ui-density-audit.md)

Holds §3's diagnosis and §3.A, the shell and the shared primitives (`Disclosure`, `ListView`, `Field.tsx`). Read before editing `src/components/shell/`, `Disclosure`, `ListView` or `Field.tsx`. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 3. Per-surface target structures

Each subsection has the same five parts: **what it holds**, **what it arrived
with** (from `git log --follow`, because the provenance *is* the diagnosis),
**what the reader is doing**, **what is fuzzy** (counted, not felt), and the
**target structure**, in which every existing control is accounted for.

Subsections are ordered by build run (§4), so a run reads only its own.

**Two numbering schemes, deliberately.** `§3.C.2` is a *section* (the run detail
page). `C6` is a *change* inside it. Sections are cited with `§`, changes never
are — so `§3.E.1` is the dashboard and `E1` is the change that gives it regions.
Every change identifier is unique across the document.

### 3.0 The diagnosis, in one paragraph

Every page in this app grew the same way. A feature landed, and its controls
were appended to whichever card or section was nearest — `git log --follow -S`
on any heading shows it. `/runs/[id]`'s inspector is eleven blocks from eight
separate commits; its ButtonRow is five buttons from five commits; and its
"In your own terminal" card (`6c1a270`) is still rendering directly underneath
the Land tab (`36a0dbf`) that replaced it. `/settings` is thirty-eight
always-visible controls of which roughly thirty are pressed once per install,
laid out at exactly the weight of the two touched weekly. `/runs/new` is
twenty-one form controls that reach fifty-six interactive elements once the
reset markers, notice buttons and links are counted, and it names one concept
with three words in three adjacent rows. **Nothing was ever moved out or
grouped, and this document is that pass.**

---

## 3.A — Build run (a): the shell and the shared primitives

### 3.A.1 The shell: verified, and it does not change

`panes.ts` (8 rows, ⌘1–⌘8), `AppShell.tsx` (373), `Sidebar.tsx` (312),
`Toolbar.tsx` (154), `QuickOpen.tsx` (285).

**What it holds.** The sidebar is a brand strip (inert, deliberately not a link
home — `Sidebar.tsx:117`) and one `<nav aria-label="Primary">` of eight rows.
Each row is an icon, a truncating label and nothing else: no badge, no count,
no second line, no submenu. The collapse control is on the toolbar, not here.
The toolbar is, left to right: collapse-or-drawer (mutually exclusive by media
query), a route-derived title that is a `<div>` and not a heading, then a
right-hand group of Quick open, `ThemeToggle` (three segments) and — on `/`
only — a `New run` `ButtonLink`. Quick open searches panes, runs and workflows
into one flat two-slot list, and its footer says
`Navigation only — nothing here starts, approves or stops a run`.

**Verdict: no change.** Four runs rebuilt this for narrow viewports at
`2c43b27` and it is the least fuzzy surface in the app — eight peers with one
grouping (the `<nav>`), one action, and a closed destination list. Two things a
build run will be tempted to do and must not:

- **Do not add a badge or a count to a sidebar row.** That is a feature, not a
  rearrangement, and it puts a polling read behind every page. It is in §6,
  where the one such poll the operator has since asked for — the toolbar's
  usage readout — is recorded.
- **Do not remove the toolbar title as a duplicate of the page's `<h1>`.** The
  duplication is deliberate and documented — the title is what truncates when
  `ThemeToggle` grows below the breakpoint, precisely because it is a duplicate.

The one thing worth recording as fuzzy and left alone: `Orchestrator` is the
pane label, the page's `<h1>`, and the assistant's speaker name in the
transcript. Three uses, one word, all correct.

### 3.A.2 `Disclosure` — build it

Specified in §1.3. Run (a) builds `src/components/ui/Disclosure.tsx` and
migrates **only the one call site inside the kit**:

- `src/components/ui/Patch.tsx:139-150` (`DiffFileRow`) — currently a raw
  `<details>` with a sticky `<summary>` and **no** `max-md:py-3.5`. Migrating
  it closes one of the four touch-target gaps `conventions.md` names.

The other six call sites are migrated by whichever run owns their page
(§3.B–§3.E). Run (a) does **not** touch them.

`Icon.tsx:33-34` carries `chevron-right` and `chevron-down` under a comment at
`:32` reading exactly `// Disclosure.`. **`chevron-right` has no consumer
anywhere in `src/`; `chevron-down` has exactly one** — the chat's
jump-to-latest button at `chat/page.tsx:746` at `589bb440c`. So the disclosure glyph was
drawn for a component that was never built, and the comment above it has been
wrong ever since. `Disclosure` may use those glyphs or leave the native
`<summary>` marker alone; either way **run (a) owns `Icon.tsx`** and corrects
that comment so it names what the glyphs are actually for. Use them, or use the native
`<summary>` marker and delete the comment — but do not leave both.

### 3.A.3 `ListView` — extract it, and make the difference typed

Five files define a `LIST_VIEW` const. **Four distinct strings, none exported:**

| File:line | String |
|---|---|
| `src/app/page.tsx:151-153` | `max-h-80 overflow-auto max-md:max-h-none max-md:overflow-visible rounded-sm border border-line` |
| `src/components/RepoSpendCard.tsx:51-53` | identical to the above |
| `src/components/UsagePeriods.tsx:103-105` | identical **plus a leading `mt-4`** |
| `src/components/LiveTelemetry.tsx:27-28` | `overflow-auto max-md:overflow-visible rounded-sm border border-line` — **no `max-h-80`** |
| `src/app/runs/page.tsx:112` | `rounded-lg border border-line bg-surface` — **no cap, no scroll at all** |

A matching `STICKY_HEAD` is defined five times beside them. **Four are the
same string character for character** — `page.tsx:160-161`,
`UsagePeriods.tsx:112-113`, `LiveTelemetry.tsx:30-31` and
`runs/page.tsx:114-115`, all `"sticky top-0 z-10 bg-surface
shadow-[inset_0_-1px_0_var(--border)]"`. The fifth, `RepoSpendCard.tsx:54`, is
`"sticky top-0 z-10 bg-surface"` — the same string **without the hairline
shadow**.

The last two differences are *deliberate and documented* — the runs list is
not a scroll container because its sticky header must pin to the content pane
(`runs/page.tsx:100`, and `conventions.md`'s paragraph on it) — but nothing in
the code says so where a reader would look, and four copies of one string is
how the fifth one drifts.

**Build `src/components/ui/ListView.tsx`:**

```tsx
export type ListViewBox = "capped" | "scrolling" | "plain";

export function ListView({
  box,        // ListViewBox = "capped"
  children,
  className,  // spacing only; the caller's own margin, never a cap
}: { ... })

/** The four-way string: sticky head with the hairline under it. */
export const STICKY_HEAD: string;
/** The same without the hairline. RepoSpendCard is its only caller. */
export const STICKY_HEAD_FLAT: string;
```

**Three values, because the five call sites are three different boxes** and the
migration must be class-for-class. Each is the exact string that call site
carries today:

| `box` | Exact classes | Callers |
|---|---|---|
| `capped` | `max-h-80 overflow-auto max-md:max-h-none max-md:overflow-visible rounded-sm border border-line` | `page.tsx` ×2, `RepoSpendCard`, `UsagePeriods` |
| `scrolling` | `overflow-auto max-md:overflow-visible rounded-sm border border-line` | `LiveTelemetry` |
| `plain` | `rounded-lg border border-line bg-surface` | `runs/page.tsx` |

`capped` states `conventions.md`'s released-below-the-breakpoint rule once
instead of three times. `scrolling` is `capped` **without the height cap** —
whether that is a decision or an omission is unresolved and is in §6, so this
variant exists to preserve it rather than to bless it. `plain` carries the runs
list's reason in its doc comment: a sticky header inside a scroll container pins
to a box that never moves, which is why that list is deliberately not one.

`className` is for the caller's margin (`UsagePeriods`' `mt-4`), never for a
cap. A caller that passes a `max-h-*` here is a bug; say so in the comment.

**Migration, exactly, with no behaviour change:**

| Call site | Passes | Sticky head |
|---|---|---|
| `src/app/page.tsx:1016` at `3172e0727`, `:1085` | `box="capped"` | `STICKY_HEAD` |
| `src/components/RepoSpendCard.tsx:114` | `box="capped"` | `STICKY_HEAD_FLAT` |
| `src/components/UsagePeriods.tsx:237` | `box="capped" className="mt-4"` | `STICKY_HEAD` |
| `src/components/LiveTelemetry.tsx:81` | `box="scrolling"` | `STICKY_HEAD` |
| `src/app/runs/page.tsx:269` | `box="plain"` | `STICKY_HEAD` |

`LiveTelemetry` gets `scrolling` and `RepoSpendCard` gets `STICKY_HEAD_FLAT`
because those are what they do today. Both differences are **unverified** as
decisions and both are in §6 — a build run must not answer either question by
changing a class. **After this migration every one of the five list views and
all five sticky heads renders byte-identical CSS to today**, which is the
whole test for run (a) on this change.

### 3.A.4 `Field.tsx` — move the one thing in it that is not a form control

`Field.tsx` is 508 lines and the task's suspicion is correct, but only once:

- **`Subsection` (`Field.tsx:285-300`)** is a page-composition primitive — a top
  border, a rule and a heading, documented as "A labelled group of related
  fields inside a card". It is not a form control and it sits between `Textarea`
  and `LimitField`. **Move it to `src/components/ui/Card.tsx`, beside
  `CardTitle`, unchanged**, and update every import. No markup change, no class
  change.

Three other things in that file are layout decisions and **stay**, because
moving them would change pixels above the breakpoint, which §5.9 forbids:

- `Field`'s unconditional `mb-3.5` (`:179`) — the app's field-to-field rhythm.
- `Textarea`'s `max-w-[100ch]`, `min-h-[90px]` and forced `font-mono` (`:279`).
- `Toggle` (`:479-508`), which is `ListRow`'s arrangement mirrored. The
  duplication is documented at `:473-478`.

All three are in §6 as questions for a person.

### 3.A.5 Acceptance criteria for run (a)

1. `src/components/ui/Disclosure.tsx` exists, matches §1.3's contract, uses a
   native `<details>`/`<summary>`, carries `max-md:py-3.5` unconditionally (it
   has no variant maps), and adds no ARIA.
2. `ui/Patch.tsx`'s `DiffFileRow` uses it. The sticky `z-10` summary behaviour
   is preserved.
3. `src/components/ui/ListView.tsx` exists with the typed `box` (`capped` /
   `scrolling` / `plain`) and exports both `STICKY_HEAD` and
   `STICKY_HEAD_FLAT`; all five call sites use them as §3.A.3's table says;
   all five `LIST_VIEW` and all five `STICKY_HEAD` local consts are deleted;
   the emitted CSS at each of the five is byte-identical to today.
4. `Subsection` is exported from `ui/Card.tsx` and no longer from `ui/Field.tsx`.
5. `npm run typecheck` passes. `npm test` passes — including
   `src/components/ui/Table.test.tsx` and `src/components/Meter.test.tsx`.
6. The five `ListView` call sites are a **markup swap**:
   `<div className={LIST_VIEW}>` becomes `<ListView box="…">`, the local
   `const` is deleted, and the emitted CSS is unchanged. That is the *only*
   change run (a) makes under `src/app/` or to a component run (e) owns — no
   structure, no ordering, no copy.
7. The emitted CSS is checked for the `max-md:` variant on the new component —
   Tailwind emits nothing for a spelling it does not know, silently
   (`conventions.md`).

**Run (a) must not touch:** `src/app/settings/`, `src/components/Workflow*`,
`src/app/branches/`, `src/app/chat/`, `src/app/agents/`, `src/app/account/`,
`src/app/runs/new/` or `src/app/runs/[id]/`. In `src/app/page.tsx` and
`src/app/runs/page.tsx` it touches **only** the `LIST_VIEW`/`STICKY_HEAD`
consts and the one element each wraps, per the migration table above. Later
runs own everything else.
