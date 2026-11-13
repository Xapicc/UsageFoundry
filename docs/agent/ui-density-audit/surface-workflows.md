# Per-surface structure: the workflow surfaces

[← UI density audit index](../ui-density-audit.md)

Holds §3.D, the workflow surfaces. Read before editing the workflow editor, the workflow instance page or the schedule form. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 3.D — Build run (d): the workflow surfaces

**Files:** `src/components/WorkflowEditor.tsx` (1558), `WorkflowCanvas.tsx`
(912), `WorkflowSchedule.tsx` (479), `src/app/workflows/page.tsx` (167),
`src/app/workflows/[id]/page.tsx` (596),
`src/app/workflows/[id]/instances/[instanceId]/page.tsx` (722).

### What it holds

Four surfaces for one object. `/workflows` lists saved graphs (3 columns).
`/workflows/[id]` shows one graph as four cards — `Limits for the whole
workflow`, the schedule, `Blocks` (a read-only table), `Runs of this workflow`
— with a four-button row (`Run`, `Edit`, `Duplicate`, `Delete`).
`/workflows/[id]/edit` mounts `WorkflowEditor`: a canvas pane on the left and a
sticky 26rem inspector on the right holding the selected block or link plus
`Limits for the whole workflow`. The instance page shows one press of Run as
four cards — `Limits for the whole workflow`, `Blocks not yet runs`, `Blocks`,
`Runs a block started`.

**Nineteen kit controls are declared in the editor** (7 `Input`, 7 `Select`, 2
`Textarea`, 2 `Switch`, 1 `LimitField`); fewer render at once, because most of
`BlockPanel` is gated on the selected block's kind.

### What arrived with what

`754f43f` created the editor, the list, `[id]` and the instance page as one
feature. Then, one block kind at a time: `41b4302` the orchestrator block,
`e809652` the merge block, `d37aedf` the loop block, `db525a3` the schedule,
`b399ca3`/`5f3f928` the canvas and the canvas-plus-inspector split. Each kind
appended its own fields to `BlockPanel`, its own status words to the instance
page, and its own explanatory `Hint` to the foot of a card.

### What the reader is doing

Two different jobs on four surfaces: **arranging** a graph (the editor, on a
screen — the canvas says so itself below `md`) and **watching** one run (the
instance page). `/workflows/[id]` is the hinge between them.

### What is fuzzy — counted

1. **Seven stacked `Hint` paragraphs on the instance page** (`:539`, `:545`,
   `:640`, `:645`, `:650`, `:658`, `:712`). Two sit under the meter they are
   about; four more are stacked at the foot of the `Blocks not yet runs` card
   explaining what a deciding block, a repeating block and a merge block are —
   and **two of those four are unconditional** (`:640`, `:645`) while two are
   kind-conditional (`kind === "loop"` at `:650`, `kind === "merge"` at
   `:658`). Each was appended by the commit that added its kind.
