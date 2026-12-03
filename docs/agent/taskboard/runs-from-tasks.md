# A run and its tasks: the notice, the claim, the setting and the link

[← taskboard index](../taskboard.md)

Read before editing `TASKBOARD_NOTICE` in `src/lib/cycleInvocation.ts`, `claimTasksForRun` in `src/lib/orchestrator.ts`, `taskboardForRuns`, `readTaskLinks`/`taskRefusal` in `src/lib/tasks.ts`, or `run_tasks`.

**The run is told the board exists on the appended system prompt, and the notice
rides the same value the flag does.** `TASKBOARD_NOTICE` in `cycleInvocation.ts`
is keyed on `buildArgs`' `taskboard` option, so a run cannot be told to call
tools it does not have and cannot have them without being told — the two failures
that pairing exists to make impossible, both of which look like a normal run from
the outside. What it says is **behavioural rather than descriptive**: the tool
list already says what the tools are, and a model reading only that closes its
task and stops, or finds a second defect and fixes it because nothing told it
there was anywhere else to put one. "Complete only what you hold", "give back what
you cannot finish" and "file what you find rather than fixing it" are the
sentences that earn their tokens; the middle one is there because a run that
stops with its task held leaves the board saying a finished run is working it.
What it may **not** carry is `security.md`'s rule about literals: nothing on this
prompt may give an agent a pattern that selects a process. The four tool names
are shared across every board-enabled run on the box and are exactly that kind of
literal — what keeps them safe is that nothing near them offers a pattern, no
verb selects a process, no command is named and there are no digits at all. They
are named rather than alluded to because a model told "there is a board" without
the names writes prose about filing a task instead of filing one. A run without
the board gets an appended prompt **byte-identical** to the one this app sent
before the feature existed, the file price list's rule: a run mid-flight across a
deploy that gained one newline would otherwise pay a cold prefix for a notice it
did not get.

**A run started from tasks claims every one of them when the run starts, not when
a tool is first called.** `claimTasksForRun` fires at the top of `startRun`,
before the worktree and before the first cycle, and claims each linked task on its
own in the order they were named, so one that cannot be claimed leaves the rest
claimed. A claim written at the first `list_my_tasks`
is a claim a run never writes if the setting is off, if the model never opens the
tool, or if the cycle dies before it does — so the board would show `open` for
work already in flight, and the chat tool that exists to stop two agents taking
one brief would be reading it. It is deliberately **not** gated on
`taskboardForRuns`: the claim is this app writing down what it just did, and the
setting is about what an *agent* may do, so a run started from a task with the
board switched off still holds it. Every refusal on that path is a log line and
never a failure — a task somebody dropped, one another run still holds, one the
operator deleted between the press and the start, one marked operator-only since
the proposal named it. None of them says anything
about whether this run can do the work it was given, and a run that refused to
start over the state of a row on a backlog would be this app turning a note into
a lock. The sentence shown is `taskTransitionRefusal`'s own, repeated onto the
run's log, because the alternative is a board that silently disagrees with the
run page about who holds what.

