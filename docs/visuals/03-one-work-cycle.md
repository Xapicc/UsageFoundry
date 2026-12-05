# One work cycle, top to bottom

[← Process maps index](README.md) · Source: `docs/agent/run-lifecycle.md` and topic files, `docs/agent/budgets-and-guards/enforcement-modes.md`, `src/lib/orchestrator.ts`

The UI calls this unit a **work cycle**; the code and the database call it an
**iteration**. One pass of the loop below = one CLI child = one billed turn.

## The loop body

```mermaid
flowchart TB
    top(("top of pass")) --> cancel1{{"cancelled? — check ①"}}
    cancel1 -- yes --> stop[["stopped"]]
    cancel1 -- no --> guards["guards read (evaluateBudget):<br/>iterations · duration · run spend ·<br/>window fractions · install ceiling<br/>— mode: between-cycles (default) reads<br/>them only here; live also reads on a ticker<br/>and can interrupt the child mid-flight"]
    guards -- "5-hour window" --> park5[["paused, resume_at set<br/>— the one guard that can be waited out"]]
    guards -- "stack wait" --> parkS[["paused: asked a question<br/>only a person can end it"]]
    guards -- "refused" --> backoff["backs off — its own ladder,<br/>refusal allowance is its own count"]
    guards -- admits --> prompt["build the prompt (nextPrompt)"]

    prompt --> cancel2{{"cancelled? — check ②<br/>no await between here and runIteration"}}
    cancel2 -- yes --> refund["refund: iterations −1,<br/>hand back the resume, then applyInterrupt"] --> stop
    cancel2 -- no --> spawn["spawn ONE CLI child — the choice<br/>is made once per cycle:<br/>claude · codex · local (pi)"]

    spawn --> stream["read stdout line by line:<br/>· session_id recorded the moment the stream names it<br/>· an unreadable line costs that line alone<br/>· background sub-agents extend the silence deadline<br/>· silence deadline, not wall clock, bounds the wait"]
    stream --> cancel3{{"cancelled? — check ③,<br/>BEFORE the exit-code test"}}
    cancel3 -- yes --> stop
    cancel3 -- no --> exit["exit-code test:<br/>non-zero → failed (the machine went wrong)"]
    exit --> stamp["stampCycleCommits — right after the<br/>child is gone, before anything reads<br/>the tip: the stamp changes SHAs"]
    stamp --> verdict["verdict boundary:<br/>wait for in-flight task validations<br/>(not older than this segment)"]
    verdict --> ladder{"ending ladder —<br/>see: where a run ends"}
    ladder -- "another cycle" --> inc["iteration += 1<br/>next cycle resumes the session<br/>(--resume restores NONE of the three<br/>flags that ride every argv)"] --> top
```

## What a cycle's prompt carries (in rank order)

```mermaid
flowchart TB
    subgraph fresh["cycle 1 (no session yet)"]
        f1["task text (bounded in bytes at createRun)"]
        f2["project note facts (both arms, inline)"]
        f3["vault pointer block — half of runs, holdout"]
        f4["appended notices: worktree does not isolate X ·<br/>delegate · a browser is already here · $TMPDIR literal"]
        f5["COMPLETION_NOTICE — says DONE ends the run<br/>(withheld at maxIterations = 1 / continueAfterDone)"]
        f6["NEEDS_REVIEW_NOTICE — the wall contract,<br/>on every prompt but the operator's own"]
    end
    subgraph resumed["resumed cycle (nextPrompt ranks these)"]
        r1["operator's follow-up — VERBATIM, top rank"]
        r2["validator's pushback — names what is missing"]
        r3["second-guess look — once per run"]
        r4["done pushback (continueAfterDone)"]
        r5["continuation prompt — names DONE again"]
    end
```

## Three flags, three checks, one contract

On a **local** run the spawn differs in kind, not just in argv: the child is
Pi inside bubblewrap (`PI_ADAPTER`, chosen once per cycle exactly like the
others), it carries **no OTLP telemetry env** — Codex cycles get none too —
a session resumes **by its file**, never by an id, its ending is read from
Pi's own words rather than an exit code, and its spend is **unknown, not
zero**, keeping it out of every meter. The full picture is in
[the local provider](06-local-provider.md).

Things in this file that fail **silently** if reordered:

| Rule | Why the order is load-bearing |
|---|---|
| Cancel check ② sits *below* the iteration increment and the clears | so a stop during the spawn refunds the cycle instead of billing it |
| Cancel check ③ sits *before* the exit-code test | a SIGTERM'd child closes with a null code that reads as `-1`; testing the code first files every deliberate stop as `failed` |
| `stampCycleCommits` runs before anything reads the tip | the stamp changes SHAs; reviews and `squashBase` read one |
| The three flags ride **every** cycle's argv, not just the first | `--resume` restores none of them |
| `--max-budget-usd` is the *smaller* of two figures | the CLI's bound and the row's bound are the same decision, made twice on purpose |
