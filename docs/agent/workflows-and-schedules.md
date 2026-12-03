# Workflows, orchestrator blocks, merge blocks and schedules

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing src/lib/workflows.ts, schedules.ts, canvasGraph.ts.**

The paragraphs themselves live in `docs/agent/workflows-and-schedules/`, one topic file per heading below. Find the rule by its lead claim and open the file its heading links to. A paragraph that only goes on with the rule above it (its figures, its limits, the tests that pin it) has no line of its own.

## [Workflow nodes and instantiation](workflows-and-schedules/nodes-and-instantiation.md)

- A workflow is the third thing here that is form input, and it is not the fourth route to `--permission-mode`.
- A workflow is instantiated in topological order, in one synchronous pass, all or nothing.
- One saved graph may run against more than one folder, and every folder it may work in is one a person saved on it.
- Two presses of one workflow run at the same time only when they share no folder — an authorisation rule, since it decides where unattended agents work side by side.

## [Workflow inputs](workflows-and-schedules/workflow-inputs.md)

- A workflow that declares no input has no placeholders at all, and that is what keeps every graph saved before inputs startable.
- Once one input is declared, a placeholder that names no input and an input no block names are both refused at save.
- A placeholder is read in a run or orchestrator block's task and standing instructions and nowhere else, so a value reaches no command, no folder, no guard and no model.
- A value that was sent beats the saved default, an empty one included, and a name the workflow does not declare is refused rather than dropped.
- A press carries a choice among saved folders and strings for declared inputs, and a member of `values` that is not a string is refused by its name.
- Values are pasted once, at `startWorkflow`, into the graph the instance copies, in one pass with a function as the replacement.
- A press whose values leave a block with no task is refused before anything exists, by a sentence that names the inputs.
- The instance records what a press resolved and which chat card made it, and neither is a new value of `runs.origin`.

## [What planInstanceStep decides for an edge](workflows-and-schedules/instance-step-verdicts.md)

- A block that emits nothing blocks what is behind it, and that is a decision rather than a fallout.
- An `on-failure` link is drawn only out of a run block and only outside a loop, and a node on the branch it did not take is `not-needed` in the ledger as it is in `runs`.
- A run a restart closed out blocks every edge out of it until it is picked up, and what it holds back is revived rather than failed.
- The instance page reads a block's stored decision, so a block that set tasks aside or called the work complete never reads as one that failed.

## [Gate blocks](workflows-and-schedules/gate-blocks.md)

- A gate is a block that waits for a person, and it is a ledger row that never has a turn.
- It is `waiting` the whole time, and `held_at` is the only thing that says it was reached.
- A gate is reached while its edges are satisfied, not once for ever, so a predecessor that is picked up again un-reaches it.
- A gate hands on no runs, and that is the cost the diagram pays.
- A restart spares an instance with a held gate, and a block the restart failed releases nothing beside it.
- Whether a chat may propose one: yes.

## [Orchestrator blocks](workflows-and-schedules/orchestrator-and-merge-blocks.md)

- A block can decide what runs next, and those runs start with no approval — because the approval moved to the graph rather than disappearing.
- The model is the one thing on an emitted run nobody saved and nobody reads, and that is now allowed.
- And what the turn said is kept, in three fields that are three voices.
- `taskIds` on an emitted spec is not a sixth field on the list `emit_runs` refuses to grow, and it is not on the node at all.
- Acyclicity stops being a property of who wrote the graph, so it is checked as a property of the data.
- A slice is a run with a file list and a done condition, and the harness holds a local block to both.
- A deciding turn can set tasks aside and say the work is complete, and neither writes to the board.

## [Orchestrator blocks: a failed deciding turn's retries](workflows-and-schedules/orchestrator-turn-retries.md)

- A deciding turn that failed is run again by itself, and only when it had decided nothing.
- A deciding turn that failed is also started again inside the press of Run, up to a limit a person saved on the block — and by a different mechanism, which is why the two are not one.

## [Merge blocks and deliver blocks](workflows-and-schedules/merge-and-deliver-blocks.md)

- A block can land what the blocks in front of it built, and every protection that made `land.ts` safe stays where it is.
- A block can publish what the blocks in front of it built, and it removes the person, so two doors stay shut.
- A halt that arrives before a branch's push refuses the push, and one that arrives after it lets it finish.
- A shutdown holds a deliver block at its claim, and does not hold a merge block.
- A branch refused because a land or a run holds its checkout is failed, not waited for, and that was decided.
- Each of the merge block's save-time refusals was decided for delivery rather than copied.

