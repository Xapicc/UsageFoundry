# Budgets, guards and concurrency caps

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing src/lib/budget.ts, installBudget.ts, and every guard site in orchestrator.ts.**

This file is an index. Each line below is the lead claim of one paragraph, and the paragraph itself is in the topic file its heading links to.

## [Enforcement modes and what bounds one cycle](budgets-and-guards/enforcement-modes.md)

- How guards are enforced is the operator's choice, and none of the three modes is a hard cap.
- `between-cycles` (the default) reads the guards only before each iteration.
- `live` also reads them on a global ticker (`liveGuardTick`, `settings.liveGuardIntervalSeconds`, floor 15s) while a child is in flight, and interrupts it.
- `live-resume` is `live`, except the 5-hour window parks the run instead of ending it.
- `LIVE_ENFORCEABLE_CODES` is the whitelist.
- Every one of those three bounds is a bound on a count of cycles, so the run's own spending limit is enforced somewhere else as well — inside the CLI.
- `run_cost`/`run_tokens` are live only because telemetry makes them live — this is the one place OTLP feeds a budget decision.
- A guard whose input is optional is not a guard, so the input stops being optional.
- A Codex run's `run_tokens` is live off its session rollout, and its `run_cost` is never live because there is no cost.

## [A cycle's silence deadline, the refund when a pause cuts it and the wait on background sub-agents](budgets-and-guards/silence-refunds-and-background-waits.md)

- All three of those modes bound what a cycle may *spend*, and none of them bounds a cycle that spends nothing — so a work cycle also has a deadline, and the deadline is silence rather than wall clock.
- A cycle cut short by a pause is refunded to the counter.
- A cycle the CLI refused for a deferred call whose server is gone is refunded, but only on the CLI's own word and a zero everywhere else.
- A cycle the CLI refused to start is refunded on the same terms, from the figures it reports where it reports any and from an empty stdout where it does not.
- A resume the CLI refuses before its first turn with its transcript still on disk is refunded too, on the result-shaped arm's figures and only for a cycle spawned with `--resume`.
- A cycle that is only waiting on its background sub-agents is bound by three of these guards and not by the rest, and the duration limit is the one the CLI's wait ceiling has to carry (`run-lifecycle/background-work.md`).

## [Concurrency caps and the install's rolling limit](budgets-and-guards/concurrency-and-install-ceiling.md)

- Concurrency multiplies overshoot — `maxRunCostUSD` is per run, so N runs at $5 is a $25 worst case — and `maxConcurrentRuns` bounds N.
- The concurrency cap is a bound on the host, so it ships as a number and it covers every kind of `claude` child.
- A local run needs a slot under two caps, and the second is about another machine.
- And a cap on N still bounds nothing about the total, so there is one limit that is about the install rather than about a spender.
- A limit handed to a child bounds a turn only while nothing buys the turn again under a fresh one.

## [Assists under the install's rolling limit](budgets-and-guards/assists-under-the-install-limit.md)

- `installSpend` reads a fifth place, and the reason it did not before stopped being true.
- Counting a spender and refusing it are two halves, and the install limit had only the first for assists.
- The door is read once, so what an admitted child spends has to be bounded on the child, and **every conflict resolution now carries `resolutionBudgetUSD` as `--max-budget-usd`**: $20 by default …

## [Termini, waiting out a window and the duration cap](budgets-and-guards/termini-and-waiting.md)

- A run's provider changes nothing about the terminus rule and everything about the sentence.
- Only the 5-hour window can be waited out.
- `maxDurationMinutes` caps the minutes a run *worked*, not the wall clock since it started — and it is still a terminus.
- Three rules follow from the column rather than from the arithmetic, and each fails silently.
- One guard can now be extended, by a bounded count, and nothing else about the terminus rule moves.
- A number a person typed that is not a number is refused where there is somebody to tell, and "off" is only `null`, `""`, `0` and absent.

## [The install's ceiling on Claude's own windows](budgets-and-guards/install-window-limit.md)

- One install stops spending Claude usage once a window reaches the percentage the operator typed.
- It is Claude's windows and no others, and nothing below `installBudget.ts` can enforce that.
- The verdict is pure and the reading is not.
- There is no reading of this limit in `installBudget.ts`, and that is the shape rather than an omission: every door fetches the reading and asks `installWindowDoorRefusal`.
- It takes the per-run fraction guards' treatment in both directions, and an unreadable window is held behind the one that was read.
- A run parked on the 5-hour limit waits for it, and the sweeper asks what the loop asks: `sweepPaused` reads the limit beside `evaluateBudget` and feeds `installWindowParkForRun`'s verdict into the same question `planPausedRun` asks, so a `live-resume` run no longer flips to `queued` and parks again at its next pre-cycle guard.
- A value above 100% is refused where there is somebody to tell, and the normalizer stays lenient.
- The run loop asks it, and asks it by provider.
- Each enforcement mode does what the per-run guard does.
- A run ended on either says which limit it was.
- Four doors ask it to create or assist, and each asks for Claude: the run form, the chat's approval click and `startWorkflow` per block — each off a reading it fetched before its `await`-free call, and each asking by the provider of the thing it creates, **except that an orchestrator block is judged as Claude whatever its provider says** because its deciding turn is a Claude child — and the assists through `windowRefusal`, which asks unconditionally, answers `null` to a window it cannot read and keeps the 100% floor for whichever window the operator set no limit for. `createRun` cannot ask, and a refusal at the click leaves every card `pending`.
- A review block is not asked at the press, and this limit makes that gap much likelier: `plansARun` plans `review` blocks for nothing, so `startReview` refuses it later and `driveReviewItem` sets it `set-aside`, uncertified.
- And the ways a run gets made that deliberately do not ask: the later creators of workflow members, the dreaming pass, a chat turn's mid-flight re-check, and a graph's `review` block at its press, each bounded one step later. The three put-back doors are no longer among them for this limit — they ask it per run through `installWindowReopenRefusal`, off the reading the route already fetched — but they still ask neither dollar limit, which is a separate question.
- The two Settings fields sit beside the install's dollar limit, in `GuardsSection`'s *Spending limits* group, and every refusal sentence names that path.

## [The doors that ask `windowGuardRefusal`, and the ones that do not](budgets-and-guards/window-guard-doors.md)

- Six doors ask `windowGuardRefusal`, and every other way a run is made or put back does not.
- A workflow's press of Run (`POST /api/workflows/[id]/run`, and a schedule's fire, through `startWorkflow`) is the sixth, and asks of every block the graph can create.
- The later creators of workflow members do not ask, on purpose, and record instead.
- A door that asks the install's ceiling on Claude's windows asks it beside these, and not instead of them; the two lists have to move together.