**A run asks for each of its tasks once, when it first starts, and a pick-up
asks for nothing.** `claimTasksForRun` is reached at the top of every segment,
and it used to claim every link each time. An open task the run had given back
with `release_task`, or one the operator had released from it — the board's
lever for a stale claim — was claimed for it again when it came back from a park,
a stack wait or a restart: the board showed the task held by a run that had said
it could not do it, the run the operator then started for it was refused the
claim, and the run's ending left that claim for the operator to release a second
time. So `run_tasks.claim_asked` records that a link was asked for, whatever the
board answered, and `unaskedTaskClaims` reads only the links still at 0. That was
chosen over recording each *release* on the link because it removes the
dependence on timing rather than one symptom of it: under a release marker, a
task another run held at this run's start, or one operator-only then, would be
claimed at whichever pick-up followed its coming free — the same reversal, the
next run started for it refused, over a release that had nothing to do with this
run. Here a run holds what it held when it started, less what it gave back,
whether or not it ever parked. The operator's pick-up of a finished run
(`reopenRun`, the restart notice's bulk pick-up included) is not a new start
either: a claim never released is still held and needs nothing restated, and one
released stays released, since that bulk pick-up is how a restarted run comes
back and is no decision about any task. The cost is a run picked up to work a
task the operator re-opened, which can no longer complete it; the operator closes
it or starts a run for it. Existing links are backfilled to asked for every run
with a `started_at`, because the claim runs synchronously beside the write that
sets it.

**Whether a work cycle reaches the board at all is `taskboardForRuns`, off by
default, and the whole path is inert while it is off.** `telemetryForRuns`' shape
one step further: that setting turns on a behaviour inside the child, and this
one gives an unattended agent a write path into this app's own database. No guard
decides that — the guards bound what a run may spend and how long it may run, and
none of them has an opinion about whether an agent nobody is watching may close
an item on a person's backlog. Off means no token is minted, no config is
written, `--mcp-config` is not on the argv and the appended prompt is the string
it was before the feature. It is read **per cycle** rather than fixed at the
run's start, the read guard's rule rather than `liveSpendTelemetry`'s: an
operator who has just decided this should stop gets it at the next cycle rather
than at the next restart, and the price is one cold prefix on that cycle for the
run in flight. A **Codex** run reaches the same board with the same token
and the same eight tools, delivered the way that CLI reads them: Codex takes
its MCP servers from a `config.toml` that `--ignore-user-config` deliberately
keeps out of a cycle, so `buildCodexArgs` names the server with `-c`
overrides instead — its URL, an `http_headers_helper` that `/bin/cat`s a
per-cycle headers file `writeMcpHeaders` writes beside where a Claude cycle's
config would be, and `default_tools_approval_mode = "approve"` for this server
alone, without which every call, the reads included, is refused under
`approval_policy = "never"`. `TASKBOARD_NOTICE` rides the head of its prompt,
since there is no system prompt to append it to. Measured end to end on
2026-10-07: `list_my_tasks` and `create_task` from a two-cycle Codex run, the
second resumed (`docs/verification/other-providers.md`).

**A run that came off the board carries the link, and the link is a record
rather than a trigger.** `propose_run` and `emit_runs` each take an optional
`taskIds` list. It rides `chat_proposals.task_ids` from the proposal and lands in
`run_tasks` **inside `createRun`'s own transaction**, carried in on
`CreateRunInput.taskIds` from the approval or the emission, so nothing can see
the run without seeing what it was started for. Approving or emitting moves
nothing on the board — the run's own claim at its start is the move — and the
run reaching a terminal status does not close anything. A run can complete and
still not have done the thing — it can stop on a budget, be cancelled, or finish
having decided the work was wrong — so a status-derived rule here would close
backlog items nobody worked. Completion belongs to the run that did the work, in
its own name, or to the operator's press. Nothing in the run *loop* reads the
table either: not a guard, not the budget, not occupancy. A run carrying task ids
and one that is not are the same run, which is why the SQL still lives in
`tasks.ts` and `createRun` holds only the ids.

**One run may be for several tasks, and it is linked to every one.** The link
was a single column, `runs.task_id`, and the failure it produced was the one this
file exists for, at scale: a chat batched two or three board tasks into one run's
brief — "Board tasks A, B and C" — and linked A. The run claimed A, did the work
for all three, and could close only A, because `complete_task` refuses what was
not claimed in its own name. Ten tasks in one batch stayed open that way, and a
dozen more before it, with nothing on the board or the run saying why. So the
link is a list, capped at `MAX_RUN_TASKS` because that is what `list_my_tasks`
shows of what a run holds — a run linked to more could claim a task it is never
shown. `runs.task_id` and `chat_proposals.task_id` are backfilled into
`run_tasks` and `task_ids` and are no longer written or read; they stay because
dropping them is a rebuild and a rolled-back image still reads them.
A list has a failure of its own, and both system prompts name it beside the
`taskIds` rule: a run holding more tasks than its work-cycle limit leaves room
to finish ends with the rest claimed, because nothing releases a claim when a
run ends. The same bullet says several closes fit in one reply, since a turn is
a work cycle and a brief telling its run to close one task per turn — written
while a second close really did go unchecked (`completion-validation.md`) —
spent a cycle on each close and stranded the tasks behind them. It is guidance
rather than a refusal at the door: how many tasks fit in a cycle is a property
of the tasks, and a count would refuse five small ones as readily as it let
through two large ones.

**A brief tells the run how to read a task, and the reader it names must be one
the run has.** `get_task` is the chat-and-block tool, and a worker run is
handed `get_my_task` and no `get_task`; the brief is the run's opening prompt,
so a brief that said "call get_task" sent the run for a tool it does not have.
Nothing in the source told a model to write that word, and the sentence nearest
it is `list_tasks`' own "call get_task for a whole brief", which is the two
orchestrator subjects reading the board for themselves — so the wording was
the model's, and the refusal a run hit was the only thing between it and the
work. The doors that decide the brief's words now say the lookup out loud
instead: `propose_run`'s `task` and `emit_runs`' `task` each name `get_my_task`
on the full 36-character id, and the chat's and the block's system prompts
carry the same sentence, which `route.test.ts` pins for the two descriptions
from the wire. The refusal a run nevertheless hitting `get_task` already
points it at `get_my_task` and the ids `list_my_tasks` shows; it stays as the
fallback for a brief written before this.

**A brief that names a board task its run is not linked to is refused, and that
is what keeps the list from being optional.** A list the model may leave short is
the single column again with more room in it. `readTaskLinks` in `tasks.ts` reads
every proposal and every emitted spec — including one that names no task at all,
which is precisely the failing shape — and refuses when the run's text (title,
brief, prompt override) names an **open or claimed** task by its whole id, by
its first eight characters standing alone, or by its whole title past
`MIN_MENTIONED_TITLE`, and that task is in neither `taskIds` nor
`relatedTaskIds`. The refusal names each task and says both ways out.
`relatedTaskIds` is the second one and it records nothing: it is how a brief says
it mentions a task *on purpose* — "separately filed as X and not in scope",
"another run holds Y" — and it exists because those sentences are real: measured
against every prompt this install had run, the id matches included exactly that
kind of context alongside the bundles. Refused rather than linked automatically,
for that same reason: a claim written off "do not touch the task another run
holds" would be this app deciding what a run is for. Closed tasks never count as
mentioned, since naming finished work is context, and a short title never does,
since "Fix the README" is a phrase any brief can contain. The title match is a
detector rather than a proof — a brief that paraphrases a title slips past it,
which the batch it was measured on did once in ten — and it is the second line;
the tool descriptions and both system prompts saying "every task this run works
goes in `taskIds`" is the first. `taskId`, the field this replaced, is refused
by name, because a caller still sending it would believe it had linked something.

