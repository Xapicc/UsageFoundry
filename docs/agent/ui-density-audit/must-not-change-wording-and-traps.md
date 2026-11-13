# What must not change: wording, review states, and two traps

[← UI density audit index](../ui-density-audit.md)

Holds §5.6 to §5.11: wording a meaning depends on, `needs-review` and the two `REOPENABLE` sets, what a picker may claim, the landed narrow-viewport work, and the structural and CSS traps. Read before rewording a label, touching `needs-review`, a picker, the settings path, or a region heading. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

### 5.6 Wording a meaning depends on

| String / rule | File | Why |
|---|---|---|
| **"work cycle" in the UI, `iteration` in the code** | copy in `runs/new`, `runs/[id]`, `runs`, `settings`, `page.tsx`, the instance page; internals in `budget.ts`, `orchestrator.ts`, `apiTypes.ts`, `db.ts` | Both directions are forbidden. Do not "align labels with the API field names". **Verified today: zero user-visible occurrences of "iteration" in `src/app` or `src/components`. Keep it at zero.** |
| **the "tighter, not exact" caveat** | `runs/new/page.tsx:1357` (the copy), `:1349` (the comment stating the rule) | `budgets-and-guards.md` requires it in **every** piece of live-enforcement copy. Measured: the phrase itself is only in that comment; the user-visible form is `:1357`'s "tighter than waiting for the cycle to end, but still not an exact cut-off", and **Settings' own live-enforcement row (`:2443`) carries no such caveat at all** — an existing gap this document neither closes nor widens. Do not condense the three enforcement-mode descriptions into one shared hint, and do not move the caveat into a fold. |
| **`fmtCycleInFlight` decides the in-flight wording, wording included** | `src/lib/format.ts:59-69`; used at `runs/page.tsx:408` | One column, on the in-flight list, nowhere else. Never merged with the completed count, never formatted inline. |
| **`failed` for a deadline, `stopped` for a decision** | `src/lib/orchestrator.ts`, `format.ts` (`STATUS_TONE`) | A hung agent filed as "stopped" is the sentence that stops anyone looking for the cause. Do not bucket the two into one visual "ended" group. |
| **`NEEDS_REVIEW` the sentinel vs `needs-review` the status** | `src/lib/orchestrator.ts` | Spelled differently on purpose, so a task quoting the status cannot fire the matcher. Never render the status as `NEEDS_REVIEW`. |
| **`stop_reason` is user-visible prose** | `src/lib/apiTypes.ts`, both runs surfaces | Never parsed or regexed to derive a badge, icon or grouping. |
| **Merge-block words** | the instance page, `WorkflowEditor.tsx` | The page says "merging" and "landed"; the column says `thinking`/`emitted`. Do not surface the raw status on a merge block. |
| **`started` is not a word for a press of Run that is over** | `src/lib/workflows.ts` (`instanceIsOpen`) | Act on `instanceIsOpen`, never on `status === "started"`. Four of six readings are derived. |
| **The three generated prompt strings** | `src/lib/orchestrator.ts` | `COMPLETION_NOTICE`, `SHARED_CHECKOUT_NOTICE`, `RESTART_KILLED_NOTICE`, and the `needs-review` notice, are generated rather than stored **because** one press of Save materialises every default into the stored blob. Never move one into `Settings`. |
| **`ceiling` / `guard` / `limit`** | §3.C.1; already in `conventions.md` | New with this document. It authorises exactly one *correction* — the two halves of the ternary at `runs/new/page.tsx:1938-1939` — and it governs the wording of anything §3 newly writes, which is why B2's merged group is labelled `Spending limits`. B2's other renames are authorised by B2 and are about ambiguity, not about these three words. |

### 5.7 `needs-review`, and the two `REOPENABLE` sets

`docs/agent/dependencies.md`; `docs/agent/run-lifecycle.md`;
`docs/agent/workflows-and-schedules.md`.

- **`needs-review` is terminal and is **not** a success.** One
  `TERMINAL_STATUSES` entry carries that for `releasableRuns`, `retention.ts`'s
  three sweeps and the loop block's exit test. `on-success` stays blocked;
  `on-finish` starts.
- **Its tone is `warn`.** Not `danger` (that is where the machine went wrong),
  not `ok`. **A status-simplification that maps every status into three buckets
  — ok / attention / error — and files `needs-review` under green or red is the
  most likely silent break in this whole document.**
  `src/lib/format.ts` (`STATUS_TONE`), `src/components/StatusMark.tsx`.
- **The runs page's client-side `REOPENABLE` set deliberately differs from the
  server's in `orchestrator.ts`**, and `needs-review` is deliberately kept out
  of the client one. A bulk control must not answer the one ending whose entire
  content is *a person is being asked to look at this*. The run's own page
  still offers Resume, and that split is the point. **Do not unify the two sets
  and do not generate the bulk checkbox from a server DTO flag.**
  `src/app/runs/page.tsx`, `src/lib/orchestrator.ts`.
- **A `needs-review` member is settled, not written off**, so the instance reads
  `finished` — a claim about the graph, not about the work. Do not render
  `finished` as a green success summary.
