# Process maps — how the foundry actually works

[← Back to the documentation index](../README.md)

Diagrams of the paths through this app, drawn from `docs/agent/` and the
source. Each file is one journey; the big picture first, then the details.

- **[A run starts](01-how-a-run-starts.md)** — the six gates a run can come
  through, what `createRun` writes, what the queue considers, and what happens
  between promotion and the first work cycle.
- **[The orchestrator chat: what happens before it proposes](02-orchestrator-chat.md)** —
  a chat turn, the MCP tools the model reads with, what freezing a proposal's
  guards means, and what a press of Approve actually starts.
- **[One work cycle, top to bottom](03-one-work-cycle.md)** — the loop body:
  guards, the three cancellation checks, prompt assembly, the spawn, the
  stream, the stamp, and the verdict boundary.
- **[How a task gets closed](04-how-a-task-gets-closed.md)** — the four
  statuses, what a claim is, `complete_task` with and without validation, the
  judge, and every way a check falls.
- **[Where a run ends](05-where-a-run-ends.md)** — the ending ladder in order,
  and why the order is the safety.
- **[The local provider](06-local-provider.md)** — the third `runs.provider`:
  a model on the operator's own machine, a Pi cycle inside bubblewrap, no
  meters, and the certification gate that keeps a local branch from landing
  unreviewed — plus the Send-back loop that turns a rejection into work.

## The whole foundry in one picture

```mermaid
flowchart TB
    subgraph gates["Gates (runs.origin)"]
        form["Form<br/>POST /api/runs"]
        chat["Chat run card<br/>approved by a person"]
        wf["Workflow<br/>press of Run"]
        sched["Schedule<br/>fires unattended"]
        blk["Orchestrator block<br/>emit_runs"]
        fix["Send back<br/>rejected review of a<br/>local branch (review-fix)"]
    end

    gates --> create["createRun<br/>origin + origin_ref recorded<br/>task links written in the same tx"]
    create --> queue[("queued<br/>priority, then created_at, then rowid")]

    hold["install-wide hold<br/>new-work hold<br/>set-aside"] -.-> queue
    queue -->|"promoteQueued: concurrency cap,<br/>folder claim, install ceiling"| start["startRun<br/>isolated? worktree + branch<br/>run token minted<br/>tasks claimed"]
    start -.->|"refused before cycle 1"| blocked[["blocked<br/>nothing spent"]]
    start --> loop

    subgraph loop["The run loop — one pass per work cycle"]
        guards["guards<br/>(between-cycles / live / live-resume)"]
        spawn["spawn one CLI child<br/>claude · codex · local (Pi<br/>in bubblewrap, no meters)"]
        guards --> spawn
        spawn --> stream["stream, record session_id,<br/>stamp cycle commits"]
        stream --> ladder{"ending ladder"}
        ladder -->|"keep going"| guards
    end

    loop -->|"parks"| parked[["paused<br/>5-hour window · stack wait<br/>reconsidered, never trusted"]]
    parked -->|"sweepPaused asks again"| queue

    loop -->|"ends"| fin[["ending_code written<br/>stopped · failed · completed<br/>needs-review · blocked …"]]
    fin --> rel["releaseDependents<br/>promoteQueued — same tick"]
    rel --> queue

    subgraph board["Taskboard — a brief, never a run"]
        tasks[("open → claimed → done / dropped")]
    end
    tasks -.->|"run started from tasks<br/>claims them at start"| start
    loop -.->|"complete_task / release_task<br/>via per-run token"| tasks
```

> **Reading the diagrams:** every box that looks like a decision is one whose
> failure mode is silent in this codebase — nothing throws, the page looks
> right. The prose under each diagram names the source doc that carries the
> rule, if you want the *why*.
