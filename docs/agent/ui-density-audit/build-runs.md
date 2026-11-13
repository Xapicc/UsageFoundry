# The five build runs

[← UI density audit index](../ui-density-audit.md)

Holds §4, the five build runs: file ownership, what each must not touch, and what every run does without being told again. Read before judging which of the five runs a change of that era belonged to. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 4. The five build runs

Each has two work cycles and cannot ask a question. Run them in this order —
(a) first because (b)–(e) all consume `Disclosure` and `ListView`.

### (a) The shell and the shared primitives

**Owns:** `src/components/ui/Disclosure.tsx` (new),
`src/components/ui/ListView.tsx` (new), `src/components/ui/Patch.tsx`,
`src/components/ui/Card.tsx`, `src/components/ui/Field.tsx`,
`src/components/ui/Icon.tsx` (the stale `// Disclosure.` comment only),
`src/components/shell/*` (read-only verification), the five
`LIST_VIEW`/`STICKY_HEAD` call sites as scoped in §3.A.3, every file importing
`Subsection`, and **the `<summary>` paragraph in `docs/agent/conventions.md`**
(§7 item 4).

**Spec:** §3.A. **Acceptance:** §3.A.5.

**Ordering note, because this run reaches into five files run (e) owns.**
`src/app/page.tsx`, `src/app/runs/page.tsx`, `LiveTelemetry.tsx`,
`RepoSpendCard.tsx` and `UsagePeriods.tsx` all carry a
`LIST_VIEW`/`STICKY_HEAD` const. Run (a) goes first and touches **only** those
consts and the one element each wraps. Run (e) then finds `<ListView>` already
in place and changes what §3.E tells it to. Nothing else in those five files
is run (a)'s. If a migration seems to need any other change, it is wrong —
stop and report.

### (b) `/settings`

**Owns:** `src/app/settings/page.tsx`, `src/app/api/settings/route.ts`,
`src/lib/settings.ts` (export `sameValue` only).

**Spec:** §3.B. **Acceptance:** §3.B's list.

**Must not touch:** anything else. In particular not `src/lib/plugins.ts` or
`src/lib/fleet.ts` — the plugin list and the fleet hold are deliberately not
keys of `Settings`, because this page sends the whole blob on Save. §5.10.

### (c) `/runs/new` and `/runs/[id]`

**Owns:** `src/app/runs/new/page.tsx`, `src/app/runs/[id]/page.tsx`,
`RunLand.tsx`, `RunDiff.tsx`, `RunReview.tsx`, `RunOutput.tsx`,
`RunAgentCost.tsx`. **No documentation** — the `ceiling`/`guard`/`limit` table
is already in `conventions.md`; run (c) applies it, it does not write it.

**Spec:** §3.C. **Acceptance:** §3.C's list.

**Must not touch:** `src/app/runs/page.tsx` (run (e)), `LiveTelemetry.tsx`,
`RestartClosed.tsx` (neither is on either page), `ui/Patch.tsx` (run (a)).

### (d) The workflow surfaces

**Owns:** `WorkflowEditor.tsx`, `WorkflowCanvas.tsx`, `WorkflowSchedule.tsx`,
`src/app/workflows/**`, and the three new exports in `src/lib/format.ts`.

**Spec:** §3.D. **Acceptance:** §3.D's list.

**Must not touch:** `src/lib/workflows.ts`, `src/lib/canvasGraph.ts`,
`src/lib/schedules.ts`. Every change here is presentational; if one seems to
need a change in `lib/`, stop and report.

### (e) Dashboard, runs list, branches, chat, agents, account

**Owns:** `src/app/page.tsx`, `src/components/LiveTelemetry.tsx`,
`UsagePeriods.tsx`, `RepoSpendCard.tsx`, `FleetControls.tsx`,
`src/app/runs/page.tsx`, `src/app/branches/page.tsx`, `src/app/chat/page.tsx`,
`src/components/RestartClosed.tsx` (no change, but nobody else may touch it),
`src/app/agents/page.tsx`, `src/app/account/page.tsx`, and **only** the
"exactly two" sentence in `docs/agent/conventions.md` (§7 item 3).

**Spec:** §3.E. **Acceptance:** §3.E's list.

**Must not touch:** `src/components/Meter.tsx`, `src/components/ui/*`,
`src/components/Run*.tsx`, `src/components/Workflow*`, `src/app/settings/`,
`src/app/runs/new/`, `src/app/runs/[id]/`.

### What every run does, without being told again

1. Read §5 before opening a file.
2. `npm run typecheck` and `npm test` are required and there is no linter run
in this repository. `env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build` is
required **only if you introduce a Tailwind variant spelling the codebase does
not already use**, because point 3 cannot be checked without it. Every variant
this document asks for (`max-md:`, `md:`) is already in the emitted CSS, so in
practice only run (a)'s new components could need it.
3. Verify any new Tailwind variant spelling **in the emitted CSS**. Tailwind
   emits nothing for a spelling it does not know, silently.
4. Check every change you make against §5.9. It must survive at 390px, and —
read §5.9's own scoping note — **a narrow-viewport fix may never be bought by
editing an unprefixed class**. The desktop changes this document authorises by
name (E2's emphasis, C6 and E1's region headings, E9's one line) are
deliberate and are not covered by that rule. Concretely: every new class is
either unprefixed and deliberate, or carries `max-md:`/`md:`; every new
interactive element clears 44px below the breakpoint (a `<summary>` via
`Disclosure`, everything else via `max-md:min-h-11`); and no new `Td` is added
to a `stack` table without a `label` unless it is the headline cell.
5. Commit in logical steps with messages in this repository's style: what
   changes and *why*, imperative, under ~60 characters.
6. If this document is silent or contradicts itself on something you need,
   **stop and report**. Do not invent an answer and do not widen your file
   ownership to work around it.