**The links have to be written before the run can be promoted, and that is the
one ordering here whose violation is silent.** It used to be a `recordRunForTask`
call on the line after `createRun` returned, which reads as the same synchronous
pass and is not: `createRun` ends by calling `promoteQueued`, `startRun` runs to
`claimTasksForRun` without an `await` in between, so the entire claim happens
*inside* the `createRun(...)` call expression. The link was not written yet, the
claim found nothing and returned at its first line — the one branch that logs
nothing, because a run that names no task has nothing to say. The board then
showed `open` for work already in flight, and the run could never complete the
task afterwards either, since a run may complete only what was claimed in its own
name. It bit only runs that started immediately; a run that queued behind a busy
folder was promoted later, after the write, and claimed correctly. Anything that
gives a new run task ids must hand them to `createRun` rather than write them
afterwards.

**An unknown task id is refused by name, and a *closed* one is not.**
`taskRefusal` in `tasks.ts` is the one wording, reached through `readTaskLinks`
for both lists, so an id that is not there reads the same in a chat, in an
emission and in `get_task` — `agentRefusal`'s ground — less its "or leave it out"
where the id is the point of the call (`mcp-surface.md`), and never reached from a
work cycle.
The failure it closes is the quiet one: a proposal that said "for the flaky-auth
task" and silently carried no task is bit-for-bit a proposal that named none, and
the operator approves a card whose provenance line is simply absent. The
asymmetry with `agentRefusal` is deliberate and is where the two stop being the
same rule. An agent that has gone changes **what the run is** — `--agent` takes a
name and a missing one dies at the spawn — where a task that is `done` or
`dropped` changes nothing about the run at all. Refusing one would be this
function deciding on the operator's behalf that work off closed work may not
happen, which is their call. What the caller gets instead is the status, said
back, so a model that named a dropped task can see that it did.