## [Halting and status of a workflow instance](workflows-and-schedules/instance-lifecycle.md)

- A workflow instance is halted through one door, and the door is closed before anything is signalled.
- Four of an instance's six readings are derived, and `started` is not a word for a press of Run that is over.
- Ending a loop after its pass is not a second halt, and it never reaches `stopInstance`.
- A held gate leaves the instance `started`, and it is the operator's to end — Continue lets it through, Stop halts through the same door as every other halt.

## [Picking up a stuck workflow run](workflows-and-schedules/instance-pick-ups.md)

- A stuck workflow run is picked up one named obstacle at a time, and never through a halt.
- A pick-up is refused while another press of the same workflow works in a folder it shares — an authorisation rule, the one `startWorkflow` holds at a press, held at every door that brings a press back.
- The page that presses Run states the refusal to press it again before it is pressed, per folder, and the instance it links is found in both halves of the graph.

## [The instance budget and the instance total](workflows-and-schedules/instance-budget.md)

- A workflow instance carries its own budget, and it is checked between blocks rather than during one.
- The instance total is a fourth reading, and the door telemetry reaches it through is the same one, widened by one caller.
- A dollar limit over members whose provider reports no cost is said rather than passed in silence, and where it would bound repetition it is refused.
- A person sets an instance budget, and there is nothing on the wire that could.
- A retried deciding turn is asked the instance budget like the first, and the attempt before it is already in the total.
- A loop asked to stop after its pass is still bounded by the instance guard through that whole pass.

## [Schedules](workflows-and-schedules/schedules.md)

- A schedule is the first thing here that starts an agent with no person present at all, and every property that makes that defensible is somewhere else.
- No instance limit is the bound of a press whose blocks report no cost.
- A missed window is not made up, an overlap is skipped rather than queued, and both are on the page.
- A window that passes under the install-wide hold is recorded as missed on the tick that sees it, and the cursor moves past it — it is never left behind for the grace.
- The zone is stored with the schedule, and an unknown one is refused rather than replaced.
- One timer per process, `globalThis`-pinned, lazily started and stopped.
- A schedule can now start an instance that stops at a gate with nobody present, and nothing on the schedule card bounds that.
- A schedule sends no values, so each input takes its saved default, and a workflow those defaults cannot start is refused at the door.

## [Loop blocks and their sections](workflows-and-schedules/loop-sections.md)

- A section repeats by unrolling — the back edge is the thing that must not exist.
- A loop is told nothing, and the next reader will try to give it work.
- Membership is derived from a marked link, and the link is the *only* thing that states a section.
- A `repeats` link is never a run dependency.
- A loop's `bodyNodeIds` is derived from its `repeats` link and is never empty.
- A landing section is one way in and one way out, and the way out has to land; an in-folder section has nothing to land.
- A path to the exit is not a branch to it, so every run member has to hand its branch to something that takes it.
- An orchestrator or review member is asked the same question about the branches it hands on, and only a link straight to a merge or review block answers it.
- A loop's own task and an intra-section link's condition were each answered a different way before the frame, and both of those answers are still findable in the tree.
- A body member is the one node here that is neither a run nor a ledger row.
- A gate in a section holds every pass, and it is a member whose row is its whole record.

## [The two kinds of section](workflows-and-schedules/loop-section-kinds.md)

- A section is a landing section or an in-folder section, decided by its members, and the two are mixed in one place only: a landing section's tail.
- Mixed is refused rather than half supported, and that is the line and not an omission.
- A landing section may end in an in-folder tail.
- Why the tail is safe, and what that rests on.
- The tail must leave the folder clean, and the loop refuses a pass over what it left rather than committing for it.
- Only a tail that worked in a repository the pass's merges land into is asked, and Save does not refuse a tail that works anywhere else.
- A link out of a merge may not be `on-finish` on any path to the tail, and the sentence says why.
- Any path, not only a direct merge-to-tail link.
- A merge block drawn at the end of an in-folder section is answered by `graphRefusal`'s merge rule, and a second refusal for it in `loopBodyRefusal` would be wrong.
- A gate is never a section's exit, and the general rule is what says so.
- Nothing in a pass assumes the exit is a merge block, and the loop holds no claim on a folder.
- `startWorkflow` probes the run members of landing sections that cut a branch, and nothing else.
- The editor reads isolation off what its page already holds, and keeps its own copy of the kind table.
- The inspector says which of the two a block is, from what the editor already holds.

## [When a loop stops: exit conditions, caps and a requested stop](workflows-and-schedules/loop-termination.md)

