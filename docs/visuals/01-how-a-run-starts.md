# A run starts

[← Process maps index](README.md) · Source: `docs/agent/run-lifecycle/origin-queue-and-request-log.md`, `docs/agent/concurrency-and-ownership.md`, `docs/agent/isolation-and-landing/worktrees-and-branch-chains.md`

A run is never "just started" — it always came through one of six gates, and
the gate is **recorded** on `runs.origin` at creation, not deduced afterwards.

## The six gates

```mermaid
flowchart LR
    F["📝 Form<br/><code>POST /api/runs</code>"] --> CR
    C["💬 Chat<br/>a run card a person approved"] --> CR
    W["🔁 Workflow<br/>press of Run on a saved graph"] --> CR
    S["⏰ Schedule<br/>fires with nobody present"] --> CR
    B["🤖 Orchestrator block<br/>a model's emit_runs decision"] --> CR
    R["📨 Send back<br/>a rejected review of a local<br/>model's branch"] --> CR
    CR["createRun(input)<br/><b>origin is a required field</b><br/>origin_ref names the record that authorised it"]
    CR --> DB[("runs row<br/>status: queued")]
```

- **`form`** — a person typed it into the run form.
- **`chat`** — exactly the one run a chat's run card became. (Approving a
  card that *starts a saved workflow* is `workflow`, not `chat`.)
- **`workflow`** — a press of Run, by a person or by a schedule firing; the
  run's link back to its press is read off `workflow_instance_runs`.
- **`schedule`** — members of a scheduled instance read `schedule`, even if a
  block inside it emitted them.
- **`orchestrator-block`** — a model decided moments ago, even inside a
  *scheduled* instance.
- **`review-fix`** — a Send back on a rejected review of a local model's
  branch; `origin_ref` is the review, and `sendBackChain` reads the column to
  count a branch's fix rounds. The whole loop it belongs to is in
  [the local provider](06-local-provider.md).

Three of the six start an agent with nobody at the keyboard — that is what
the column exists for. `reopenRun` deliberately writes **no** origin: it
creates nothing, so it stamps `reopened_at` instead.

## Queued: what the queue considers

```mermaid
flowchart TB
    Q[("queued runs")] --> order["queueOrder — the one definition:<br/>1. priority (higher first, clamped ±100)<br/>2. created_at<br/>3. rowid (write order)"]
    order --> pick["selectPromotable / promoteQueued"]
    pick --> cap{"maxConcurrentRuns<br/>free?"}
    cap -- no --> wait(("stays queued"))
    cap -- yes --> claim{"folder claim:<br/>one writing run per folder subtree,<br/>unless isolated"}
    claim -- overlapped --> wait
    claim -- free --> ceiling{"install ceiling:<br/>daily spend · window percentage<br/>· new-work hold?"}
    ceiling -- refused --> wait
    ceiling -- admits --> go["promote → startRun"]
```

Review-fix rounds enter at `REVIEW_FIX_PRIORITY` (10), written inside
`createRun`'s own transaction so no promotion can read 0 first.

## Promotion → first work cycle

```mermaid
flowchart TB
    go["promoted"] --> tok["mint the per-run token<br/>(lives as long as the loop, revoked outright)"]
    tok --> claim["claim every task the run was started from<br/>— at start, not at first tool call"]
    claim --> iso{"resolveIsolation:<br/>does this repo get a worktree?"}
    iso -- yes --> wt["ensureWorktree<br/>committed work only · branch chain base<br/>merge target recorded, never assumed"]
    iso -- no --> shared["shared checkout<br/>folder claim holds the exclusivity"]
    wt --> seg["per-<i>segment</i> setup (once):<br/>githubTokenFor · vault pointer (holdout arm)<br/>task bytes bounded, notices ready"]
    shared --> seg
    seg --> c1(("work cycle 1<br/>see: one work cycle"))
    go -.->|"refused before cycle 1,<br/>nothing spent"| blocked[["blocked"]]
```

Key facts that are easy to get wrong:

- **A run's task links must be written before it can be promoted** — the one
  ordering here whose violation is silent.
- **A worktree contains committed work only**; uncommitted agent work goes
  onto its own branch.
- **A slot outlives the run** that worked in it, so anything read from a slot
  proves the slot still holds that run's branch first.
- **`blocked` is a real ending**: refused before the first cycle, with nothing
  spent — not `failed` (the machine went wrong) and not `needs-review` (the
  agent judged).