- **A `needs-review` pass stops a loop** rather than waiting for it.
- `needs_review_reason` is clipped at the write because `RunDTO` is polled every
  three seconds for every row. To show the full text, read `run_events` — do
  not widen the DTO field.

### 5.8 Agents, templates and what a picker may claim

- **An agent carries a role, never a capability.** No `tools`, no permission
  mode, no folder, no budget, no isolation choice. `agentPayload` is a named
  projection and a test counts the keys. `src/lib/agents.ts`,
  `src/app/agents/page.tsx`.
- **The agent row sits *beside* the guards and never among them**, on the run
  page, in the workflow inspector and on the chat proposal card. A row inside a
  guard group claims it bounds something, and it bounds nothing. **A "group all
  the agent and permission settings into one Guards card" pass is exactly the
  change this forbids**, and nothing about it would fail to typecheck.
- **A deleted agent is refused by name at every door, never dropped to none.**
- The registry is a *part* of the ambient set, and every picker says so.
  Which definition wins on a name collision is **unverified** in the docs; a
  surface that lists both is what makes the collision visible.

### 5.9 The landed narrow-viewport work

`2c43b27` and the four runs behind it. **None of this may be undone, and every
change in §3 must survive at 390px as well as at 1440px.**

- **Every mobile rule is additive behind a breakpoint prefix.** A `max-md:`
rule or a `md:`-prefixed override, never an edit to an unprefixed class.
**Read this precisely:** it says a *narrow-viewport fix* may not be bought by
editing desktop, and the pixel-identity clause in `conventions.md` is about
that landed work. It does **not** freeze the desktop against this document —
E2 changes card emphasis, C6 and E1 add region headings, E9 raises one line's
size, and every one of those is a deliberate desktop change this specification
authorises. What is forbidden is reaching for an unprefixed class to solve a
390px problem.
- The breakpoint is `md` (768px), written once in JS as `SIDEBAR_DOCKED`.
- The touch target is 44px below it (`max-md:min-h-11`), except a `<summary>`,
  which buys it with `max-md:py-3.5` — which is why `Disclosure` exists.
- 16px is the floor for a control that takes text.
- `Table`'s `stack` **and** a `label` on every `Td` are one decision. A cell
  left without a label is the headline the record is identified by — a status,
  a task, a branch — **never a figure**.
- The runs list's `w-full max-w-0` truncating cell, and its
  `max-md:max-w-none` release below the breakpoint.
- **The runs list view is deliberately not wrapped in `overflow-x-auto`.**
- A capped scroll region is released below the breakpoint, not kept — except
  the workflow canvas's, which is tightened, for the reason written beside it.
- A box inside the pane is never sized in viewport units.
- `Sheet` and the sidebar drawer owe the window's edges themselves;
  `--keyboard-inset`; the branches bar's `left-[var(--sidebar-w)]`.
- The canvas's `md:hidden` sentence, its `touch-none` targets and its `22rem`
  cap.

### 5.10 Two structural traps on the settings path

- **A field must not become a key of `Settings` if the settings form sends the
  whole blob.** The plugin list and the fleet hold live in their own rows for
  exactly this reason — a field in that blob is one an unrelated edit from a
  stale tab would silently clear, which for the fleet's kill switch is the
  failure it exists to prevent. `src/lib/plugins.ts`, `src/lib/fleet.ts`.
- **A Save stores only what differs from `DEFAULTS`.** §3.B's `nonDefaultKeys`
  reuses the existing `sameValue`; do not write a second comparison, and do not
  make the settings page write the whole effective object.
- Related, and the reason §3.B adds a field to `/api/settings` and not to
  `/api/status` or `/api/health`: those two are **exempt from auth**, so their
  payload shape is a security constraint with a test asserting the absence of a
  prompt, a folder path, a setting or a token. Never add a field there.
  `src/middleware.ts`, `src/lib/status.ts`, `src/lib/health.ts`.

### 5.11 The one CSS trap the new region headings will walk into

Three of this document's changes introduce a *region*: E1 (the dashboard's
three), C6 (the run inspector's three) and, loosely, D4 (the editor's block
groups). Every one of them will tempt a build run to reach for `<section>`.

**Do not use `<section>` for a region.** `src/app/globals.css:621` still carries

```css
section + section { margin-top: 24px; }
```

in the `@layer legacy` block. It is the exact rule `Card.tsx:29-32` records
being bitten by — *"The legacy stylesheet still carries `section + section
{ margin-top: 24px }`, which fired between sibling cards inside a grid and
pushed every card but the first down 24px. A card is a surface anyway, not a
document section."*

So a region is a `<div>` with an `<h2>` inside it, exactly as `Card` is a `div`.
The failure if you ignore this is the signature of everything else in §5:
nothing throws, nothing fails to typecheck, and every region after the first
sits 24px lower than the one above — which reads as a spacing decision somebody
made rather than as a stylesheet rule nobody meant to trigger.

The settings page's local `Section` (`settings/page.tsx:422-475`) *does* render
a `<section id>`, because its sections want a hash target and do want the
separation. It is the exception, it already exists, and run (b) leaves it alone.

The legacy block "shrinks as pages move onto the kit. When it is empty, delete
it" — this rule is one of the reasons it is not empty yet. Do not delete it in
any of these five runs; nothing here is scoped to prove it unused.
