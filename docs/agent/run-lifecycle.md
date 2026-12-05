# A run's life: origin, parking, refusals, prompts, endings

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing src/lib/orchestrator.ts, fleet.ts, requestLog.ts,
> notify.ts, stackRequests.ts.**

This file is an index. Each line below is the lead claim of one paragraph, and the paragraph itself is in the topic file its heading links to. A paragraph that only goes on with the rule above it (its figures, its limits, the tests that pin it) has no line of its own.

## [Origin, queue order and the request log](run-lifecycle/origin-queue-and-request-log.md)

- A run records the gate it came through, and a pick-up is not that gate.
- `runs.origin` has been rewritten exactly once, and `migrate()` in `db.ts` is the only place that does it.
- What the queue is allowed to consider besides age.
- Every mutating request leaves a line, and the line is a shape rather than a dump.
- Review fix rounds are created at `REVIEW_FIX_PRIORITY` (10), through `CreateRunInput.priority`.

## [The fleet stop, the new-work hold and set-aside](run-lifecycle/fleet-stop-hold-and-set-aside.md)

- There is one install-wide stop, one install-wide hold, and neither is a new way for a run to end.
- The hold is a settings row of its own, and nine separate call sites read it.
- The sheet's spending field is left off the wire when it is blank, because `null` there is an answer, not an absence.
- An orchestrator block's deciding turn is held at its claim, not refused at its emission.
- A review block is held at its claim and at each review's door, and a merge block only at its conflict resolution.
- A control that acts on a set needs a per-run way to say no, and `runs.set_aside_at` is it.
- A refused run is still in the restart notice's count, so the answer to a press is drawn beside the button, never in place of it.

## [Parking, refusals and the rate-limit ladder](run-lifecycle/parking-and-refusals.md)

- A run parks on two triggers, and only one of them needs configuring.
- The refusal allowance is its own count, and only a refusal spends it.
- The run page names which trigger parked the run, off the event that parked it.
- …and says when it is no longer waiting for the window but for its folder.
- A refused run backs off; it does not trust the window boundary.
- …and every run's answer is spread, because every input to it is shared.
- A `<synthetic>` turn is not by itself a refusal — the cycle's own outcome decides.
- A refusal has three answers, not two, and the third one is not a park.
- …and a rate limit is a transient failure that is not the same transient failure, so it has its own ladder and its own ending.
- A paused run is reconsidered, not trusted.

## [What a Codex cycle is told before its prompt](run-lifecycle/codex-instructions.md)

- A Codex cycle reads the same standing instructions a Claude cycle does, through the two files Codex looks for.
- The generated file is this app's whatever it holds, and it is rewritten or removed before every Codex cycle.

## [A Codex run's wall and content refusals](run-lifecycle/codex-refusals.md)

- A Codex run's wall is read in Codex's words and waited out to Codex's reset.
- A content refusal is its own ending, with what to change in it.
- A notice on a turn that went on to complete is not a refusal.

## [Waiting for a stack](run-lifecycle/waiting-for-stack.md)

- A run has a third answer to a missing tool, and it is a question rather than an install.
- The park is read off the record at the cycle boundary, below the machine's rungs and above the task's.
- The cycle that asked is refunded, and the refund is bounded.
- It is a park in every column `paused` writes except `resume_at`.
- It survives every boot, and the boot is what releases it.
- The release is one pure decision, and it agrees with the tool about what is installed.
- What the resumed run is told travels in `follow_up`, and the grant needs nothing.
- An attachment means exactly "between asking and being answered".
- It notifies, because only a person ends it.
- Two things are deliberately thin.

## [Reopening and pick-ups](run-lifecycle/reopen-and-resume.md)

- Reopening a finished run is an operator decision, not a resume.
- A reopened run carries one message, resolved at the door and consumed at the spawn.
- A run that asked for a person is picked up by name, never in bulk, and is told what to check first.
- A cycle the container killed is told so, above the branch that reads a stale column.
- A restart on top of existing work says so in the prompt.

## [Resumed sessions](run-lifecycle/resumed-sessions.md)

