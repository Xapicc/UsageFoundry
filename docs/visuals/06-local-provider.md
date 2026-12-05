# The local provider: runs on the operator's own machine

[← Process maps index](README.md) · Source: `docs/agent/local-provider.md` and its topic files, `src/lib/localProvider.ts`, `certifyingReview.ts`, `cycleInvocation.ts` (`buildPiArgs`, `PI_TOOLS`), `orchestrator.ts` (`PI_ADAPTER`), `landState.ts` (`certificationOf`), `reviewCoverage.ts`, `review.ts` (`fixRoundDiff`)

A local run is the third value of `runs.provider`: a model behind an
OpenAI-compatible API on a machine the operator runs, whose work cycles run in
**Pi inside a bubblewrap this app builds** — not in Claude Code, not in Codex.
Every rule here fails silently: a local run that broke one looks like one that
worked.

## Signing in, and starting a local run

```mermaid
flowchart LR
    S["Settings › Local model"] --> parse["parseLocalSignIn<br/>(baseUrl, token, model,<br/>context window)"]
    parse --> probe["probeLocalEndpoint —<br/>the sign-in IS a probe:<br/>GET {baseUrl}/v1/models,<br/>bounded wait"]
    probe --> served{"the model is on<br/>the server's list?"}
    served -- no --> refuse["refused at the door,<br/>by name"]
    served -- yes --> row[("LocalSignIn row<br/>model FROZEN here<br/>endpoint read per cycle")]
    row --> runs["local runs start like any run —<br/>the form, or a chat proposal<br/>on the same terms as the form"]
```

The queue knows local runs are a different machine: the queue walk holds a
**local cap** (`liveLocal >= localCap` blocks promotion with reason
`localCap`) — one local run works at a time unless the operator says otherwise
— and a local run still takes one of the install's ordinary slots as well.

## A local cycle is Pi, in a bubblewrap

```mermaid
flowchart TB
    admit["run admitted, provider: local"] --> cap["queue walk: local cap —<br/>one local run at a time by default"]
    cap --> adapter["PI_ADAPTER chosen once per cycle,<br/>exactly like claude / codex"]
    adapter --> args["buildPiArgs: the argv is<br/>bubblewrap, then Pi, then flags —<br/>· --tools per PI_TOOLS[mode],<br/>  never wider than Claude's mode was<br/>· mgvault tools declared direct, by pattern<br/>· the operator's Pi extensions load last,<br/>  only in a mode whose tools include bash<br/>· a FRESH config dir per cycle,<br/>  sticky, removed after"]
    args --> env["environment: a models.json of root's<br/>· the key and the board token are LITERALS<br/>  in root's files, never !command or ${VAR}<br/>· no Anthropic variable anywhere<br/>· no OTLP telemetry env — Pi and Codex<br/>  cycles both get none"]
    env --> run["the cycle runs:<br/>· waits 15 minutes for a byte<br/>· compacts against the window the<br/>  sign-in names, prompts given back word for word<br/>· a session resumes BY ITS FILE,<br/>  never by an id Pi could read as new"]
    run --> parse2["handlePiStreamLine reads Pi's OWN words<br/>for an ending — not its exit code"]
    parse2 --> meter[["outside every meter:<br/>no ~/.claude transcript, no cost —<br/>spend is UNKNOWN, not zero,<br/>and so is live telemetry"]]
```

Things a Claude operator will look for and not find: `--max-budget-usd` (there
is no price to bound), `--autocompact`-style flags, a `session_id` resume by
id, a subscription credential (it can never reach the local server), or a
managed sandbox (**no managed sandbox, no local run** — bubblewrap is the
whole of it). A kill does not reach commands the cycle started, so the server
kills what still carries the cycle's mark.

## The certification gate: a local branch cannot land unreviewed

The whole point of the local track's safety half: **a branch any local run
committed to does not land and is not delivered until a frontier model's review
of its tip says APPROVE** — including a Claude run merely *carrying* that
branch on (`localRunsOnBranch` asks by `repo_root` + `worktree_branch`, not by
walking `continues_run`).

