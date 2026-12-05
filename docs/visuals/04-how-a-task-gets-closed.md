# How a task gets closed

[← Process maps index](README.md) · Source: `docs/agent/taskboard.md` and its topic files, `src/lib/tasks.ts`, `src/lib/validation.ts`

**A task is not a run.** A board row claims no folder, consumes no concurrency
slot, spawns nothing, and no guard, budget or sweep reads it. It holds a
*brief* — the text a future agent is handed when somebody decides the work is
worth doing — plus three nullable run ids that are records, not handles.

## The four statuses and who may move them

```mermaid
stateDiagram-v2
    [*] --> open: filed by operator / chat / block / run
    open --> claimed: a run claims it at start,<br/>or the operator claims it
    claimed --> done: the work happened
    claimed --> open: re-opened (clears both run columns)
    claimed --> dropped: decided against
    open --> dropped: decided against
    done --> [*]
    dropped --> [*]
```

- The transition rule is **one pure function** (`taskTransitionRefusal`) and
  it is the whole of the board's authority model. Exactly one writer of
  `status` exists (`updateTask`), and it asks that function before writing.
- **A model actor (`chat`, `block`) may put work on the board and never take
  it off.** A run may close/claim only its own tasks.
- `claimed` is a **record of who holds a task** — not a lock, no clock, and
  nothing on this path may acquire one.
- `operator-only` is a **flag, not a fifth status**: a model may move work
  *into* the operator's lane, never out of it.
- `done` and `dropped` are two words on purpose: "what did this install get
  done" must not include everything abandoned.
- Nothing on the board expires; comments are append-only and move nothing
  (not even `updated_at`).

## What happens when a run says it finished

```mermaid
flowchart TB
    started["run started from tasks"] --> auto["claims every one of them<br/>at run START, not first tool call<br/>(links written before promotion — silent failure otherwise)"]
    auto --> works["work cycles reach the board via MCP,<br/>authorised by the per-run token:<br/>list_my_tasks · get_my_task ·<br/>complete_task · release_task · comment_on_task<br/>(taskboardForRuns — off by default)"]
    works --> says["run calls complete_task(taskId)"]
    says --> v{"validation on?"}

    v -- "off (default)" --> close1["immediate close:<br/>updateTask, actor = the run,<br/>taskTransitionRefusal still decides"]

    v -- "on" --> claim["the call becomes a CLAIM,<br/>not a close"]
    claim --> q{"another check of this run<br/>in flight or starting?"}
    q -- yes --> qrow[("validation_queue row<br/>waits its turn, re-meets the door later")]
    q -- no --> spawn["validator child (assist slot —<br/>the only child started without being asked)"]
    spawn --> judge["judge sees: the task's title + brief,<br/>the BRANCH diff, uncommitted work<br/>named as NOT delivered,<br/>server-found history evidence (UF-Task trailer)<br/>— never told that a run claims to be finished"]
    judge --> verdict{"verdict"}
    verdict -- finished --> close2["close via updateTask,<br/>actor = the run"]
    verdict -- unjudgeable --> close2
    verdict -- "not-finished" --> push["pushback cycle naming every task found,<br/>ONE grant, capped by maxValidationCycles —<br/>extends the cycle cap by at most one, nothing else"]
    push --> works
```

## Every way a check can fail — the task closes anyway

Validation is a **weak verifier**; failing to get an answer is never a way to
strand a task:

| Failure | What happens |
|---|---|
| feature off / no branch of its own | closes unchecked |
| no assist slot free | closes unchecked (a memory limit must not become stranded work) |
| diff unreadable / child crashed, timed out, spawn threw | closes via the assist's `after` |
| server restarted mid-check | `closeStrandedValidations` / `closeQueuedValidations` on boot |
| reply won't parse / `unjudgeable` | closes |
| **operator's Stop** | the **one** ending that closes nothing — the task stays claimed by the stopped run; a person decided |
| task moved by the operator meanwhile | the operator's decision outranks the verdict |

And the close authority never changes: validation can only ever **delay** a
close the run could have made, never create one it could not. A repeated
`complete_task` returns the reading already in flight instead of starting a
second close.

## The other exit: giving a task back

```mermaid
flowchart LR
    r["run cannot finish a task"] --> rel["release_task<br/>(move + reason commit together<br/>or not at all)"]
    rel --> back[["task back to open"]]
    rel --> all{"EVERY task the run was<br/>started for given back?"}
    all -- yes --> nr[["run ends needs-review<br/>at a cycle that names no token"]]
```