- A loop's exit conditions are five, and the first of them is what the agents said rather than what a row says.
- A pass that reported it could not finish ends the loop, and the rung above it is why that works at all.
- A loop's two caps are termini, not guards, and that is why they are allowed on a node at all.
- The guards are read again for every pass, and a pass whose guards no longer match the section it was accepted as is blocked, not carried on.
- "Stop after this pass" is a terminus read when the pass settles, never a halt, and it sits between what the pass did and what a limit says.
- Whether a failed loop can carry on is read twice, and only the press reads the folder.
- A planner that says nothing is left to start ends its loop as finished, and a plain empty emission still ends it as failed.

## [A loop's board condition: when it is read, and what it counts](workflows-and-schedules/loop-board-condition.md)

- A loop's board condition is a third terminus and the only one that is not a fact about a pass, which is why it alone is read before the first pass and never while one is still working.
- The condition's numbers are an `or`, its project is one folder unless told otherwise, and a condition saved as one number is read in exactly one place.

## [Loop passes: scheduling, run counts, members and `looping`](workflows-and-schedules/loop-passes.md)

- A pass is the section instantiated, and there is one scheduler.
- `MAX_LOOP_RUNS` is the arithmetic nobody does, and an orchestrator member's fan-out is spent per pass.
- `MAX_FAN_OUT` stays 10 though the taskboard sweep fills it, because a wider batch lands worse and the pass cap is not what runs out.
- Nothing is manufactured within a pass, and across passes only outcome facts are carried: no branch, no agent text.
- `looping` is the one exception to "a block adds no status", and it is an exception rather than a precedent.
- A loop that settles inside its own release does not end that advance, because the plan it was released by is already stale.
- A pass asked to be the last is stepped exactly like any other, and no pass is opened after it.

## [Loop passes: member ids, the instance page and the card's cost figure](workflows-and-schedules/loop-pass-members-and-display.md)

- The instance page draws a pass as the group of members it is, and `passesOf` is the one reader that decides what is in one.
- `passMemberId` owns the spelling of a member id and `passNumberOf` is the only thing that reads one back.
- The card's cost figure is the shown reading with the pass blocks' turns added, and it says what the limit is checked against instead of showing it.

## [The workflow canvas and block layout](workflows-and-schedules/canvas-and-layout.md)

- A workflow is drawn on a canvas, and where a block sits is not part of it.
- Containment is never derived from where a block sits, and the frame is where an operator sees it.
- The client orders a body by the body's own edges, and it has to be the same order the server will run it in.
- A gate is a card with nothing to configure, and the editor sends none of the fields the server refuses on it.

## [Editing loops on the canvas: frames, gestures, inspector and Run page](workflows-and-schedules/loop-editing.md)

- A loop is made by framing blocks and unmade by deleting the frame, which is why it is in no palette and in no kind picker.
- Taking a block out of a frame splices rather than cuts, and that is the whole of `linksWithoutMember`.
- A flat block put behind a merge an either-way link reaches is refused at the press, and the section is left as it was.
- A loop's inspector holds what a loop has and nothing else, because a control for a refused field is a trap.
- A loop's six fields are hidden rather than disabled, on the inspector, the canvas card and `/workflows/[id]` alike, and nothing has to come back.
- Put in is the link tool's own two gestures over a second relation, down to `resolveLinkRelease` deciding both releases.
- The Repeat gesture is a mark and a press, and marking is canvas state rather than the editor's selection.
- The one refusal this surface states in its own words is the link drawn into a frame, and it is stated at the release.
- `/workflows/[id]` is the page Run is pressed from, so its loop row must state the same number the editor's statement does.

## [Review blocks and a block's provider](workflows-and-schedules/review-blocks-and-providers.md)

- A run block and an orchestrator block may name the provider their runs use, and only a person saving the graph can.
- A review block hands on the branches a frontier model approved, and nothing it set aside.
- A set-aside branch marks its tasks needs-frontier, and only when a frontier model turned it down.
- Its fix runs are the instance's runs and its reviews' cost is the block's.
- It is one async function per block, the merge block's shape.

## [Review blocks: where the verdict comes from](workflows-and-schedules/review-verdict-sources.md)

- A review block may take its verdict from each run's status instead of a model, and then it bills nothing and marks nothing.
- A review block may take its verdict from a verify command saved on it, and then exit 0 is the whole of an approval.
- A review block runs the repository's verify command before it asks a frontier model, and a failure costs no frontier.

## [The review door: the assist queue and the instance limit](workflows-and-schedules/review-door.md)

- A full assist queue is waited out at both doors a review passes, and one instance's branches pass the first one at a time.
