# UI density audit and restructure specification

This file is an index. The specification was one 178 KB file, past the ~20 KB `CLAUDE.md` sets for anything under `docs/agent/`, and is now the topic files under [`ui-density-audit/`](ui-density-audit/), moved verbatim. It is split rather than moved out of `docs/agent/` or exempted because it is still edited — it last changed on 2026-11-09 — and because `docs/agent/conventions/design-language-and-grouping.md` cites it as the reasoning behind a live invariant, the closed grouping vocabulary, so an agent sent here should open the one section that bears on its change and not all of it.

The section numbers (§1, §3.C.2, §5.9 …) are unchanged, and are how code comments and other docs cite this audit; the table below says which file holds each. A `docs/agent/ui-density-audit.md:N` citation written before the split, in `proposals/` and elsewhere, names line N of the single file: `git show 533e498a:docs/agent/ui-density-audit.md` reproduces it, and several were already off before the split, because the file had grown to 2,908 lines from the 2,774 `proposals/OperatorInterface` counts.

> **Read [`updates-after-landing.md`](ui-density-audit/updates-after-landing.md) first.** Four dated notes of 2026-11-08, one amended on the 9th, record what the operator changed after the five runs landed — `/`'s analysis regions moved to `/usage`, the `Rate` card went and `/` fits one screen, `/` says what is waiting on the operator, and three things on `/usage` were deleted — and they override §3.E.1 and §8. **Do not restore any of them.** They were the head of this file, and every topic file below points back to them.
>
> **All five runs have landed. §8 is the record of what each one actually did**
> — including the one change that landed partially and the deviations from the
> text above. Read it before acting on anything in §3 as though it describes
> the repository; §3 describes what was *asked for*.
>
> This document is the specification for five build runs. It decides, once, the
> things those runs would otherwise each decide differently. Where it names a
> control it names it by its exact current string, so a build run can grep for
> it. Where it is silent or self-contradictory, **stop and report** rather than
> inventing an answer — that is the contract this document was written under.
>
> **Nothing here is a feature cull.** Every control that exists today exists in
> the target structure too. Section 6 lists the handful I would remove, and
> those are recommendations for a person, not instructions for a build run.

## Contents

| § | | Read it if | File |
|---|---|---|---|
| — | **The dated notes since the runs landed** | **before you touch `/`, `/usage` or the waiting line** | [`updates-after-landing.md`](ui-density-audit/updates-after-landing.md) |
| 0 | How this was produced, and what was verified | you want to know how much to trust a claim | [`how-this-was-produced.md`](ui-density-audit/how-this-was-produced.md) |
| 1 | **The density vocabulary** — seven affordances, the closed "never" list, and the one primitive to build | **always, before you group anything** | [`vocabulary.md`](ui-density-audit/vocabulary.md) |
| 2 | **The promotion and demotion rule** — three tiers, four anti-rules | **always, before you fold anything** | [`promotion-and-demotion.md`](ui-density-audit/promotion-and-demotion.md) |
| 3 | Per-surface target structures, ordered by build run (the diagnosis, §3.0, is with 3.A) | your own subsection, and only yours | [`surface-shell-and-primitives.md`](ui-density-audit/surface-shell-and-primitives.md) |
| 3.A | run (a) — the shell and the shared primitives |  | [`surface-shell-and-primitives.md`](ui-density-audit/surface-shell-and-primitives.md) |
| 3.B | run (b) — `/settings` |  | [`surface-settings.md`](ui-density-audit/surface-settings.md) |
| 3.C | run (c) — `/runs/new` and `/runs/[id]` |  | [`surface-run-forms-and-run-page.md`](ui-density-audit/surface-run-forms-and-run-page.md) |
| 3.D | run (d) — the workflow surfaces |  | [`surface-workflows.md`](ui-density-audit/surface-workflows.md) |
| 3.E | run (e) — dashboard, runs list, branches, chat, agents, account (3.E.1–3.E.2 here, 3.E.3–3.E.6 in the next file) |  | [`surface-dashboard-and-runs-list.md`](ui-density-audit/surface-dashboard-and-runs-list.md) |
| 3.E.3–3.E.6 | `/branches`, `/chat`, `/agents`, `/account`, and run (e)'s acceptance criteria |  | [`surface-branches-chat-agents-account.md`](ui-density-audit/surface-branches-chat-agents-account.md) |
| 3.F | Every dialog and every drawer | you are touching a `Sheet` or the drawer | [`surface-branches-chat-agents-account.md`](ui-density-audit/surface-branches-chat-agents-account.md) |
| 4 | The five build runs: file ownership and what each must not touch | before your first edit | [`build-runs.md`](ui-density-audit/build-runs.md) |
| 5.1–5.5 | **What must not change** — cost sources, display versus guard, facts that stay visible, order and mounting, approval gates | **always, first** | [`must-not-change-cost-order-gates.md`](ui-density-audit/must-not-change-cost-order-gates.md) |
| 5.6–5.11 | **What must not change** — wording, `needs-review`, pickers, the landed narrow-viewport work, the structural and CSS traps | **always, first** | [`must-not-change-wording-and-traps.md`](ui-density-audit/must-not-change-wording-and-traps.md) |
| 6 | Recommend removing — needs a human decision | never act on it | [`recommendations-and-conventions-additions.md`](ui-density-audit/recommendations-and-conventions-additions.md) |
| 7 | Additions to `docs/agent/conventions.md` |  | [`recommendations-and-conventions-additions.md`](ui-density-audit/recommendations-and-conventions-additions.md) |
| 8 | **What actually landed, by run** — written after all five ran | **before you believe anything in §3 shipped** | [`what-landed.md`](ui-density-audit/what-landed.md) |
| 9 | **The completion pass** — the first time any of this was opened in a browser | **before you believe §8 either** | [`completion-pass.md`](ui-density-audit/completion-pass.md) |
