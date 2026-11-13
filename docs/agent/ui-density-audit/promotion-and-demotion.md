# The promotion and demotion rule

[← UI density audit index](../ui-density-audit.md)

Holds §2: the three tiers and the four anti-rules. Read before folding, demoting or promoting anything on a page. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 2. The promotion and demotion rule

### 2.1 What the operator actually does

Grounded in what the app is for, and in what each surface polls: the dashboard
polls every 120s (60s while runs are working), a run's own page every 3s, and
`/api/plugins`, `/api/calibrate` and `/api/claude-auth` are pressed by hand.

| Cadence | What it is |
|---|---|
| **Many times a day** | Read the 5-hour and weekly meters. Start a run. Watch a run's log. Read the runs list. |
| **A few times a day** | A run's spend and guards. Land a branch. Read a diff. Answer the orchestrator chat. |
| **Weekly** | Edit a workflow. Edit an agent. Save or reuse a template. Look at the API account. |
| **Once per repository** | Isolation copy globs, per-repository overrides, land strategy. |
| **Once per install, or after an incident** | Every ceiling, every retention horizon, prompts, plugins, sign-in, calibration, telemetry, silent-cycle limits. |

The single largest mismatch in the app today: **`/settings` is 38 always-visible
controls of which roughly 30 are pressed once per install**, laid out at exactly
the same weight as the two that are touched weekly.

### 2.2 The three tiers

**Tier 1 — top level, visible with no interaction.**

A control or figure is Tier 1 if **any** of these is true:

- a. It is read or changed on more than half of visits to that surface;
- b. Its value changes between two visits without the operator changing it;
- c. **A decision taken on this surface is approved against it.** This is a
  safety floor and it outranks (a) and (b) both ways: a rarely-read fact that a
  press of Run is approved against is Tier 1 no matter how rare. `BlockStatement`'s
  five facts, the chat proposal card's facts, and the new-run form's guard
  summary are all Tier 1 by this clause and none of them may be folded.

**Tier 2 — one click away, on the same surface (a `Disclosure`).**

- Set once per run, per repository or per install, **and** not covered by (c);
- or consulted only when something looks wrong (evidence: a log, a preflight
  report, an older list, a raw path).

**And the rule that makes a fold safe:**

> **A fold whose contents differ from their defaults opens by default, and its
> summary says how many differ.**

This is the generalisation of the settings page's existing "edited rail"
(`settings/page.tsx:555-564`) and it is the whole answer to the standard fold
failure — a setting hidden at a value the reader does not expect. **This applies to a fold that holds settings.** A fold holding *content* —
evidence, an explanation, a superseded card — has no default to differ from,
and the rule that governs it is rule 5's "correct when" instead. Where a fold
does hold settings and a build run cannot compute "differs from default"
cheaply, it does not get to fold; it groups instead.

**Tier 3 — behind a link to a sub-route, or inside a `Sheet`.**

- Used once per install **and** large enough to be its own screen; or
- destructive, irreversible, or handling a credential — regardless of frequency.

### 2.3 The four anti-rules

1. **Rarity never demotes a control below the thing it modifies.** If a rare
   control is the only way to undo, correct or override a common one, it sits at
   the same level as the common one. (Example: `Discard` next to `Save`.)
2. **Never fold something whose consequence is not visible from where it sits.**
   A fold hides the control; it must not also hide the sentence that says what
   the control does to money, to a branch, or to a running agent.
3. **Two names for one concept is a defect, not a layout problem.** Fix the
   name before deciding where the control goes. §3 lists every pair I found.
4. **A `ListGroup` of one row, whose label restates that row, is not a
group.** Fold it into the group above. Two things are deliberately outside
this rule: a **region** is not a group — it names *why* its contents sit
together and may hold one card or one block (`Live from runs` on the dashboard
holds one, `What bounds it` on the run page holds one) — and the **agent
row** keeps its own single-row group wherever it appears, because
`agents-and-templates.md` forbids it from joining the guards group and there
is nowhere else for it to go.