2. **One 55-word sentence, duplicated verbatim** in
`WorkflowEditor.tsx:821-825`
   and the instance page `:542` (the "checked before a block starts a work
   cycle" paragraph).
3. **Four phrasings of two edge conditions, in three constant maps in three
   files**: `CONDITIONS` (editor `:164-166`, whose first entry is the `""` one),
`CONDITION_CHIP` (canvas
   `:139-143`), `CONDITION_LABEL` (`[id]/page.tsx:41-42`), plus `LinkPanel`'s
   own inline sentence (`:1501-1503`).
4. **`KIND_LABEL` is two unrelated exported/local maps** — block-kind display
   names (`WorkflowCanvas.tsx:72`) and per-kind status overrides (instance page
   `:70`) — used in the same feature area.
5. **`Limits for the whole workflow` is one heading on three surfaces** with
   three different bodies (editor `:756`, `[id]` `:371`, instance `:485`).
6. **A loop block draws no badge on its canvas card** (`WorkflowCanvas.tsx:794-804`
   gives orchestrator and merge a `Badge` and run and loop an empty `<span/>`),
   so `maxPasses` — the number a press of Run is approved against for that kind
   — is not on the card. Whether that is deliberate is **unverified**.

### Target structure

**D1 — One home for the shared copy (required).**
Move to `src/lib/format.ts` — client-safe, and what `tsconfig.test.json`
compiles, which is the same reason the shared tone unions live there:

- `WORKFLOW_LIMIT_TIMING_NOTE` — the 63-word sentence, verbatim. Both call
  sites import it. **The words do not change.**
- `EDGE_OPTION_LABEL: Record<"" | "on-success" | "on-finish", string>` —
  `"Choose a condition"`, `"Only if it completes"`, `"Once it finishes, either
  way"`.
- `EDGE_CHIP_LABEL` — same keys — `"needs a condition"`, `"if it completes"`,
  `"either way"`.

**All three existing maps are deleted** — `CONDITIONS`, `CONDITION_CHIP` and
`CONDITION_LABEL` — and their call sites read these two.
**`LinkPanel`'s prose sentence keeps its own wording** (`", only if it
completes."` reads inside a sentence; the chip does not) — this is a
consolidation of *maps*, not of every string.

> **The `""` key is not optional and must not be removed.** `workflows-and-schedules.md`:
> a drawn link "carries `edge: ""` all the way onto the wire and is refused by
> name … so the picker offers the unanswered state as a real option rather than
> pre-selecting one", and `dependencies.md` says both conditions are named
> explicitly on the wire and neither is defaulted. A form-hygiene pass that
> drops the empty option is a silent break. See §5.6.

**D2 — Rename the colliding map (required).**
The instance page's local `KIND_LABEL` (`:70`) becomes `STATUS_BY_KIND`. No
behaviour change.

**D3 — The instance page's seven hints become three visible and one fold
(required).**

- The two at `:539-550` — what bounds the workflow, and the cycle-in-flight
  floor — **stay visible**. They are about the meter directly above them.
- The four at the foot of the `Blocks not yet runs` card (`:640`, `:645`, `:650`, `:658` — two unconditional, two kind-conditional) move, whole and unchanged, into a single `Disclosure summary="What these block kinds do"` at the foot of that card, with `count` = the number actually rendered, which is two, three or four depending on the graph.
- The seventh (`:712`, under `Runs a block started`) stays where it is: it is about the table it sits under.

> **This applies to the instance page only.** `BlockStatement` in the editor
> and every sentence on `/workflows/[id]`'s `Blocks` table stay exactly where
> they are and are never folded — see §5.5. The distinction is that on the
> instance page the press of Run already happened; in the editor it has not.

**D4 — Label the editor's block-inspector groups (required).**
`BlockPanel` already renders `ListGroup`s, several with a `footnote` and no
`label`. Give each a label, in this fixed order, so the panel reads as three
questions rather than thirteen rows:

| Group label | Rows |
|---|---|
| *(unlabelled, first)* | `Name`, `Block` |
| `What it does` | the per-kind rows (`Most runs it may start` / `Most passes` + `Spending limit across passes` / `How to land` + `Let Claude resolve a conflict`), then `Task` (per-kind wording) and `Standing instructions` (per-kind wording) |
| `Where it runs, and under what` | `Guards` (per-kind wording), `Workspace`, `Folder` |
| `What it is started as` | the agent row (per-kind wording) |

> **The agent row keeps its own group and never joins `Where it runs, and under
> what`.** `agents-and-templates.md`: "A row inside the guard group would claim
> it bounds something, and it bounds strictly nothing … So the run page keeps it
> beside the guards and never among them." The existing footnote declaring the
> ambient set stays on that group. See §5.7.

Every existing group `footnote` stays on whichever group now holds its rows.

**D4b — `/workflows` (the list) and the two editor wrappers: no change.**
`src/app/workflows/page.tsx` is three columns, one `Saved` card, one
`New workflow` button and a designed empty state — the smallest well-formed
page in the app. `src/app/workflows/new/page.tsx` and
`src/app/workflows/[id]/edit/page.tsx` are thin wrappers that mount
`WorkflowEditor` with an `<h1>` and a back link. All three are verified and
left alone.

**D5 — `/workflows/[id]`: one primary action (required).**
Four buttons in one row today. Assign: `Run` `primary`, `Edit` `secondary`
(already a `ButtonLink`), `Duplicate` `secondary`, `Delete` `danger`. Card
emphasis: `Limits for the whole workflow` → `quiet`, the schedule card →
`quiet`, `Blocks` → `default`, `Runs of this workflow` → `default`. **No card
on this page becomes `primary`** — the page's subject is the graph and the
graph lives on the canvas one route over.

**D6 — What does not change.**

- **`BlockStatement`, whole, unfolded, at every width.** §5.5.
- **The canvas.** The palette-as-toolbar, the `md:hidden` narrow-viewport
  sentence, the halo-not-border selection, `touch-none` on the three drag
  targets, the Delete key handling and the `22rem` capped scroll region below
  the breakpoint. §5.8 and §5.9.
- **The block cards' per-kind border tone.** The orchestrator's warn edge is a
  permanent safety statement, which is exactly why selection is a ring.
- **The schedule surface.** Three plain choices, no cron, and the next fire
  time stated as an **absolute** instant. §5.6.
- **Save stays enabled behind a failed validate.** `/api/workflows/validate`
  answers 200 for a refusal on purpose. §5.6.
- **`"Blocks"` on the list versus `"Runs"` on `/workflows/[id]`** counting
  `.nodes.length` in both places. These are different arrays: the comment at
  `[id]/page.tsx:551-552` says an orchestrator block's own runs are in the
  instance's list and not in the saved graph. **Not a defect; do not unify.**
- **The loop card's missing badge** is left as it is and is in §6.

### Acceptance criteria for run (d)

1. `WORKFLOW_LIMIT_TIMING_NOTE`, `EDGE_OPTION_LABEL` and `EDGE_CHIP_LABEL` are
   exported from `src/lib/format.ts`;    the three local maps and the duplicated 55-word string literal are gone; `grep -c` for that sentence in `src/`
   returns 1.
2. `EDGE_OPTION_LABEL[""]` still renders as a selectable option and a link with
   `edge: ""` still reaches the wire and is still refused by name.
3. No file declares a symbol named `KIND_LABEL` twice across the feature.
4. The instance page renders at most three `Hint` paragraphs outside a
   `Disclosure`.
5. `BlockStatement`'s output string is byte-identical for every block kind —
   diff it before and after.
6. `/workflows/[id]` renders exactly one `primary` button and no `primary` card.
7. `npm run typecheck` and `npm test` pass, including
   `src/lib/canvasGraph.test.ts` and the workflow tests.

**Run (d) must not touch:** `src/lib/workflows.ts`, `src/lib/canvasGraph.ts`
(beyond nothing at all), `src/app/runs/`, `src/app/settings/`, `src/app/page.tsx`,
`src/app/branches/`, `src/app/chat/`, or `src/components/ui/`.