**The board is read whole to answer "is this id there", and the runs behind a
page are read in one query.** `currentTaskKnowledge` takes every row rather than
a page, because a page answers that question wrongly for everything past it —
`currentAgentKnowledge`'s split, with the impure half here and the rule pure.
`EmissionLimits` takes it as a **function** where `agents` beside it is data, and
the difference is that the registry is a list somebody curated while the board is
a backlog nothing expires: copying every task the install has ever filed into
every emission would grow with the install to answer a question about at most
`fanOut` ids. On the other side, `runLinksForTasks` answers for a whole page at
once, because the board polls every ten seconds and the per-row read it replaces
is an N+1 on a timer. Its id list is capped at `MAX_TASK_RUN_LINKS` and its count
is not, on the rule a shortened diff follows: a row showing three of eleven runs
and saying nothing reports a task worked eleven times as one worked three. The
list is newest first, and a tie on `created_at` breaks on `runs.rowid`, never on
`id`: an emission creates every run it names in one synchronous pass, so runs for
one task routinely share a millisecond, and a random UUID would list them — and
cut the cap — in an order nobody wrote (`taskComments.ts` breaks its ties the
same way, `comments.md` gives the reason).

**A run whose task has been deleted still names it, and that is a third answer
rather than a missing one.** Neither `chat_proposals.task_ids` nor `run_tasks`
is a foreign key — the operator deletes tasks freely and nothing in this app
deletes a `runs` row, so a cascade would describe a deletion that never happens
in one direction and destroy a run's provenance in the other. `tasksLinkedToRun`
returns the id with `title` and `status` both null where the row has gone, and
every surface that draws it tells that apart from "no task": the run page says
*a task since deleted*, the proposal card says the same, and neither links,
because the row they would open is not there. A surface that collapsed the two
would lose exactly the provenance the column exists to hold.

**`POST /api/runs` takes `taskIds` and `relatedTaskIds`, and reads them only when the body names one.** That is the operator MCP's `start_run` (`src/lib/operatorMcp.ts`). The links go through `readTaskLinks`, the same reader a chat proposal's do, so this door refuses what a proposal would: a prefix id, an operator-only or operator-held task, a needs-frontier task on a local run, and a brief that names a board task it does not link. The links then reach `createRun` as `taskIds`, so `claimTasksForRun` claims them at the run's start. The reader runs only when one of those fields (or the retired `taskId`) is present, because the new-run form has no field for them. Run unconditionally, its mention check would refuse a form run whose prompt merely quotes a task id, a refusal the person at the form could not act on.

**A run whose every linked task was given back ends `needs-review` at a cycle that names no token.** The links say what it was started for, `claimed_by_run_id` says what it still holds, and its own release notes say it gave something back; see `runGaveTasksBack` and the paragraph in operator-only-and-release.md.
