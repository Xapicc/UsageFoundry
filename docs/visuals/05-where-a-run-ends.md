# Where a run ends: the ladder, in order

[← Process maps index](README.md) · Source: `docs/agent/run-lifecycle/endings.md`, `docs/agent/budgets-and-guards/termini-and-waiting.md`

The loop must always have a **monotone terminus** (`maxIterations` and
`maxDurationMinutes` are the only two quantities that move one way and keep
moving — a run with neither is refused as `no_terminus`), but every other rule
can be switched off. What follows is the end-of-cycle ladder in the order the
code tests it — **the order is the whole of the safety**: everything above a
rung is a statement about the machine, and filing a machine failure as the
agent's judgement (or the reverse) is a lie about who decided.

## The ladder

```mermaid
flowchart TB
    cyc(("cycle returns")) --> c{{"cancelled?<br/>(check ③ — before the exit test)"}}
    c -- yes --> STOP[["stopped<br/>a person or a rule they configured decided"]]
    c -- no --> x{{"exit code non-zero?<br/>CLI refused, rate-limit ladder<br/>exhausted, silence deadline…"}}
    x -- yes --> FAIL[["failed<br/>the MACHINE went wrong"]]
    x -- no --> g{{"a guard stops it?<br/>budget terminus · install ceiling"}}
    g -- yes --> guard[["ended with the guard's stop reason<br/>— or PARKED if it is the 5-hour window:<br/>paused, resume_at set, reconsidered not trusted"]]
    g -- no --> n{{"final text carries NEEDS_REVIEW<br/>or DONE? (cycleEnding)"}}
    n -- "NEEDS_REVIEW (wins if BOTH)" --> NR[["needs-review ⚠️<br/>the agent asks for it — the only rung<br/>about the TASK rather than the machine.<br/>reason = the cycle's own text, clipped"]]
    n -- "gave back every task,<br/>named no token" --> NR
    n -- "DONE alone" --> d{"continueAfterDone?"}
    d -- yes --> pushb["back in with donePushbackPrompt<br/>(never the continuation prompt —<br/>that produces a billed spin loop)"]
    d -- no --> sg{"Second Guessing on for this<br/>provider, and not yet spent?"}
    sg -- yes --> look[["one more cycle to look the work over —<br/>four checks, aimed at what reviews reject<br/>runs.second_guess written BEFORE the cycle opens —<br/>granted once per run, extends the cap by ≤1"]]
    sg -- no --> done[["completed ✅"]]
    n -- "neither token" --> cap{"iteration cap reached?"}
    cap -- no --> next(("next cycle"))
    cap -- yes --> done
```

## Why the order is load-bearing

| Position | Rule | What breaks if it moves |
|---|---|---|
| 1st | `cancelled` before everything | every deliberate stop gets filed as something else |
| 2nd | exit code before any judgement | a 429 or dropped socket becomes "the agent couldn't do it" and sends the operator to read the wrong log |
| 3rd | guards | a budget stop filed as the agent's wall |
| 4th | `needs-review` beats `completed` when both tokens appear | the agent contradicting itself would land in the green status that is never re-read |
| 5th | second guess sits **on the boundary where DONE would end**, below validator pushback | a grant that could recur is a run nothing ends; two cycles for one DONE is a look paid for twice |

## What every ending writes

```mermaid
flowchart LR
    e[["any ending"]] --> code["runs.ending_code —<br/>written by the branch that ended it.<br/>NULL means not recorded, and that is<br/>the load-bearing part"]
    e --> log["a sentence on the run's log —<br/>a status-only change reads like<br/>a cycle that stopped for no reason"]
    e --> wake["releaseDependents + promoteQueued<br/>in the same tick —<br/>the fleet moves on without a poll"]
    e -.->|"worth a notification?<br/>named constant + four-part filter"| notify["outbound notify —<br/>one park notifies too:<br/>it is the one only a person can end"]
```

Statuses an operator will see, in one line each:

- **`completed`** — green; the run says it is finished (or the cap ran out —
  before `needs-review` existed, almost every finished run was this).
- **`needs-review`** — warn-toned, reopenable, asks for somebody.
- **`failed`** — danger; the machine.
- **`stopped`** — a person pressed Stop, or a rule they configured.
- **`blocked`** — refused before the first cycle; nothing spent.
- **`paused`** — not an ending: parked, reconsidered by the sweeper, which
  asks the same questions the loop asks.