```mermaid
flowchart TB
    ended["the run reaches its final status"] --> skip{"autoReviewSkip —<br/>completed or needs-review?<br/>its own worktree branch?<br/>a local model wrote on it?<br/>not landed · NOT a workflow member?"}
    skip -- any no --> none[["no automatic review —<br/>a review block, or the button,<br/>already decides"]]
    skip -- yes --> verify["verify command FIRST<br/>(checkBeforeReview → verifyBranchForReview,<br/>waits a busy slot up to 16 min)"]
    verify -- "ran and failed" --> cmdrow[["recordCheckRejection —<br/>a review ROW: verdict reject,<br/>cost 0, model null,<br/>checked_by = 'command'<br/>— certifies nothing, ever"]]
    verify -- "passed or could not run" --> review["frontier review<br/>(isFrontierReviewModel — never Haiku,<br/>never an unplaceable id; a local run's<br/>review gets the CLAUDE default model)"]
    review --> coverage{"changed lines the prompt<br/>left out went UNREAD?<br/>(readSpan / changedLines /<br/>unreadPaths, written to the row)"}
    coverage -- yes --> unreviewed[["unreadClause: the approval<br/>certifies NOTHING —<br/>badge: unreviewed"]]
    coverage -- no --> verdict{"## Verdict —<br/>exactly APPROVE ·<br/>REJECT · ESCALATE"}
    verdict -- APPROVE --> ok[["certified: the commit the<br/>reviewer was shown<br/>(head_sha), nothing after"]]
    verdict -- "APPROVE with caveats" --> none2[["not a verdict —<br/>certifies nothing"]]
    verdict -- ESCALATE --> esc[["the operator's decision:<br/>certifies nothing, starts nothing,<br/>Send back refuses it,<br/>a review block sets it aside<br/>unmarked, no fix round"]]

    ok --> gate["certificationOf gates every exit:<br/>Land · Deliver · the merge queue ·<br/>a workflow's merge block —<br/>certificationRefusal is appended<br/>AFTER landRefusal, and an auto-resolve<br/>batch buys no resolution for the branch"]
```

## The Send-back loop: rejection becomes work

```mermaid
sequenceDiagram
    actor Op as Operator
    participant Card as review card
    participant Auto as autoSendBack
    participant Fix as fix run<br/>(origin: review-fix)
    participant Chain as sendBackChain

    Note over Auto: after a rejection settles —<br/>from the Review press or the<br/>automatic review alike
    alt within localAutoFixRounds<br/>(null = all localFixRounds)
        Auto->>Fix: sends back by itself,<br/>log + task notes say "automatically"
    else past the automatic count
        Auto->>Op: the log says how many rounds<br/>a press still has
        Op->>Card: presses Send back
        Card->>Fix: same sendBack, same refusals
    end
    Note over Fix: carries the branch on (continueBranch,<br/>on-finish) on the SAME provider, model,<br/>agent and guards — never wider<br/>priority REVIEW_FIX_PRIORITY (10)<br/>origin_ref = the review
    Fix->>Fix: tasks of the chain reopen and link,<br/>each with a comment in the operator's name
    Fix-->>Card: ends → reviewed again,<br/>shown ONLY what it committed since<br/>the rejection it answers (fixRoundDiff /<br/>commitsSinceDiff) — but its approval<br/>still certifies the tip
```

The whole-branch read is kept wherever the shortcut would hide something: the
fix alone is shown only where the rejection was a frontier model's reading of
*every changed line* and no merge came in since. `localFixRounds` (0–5,
default 2) is the cap on **every** round a branch may have;
`localAutoFixRounds` (default null — the total) only says how many start
on their own. A signed-out local provider is refused at the press, not at the
fix run's first cycle.

## Where you read it

```mermaid
flowchart LR
    branches["Branches page —<br/>certificationReading badge per branch:<br/>local · approved / rejected / escalated /<br/>reviewing / not reviewed / review outdated /<br/>review failed / no verdict / tip unreadable"]
    runslist["Runs list —<br/>localReview column (the review's word about<br/>the commit it was shown — never 'outdated')<br/>+ fixChain grouping: each fix round drawn<br/>under the run its chain began with"]
    land["Land / Deliver / merge queue —<br/>the gate itself, in the gate's own words"]
    branches --> land
    runslist --> land
```

The one asymmetry to keep straight: **the runs list's `approved` is a review's
word; the branches page is where "Land would take this" is read.** The two
share one function family (`reviewOutcome` under `certificationReading`) so
they cannot contradict each other, but only the branches page asks git about
the tip.