- Whether a run can be continued is decided by `session_id`, so it is recorded the moment the stream names it — not when the cycle returns.
- A resume that comes back under a different id is logged, never treated as a failure.
- The first cycle of a resumed segment is the one that can fail without doing anything.
- A session whose transcript is gone is restarted before the cycle, not discovered by failing one.
- A cycle the CLI refused to start is not a refused resume, and its stderr sentence is the stop reason.
- A startup failure the CLI writes as a `result` is told by `startup_failure_reason`, and the session id on that result is not the run's.
- A `result` that says `is_error: true` keeps its sentence in `IterationResult.errorText`, which is not `apiError`.
- A refused resume's sentence is in `errors`, not `result`, and is quoted after the hand command, never in place of it.
- The frames a resumed deferred call writes around its `result` are dropped by name, and only the measured ones.
- A refused resume of a transcript that is there says the session cannot be resumed, and nothing restarts it (decision 2026-11-09, board task `c3129484`).

## [How a run ends: the terminus, cancellation, DONE and needs-review](run-lifecycle/endings.md)

- The UI says "work cycle", the code says "iteration".
- Every budget rule can be switched off, but the loop must always have a monotone terminus.
- `cancelled` is checked three times per cycle, and all three matter.
- The first cycle is told how the run ends, and it is told in generated text.
- There is a fourth ending, the agent asks for it, and it is the only rung of the ladder that is about the task rather than the machine.
- The sentinel is taught on every prompt but the operator's own, and it is not gated on `endsOnDone`.
- `continueAfterDone` sends the agent back in after `DONE`, with a different prompt.
- Second Guessing buys a run exactly one more work cycle to look its own work over, and it is off unless the operator turned it on for that run's provider.
- It is once per run, and the row is what knows: `runs.second_guess` is written before the cycle it pays for opens.
- Spending the look is a separate fact from granting it, and it happens when a cycle carries the prompt, not when one opens.
- Below every verdict and stop, and skipped under `continueAfterDone`, because neither is a claim about work being finished.
- It extends the cycle cap by at most one, and extends nothing else; every other guard still reads at the top of the next pass.
- The needs-review rung also takes a cycle that named no token after the run gave back everything it was started for.

## [A verdict at the cycle boundary, and what it buys](run-lifecycle/verdicts-at-the-boundary.md)

- A cycle boundary can now be held open by a verdict, and where that test sits in the ending ladder is the whole of its safety.
- An operator's Stop also reaches the validation, and the task it leaves is claimed by the stopped run.
- The cycle a verdict buys carries the evidence, not a scolding, and `nextPrompt` ranks it above both standing prompts and below the operator's own words.

## [How a run ended, as a code: `runs.ending_code`](run-lifecycle/ending-code.md)

- `runs.ending_code` says how a run ended, and the branch that ended it writes it.
- Null means not recorded, and that is the load-bearing part.
- It is the field a count of finished runs reads, and `reported_done` was deliberately not repaired.

## [The prior-read pointer and its holdout](run-lifecycle/prior-read-pointer.md)

- The pointer ended on 2026-11-10: no run is sent the block or dealt an arm any more, and everything below describes the experiment as it ran.
- A run's first prompt named the files earlier runs on its repository opened most, on half of all runs, as a fact rather than an instruction.
- Its slot is the last orientation before the task, on the session-less branch only.
- The list is one object per repository, taken once, and no pointer's reads are in it (2026-10-31).
- It is resolved once per segment, synchronously, beside `githubTokenFor` and after `ensureWorktree`.
- Who is never considered, so is in neither arm.
- The arm is `inHoldout(id)` of the run's own id, or of its chain, and `inHoldout` must never change.
- Every session-less cycle the pointer considered records `priorReads: { arm, paths, files, basis, treatment }` on its `iteration` event, in both arms.
- The holdout is read back from the export tables, as three questions that share no figure (2026-11-08).
- The plan's primary, interference check and two looks are computed beside those, by `holdoutInference.ts` (2026-11-08).
- There is no setting.

## [The vault pointer and its holdout](run-lifecycle/vault-pointer.md)

- A run's first prompt names the vault notes that bear on its task, on half of all runs, and for most runs there are none.
- The vault's search proposes and a model decides, because search alone names the wrong notes.
- The judge's prompt is the strict one, and it was chosen by measurement.
- The query writer is told what the vault holds by the vault's own tags, and by nothing else.
- What reaches the run is a pointer, never a note.
- Since 2026-10-31 each pick says how fresh and how settled it is, and the block says to trust what the run observes — a change to the pointer arm's treatment.
- Its slot is ahead of the prior-read pointer, on the session-less branch only.
- Since 2026-11-09 a run is also named its repository's project note, in both arms, ahead of both pointer blocks.
- Later the same day the note stopped being named whole: the facts in it that bear on the task reach the run, inline.
- It is resolved once per segment, before the loop, and only for a segment that opens a conversation.
- Who is never considered, so is in neither arm.
- Both children run as the agents' uid, and neither is a fifth kind of agent child.
- The search is spawned with no credential and almost nothing else, and the gate gets its credentials the way a judge does.
- Its cost is priced by this app, recorded on the run, and kept out of `runs.spent_usd`.
- The arm is `vaultPointerHoldout(runId)`, and it must never change.

## [A cycle's CLI, its argv and `runs.provider`](run-lifecycle/cycle-argv-and-notices.md)

- Three flags ride *every* cycle's argv, not the opening one, and `--resume` restores none of them.
- `--max-budget-usd` rides a Claude cycle's argv as the smaller of two figures, and the figure is the row's as well as the CLI's.
- Which CLI a cycle is, what argv it gets and how its stdout is read are one choice, made once per cycle.
- A line of a cycle's stdout that cannot be read costs that line alone, and the run's log says so.
- `runs.provider` records which CLI a run was admitted as, and `null` on it is a third answer rather than a default.
- A run's task is bounded at `createRun`, in bytes, because every cycle that opens a conversation hands it to the CLI as one argument.

## [The notices appended to a cycle's prompt](run-lifecycle/appended-notices.md)

- An isolated run is told what its worktree does not isolate.
- A run is told to delegate, and the instruction has a floor in it.
- A run is told a browser is already here, because the command it reaches for from memory is the one thing that does not work.
- A run is told the literal value of `$TMPDIR`, because Bash expands it and `Read` does not.
- Every run is handed a reserved port range, because the self-hosting notice's kill recipe is a run-to-run kill path against a sibling's port.

## [What a Codex cycle's argv carries](run-lifecycle/codex-cycle-argv.md)

- A Codex cycle is handed the run's write set in the shape Codex's sandbox can build, and none of Claude Code's sandbox preparation.
- A Codex cycle's commands are offline unless the operator opened the network, and only `acceptEdits` can be opened.
- A Codex cycle's reasoning effort is its own install-wide setting, on its own scale.

## [What a work cycle does with background tasks](run-lifecycle/background-work.md)

- In `-p` mode the CLI keeps its process alive after the agent ends its turn for as long as a background sub-agent is running, and kills the lot when its own ceiling passes — so the ceiling is set per cycle, and it is a guard rather than a tuning knob.
- Which guards bind while the CLI sits idle waiting, under `between-cycles`, and which do not — measured where the table says so, otherwise read from code.
- While a background sub-agent is running, the silence deadline is the larger of the configured one and the default 120 minutes, because a sub-agent inside one tool call prints nothing and a deadline set for the main thread cannot tell that from a hang.
- When a cycle ends with background tasks the CLI stopped, the next cycle's prompt says so, names them, and gives their output files.
- When a cycle settles, whatever its CLI left running in the cycle's process group is ended first, and only then are the folder and slot handed on.
- What this does not do.

## [Outbound notifications](run-lifecycle/notifications.md)

- A run ending can leave the machine, and where that sink attaches is the whole of its data-minimisation argument.
- What is worth a notification is its own named constant and its own four-part filter, and every part of it is a decision about noise.
- One park notifies, and it is the one only a person can end.
- A workflow stopped at a gate notifies too, through a function that is not the run-event sink, and it carries the same six fields.

## [`--autocompact` is not emitted, and compaction notices](run-lifecycle/autocompact-and-compaction.md)

- `--autocompact` is not emitted, and nothing replaced it: a cycle's context is bounded only by the model's window.
- What the removal gave up is measured, and it is the strongest measurement in this repository.
- Whether to restore the flag is an open decision, not a settled one.
- When a compaction happens the run says what it took, and it says it from the vendor's table rather than from anything measured here.

## [Context samples and the tick's cadence](run-lifecycle/context-samples.md)

- The tick's reading is written down, and nothing acts on it.
- When the number last moved and when it was last looked at are two facts, and the panel needs both.
- The read's cadence came off the budget's.
- A Codex run's samples come off its session rollout, on the same basis, and are drawn against its window.

## [A cycle's commits are stamped with the run's trailers](isolation-and-landing/commit-trailers.md)

- `stampCycleCommits` runs right after the child is gone and before anything reads the branch's tip, because the stamp changes SHAs; it never fails the run and says in the run's log when it did nothing.
