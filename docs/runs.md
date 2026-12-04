# Runs

[← Documentation index](README.md)

## How a run works

The UI calls an iteration a **work cycle**, because that is the unit a first-time
user has to reason about: Claude works, reports back, and the budget decides
whether it gets another one. Internally — settings, API payloads, the database —
it stays `iteration`.

1. You supply a workspace, a folder inside it, a task, and a budget policy.
2. Before **each** iteration, the budget is evaluated. If it fails, the run stops
   (or is refused before iteration 1, which is reported distinctly as `blocked`).
3. Otherwise one `claude -p … --output-format stream-json` process is spawned in
   that folder. Its output streams to the browser over SSE.
4. Cost and tokens are read from Claude Code's own `result` event — not
   re-derived — then accumulated.
5. Iteration 2+ sends the continuation prompt and `--resume`s the same session,
   so context carries across. The run ends when the agent replies `DONE`, the
   iteration cap is hit, or a guard fires.

### The guarantee, stated honestly

**No mode here is a hard cap.** Each run picks one of three, under *When a limit
or guard is reached*:

**Between cycles** — the default, and the original behaviour.
Guards are checked **between** iterations, not during one, so what this gives you
is *"no new work starts past the threshold"* — **not** *"spend never exceeds the
threshold"*. Overshoot is bounded by one iteration **per run that was active at
the time**. Size the cap accordingly. It is also the only mode whose accounting
is exact: every cycle runs to completion and reports what it cost.

**Stop mid-cycle** — guards are re-read about once a minute while
Claude is working, and it is killed as soon as one trips. The bound becomes *one
model turn plus one check interval plus the kill*, which on a long cycle is a
large improvement. It is still not instant, and the reason is structural: usage
is read from the transcript files Claude Code writes as each turn *completes*, so
a turn that is still thinking or still running a tool has contributed nothing to
read yet. The work in the interrupted cycle is lost. Its cost is recovered from
your transcripts afterwards and shown separately from the figure Claude Code
reported — close, but reconstructed rather than measured.

**Stop, then resume** — as above, except that filling your
5-hour window parks the run instead of ending it. It resumes where it left off,
same conversation and same checkout, when the next 5-hour window opens, so one
task can stretch across several of them until the weekly percentage (or the time
limit, or the cycle cap) ends it for good.

A dropped connection is a third thing again, and it is handled in every mode.
`API Error: Connection closed mid-response`, an overloaded upstream, a burst of
429s — none of these say anything about your allowance or about the task. The
first two clear in seconds. A 429 does not, and is handled apart from them
below.

Often Claude Code has already dealt with it before UsageFoundry sees it: when a
stream drops part-way, the CLI finalises what it had and carries the work cycle
on, leaving the error behind as a note. A cycle that ends that way — its own
`result`, a clean exit — is a cycle that **worked**, and the run simply carries
on with a line in its log saying what happened. (Runs used to die there, on the
note rather than on the fault.)

When the cycle really was cut short, the run waits 5, then 20, then 60 seconds
and spawns again into the same conversation, rather than ending. It
never parks for one (there is no window to wait out, and parking would hand its
folder to whatever is queued behind it), and it never retries more than three
times **in a row** — a cycle that gets through resets the count, so a long run
that meets a blip an hour is unaffected, while an upstream that is genuinely
down ends the run inside a minute and a half and says how many attempts it made.
Each attempt is one line in the run log. A bad key, a malformed request or an
exhausted credit balance is not in this category and still fails immediately:
retrying those buys three more copies of the same answer.

**A 429 climbs a much slower ladder, and it is the one failure whose cause is
this app.** A dropped socket clears in seconds whatever anybody does. A rate
limit at twenty-five concurrent runs against one account *is* your own request
rate, so it lasts exactly as long as the fleet keeps asking — and seconds-apart
retries are three fleet-wide waves back into the condition that produced it. So
a work cycle refused for rate waits **30 seconds, then 2, 5 and 10 minutes**,
each rung spread by a jitter of up to half its own length so runs stop arriving
together, and gives up after **five attempts** — between roughly 17 and 26
minutes of backing off. It is not parked while it waits: the run stays
*running* and holds its folder, its isolated checkout and one of your
concurrent-run slots for the whole of it, and its own time limit is re-read
before each re-spawn, so `maxDurationMinutes` still ends it. If the fifth
attempt is refused too, the run ends **failed** with a reason that says how many
attempts it made, over how long, and that the lever is
**Settings → Runs at the same time** rather than patience: waiting changes
nothing that lowering the concurrent-run limit would not change faster.

Only the 5-hour window is ever waited out, because it is the only limit here that
refills on its own, on a schedule, without being told anything. A weekly window
takes days to refill — and unless you have set your reset day in Settings it has
no reset instant at all, only a trailing total that decays. Your spend, your
cycles and the clock only move one way. So those all end a run; the 5-hour
window is the one that can pause it.

A parked run steps out of the way. It has no agent running and is spending
nothing, so a run you start afterwards on the same folder goes straight to work
rather than queuing behind it for hours; the parked one takes the folder back
once that run finishes. Only its own isolated checkout stays reserved, since its
commits live there. It survives a restart of UsageFoundry for 24 hours by
default, and its budget is re-checked from scratch before it starts spending
again, so it can also come back only to step aside once more.

The trade is worth knowing: if the parked run was working in the folder directly
rather than in its own checkout, it resumes into a tree the other run may have
changed. Its own conversation is intact; the files may not be what it left.

Concurrency multiplies the overshoot in every mode. `maxRunCostUSD` applies to
each run separately, so three runs with a $5 limit each is a $15 worst case, not
$5. **Settings → Runs at the same time** bounds that multiplier, and it ships at
**4** rather than off — a run over the limit waits rather than being refused, and
queued or parked runs do not count against it, since they are spending nothing.
The number is measured rather than reasoned: it was raised from no limit to 4
after sixteen concurrent runs met the provider's 5-hour wall inside a 44-second
span and every one of them lost its first cycle.

Reviews, chat turns and workflow orchestrator blocks do **not** come out of that
cap. They share a second one, **Settings → Other Claude processes at the same
time**, which ships at 2. Together the two are the most Claude processes the
container will ever carry.

A cap on how many runs work at once still says nothing about the total, because
nothing bounds how many *waves* there are: a slot that frees is refilled
immediately, a schedule presses Run with nobody present, and an orchestrator
block starts runs with no approval. **Settings → install limit, rolling 24
hours** is the one ceiling here that bounds the sum rather than one spender. Once
it is reached, no new run, workflow, orchestrator turn or chat message starts —
each refused with a sentence naming the install limit rather than a per-run one —
until spend ages out of the window or the limit is raised. It counts runs,
workflow blocks and chat turns together, and a run still going, or one that
finished inside the window, counts its whole spend: there is no per-hour
breakdown of a run's cost, so it over-counts rather than under-counts, which is
the direction a ceiling should err in. The dashboard shows it as its own card,
and hatched rather than empty when no limit is set. It ships off, because no
single figure is right for both a laptop and a fleet.

Over-counting has to stay *bounded*, though, and two shapes used to make it
unbounded. A **parked** run has no finish time — it is waiting for the 5-hour
window, not finished — so its spend never aged out of the window at all: three
runs parked at $40 against a $100 limit closed every door in the app for as long
as they stayed parked, under a refusal saying the spend would age out. A parked
run is now aged from the moment it parked, while one that parked yesterday and
is spending right now still counts whole. And a **chat** contributed the entire
lifetime cost of its thread the moment one message was sent into it, so a
four-cent question put to a fortnight-old conversation charged the fortnight to
today — closing the same doors and stopping runs already in flight. Each turn
now carries its own date, and the window sums the turns inside it.

### When the agent cannot finish: Needs review

A run that meets a wall it cannot pass ends as **Needs review**, and the point of
that state is that you go and look.

Until it existed, such a run had three futures and all of them were wrong. It
spent the rest of its cycle cap restating the problem, because the prompt tells
it that stopping without `DONE` buys another work cycle. Or it replied `DONE`
anyway and finished green, beside runs that did the job. Or it ran out of cycles
and finished green for that reason instead — indistinguishable on the list from
the second. The cycle cap defaults to 1, so on a stock install almost every
finished run takes the third route.

The agent asks for this ending itself, by replying `NEEDS_REVIEW` on a line of
its own, and it is told what the bar is: a credential that is not there, a
permission it does not have, a decision that is not its to make, a repository or
service it cannot reach — after it has actually tried and been stopped, never
because the task is large or unclear. In the same reply it is asked to say what
it was doing, what it tried, and exactly what stopped it. That reply is what the
run's page shows under the state card, and it is the whole reason to have the
state: a good one names a thing and a fix, and a bad one is recognisable as
having tried nothing.

It is **not** a failure. Nothing went wrong: a cycle ran, cost money, and
produced a judgement. `failed` is where the machine broke — a crash, a non-zero
exit, a provider refusal with its retries spent — and a wall the agent hit is
none of those, so it wears the amber of something that needs attention rather
than the red of something that faulted. It is not a `stopped` either, which means
a person or a rule they configured decided; nobody decided this. And it is not
`blocked`, which means refused before the first work cycle with nothing spent.

The run is over: it releases its folder and its isolated checkout, anything
queued behind it starts, and its branch is landable exactly as a finished run's
is. A run told to start **only if this one succeeded** stays blocked, with a
sentence naming the run in front of it; one told to start **once it has finished**
starts. A loop block whose pass ends this way stops rather than handing the next
pass the same wall.

The one thing to know about chaining: a **merge block** behind an *on-finish*
edge will land the branch of a run that asked for review, with nobody looking.
That is not new — it already does so for a run that failed — and the control is
the same one you already have, which is to use *on-success* instead.

Two things it deliberately does not do. It never sets "the agent reported the
task complete", because a run that could not finish has not. And it is never
picked up by the bulk controls: **Pick up N stopped** would put an agent that
accepts edits back to work, unattended, against a wall nobody has read about.
Picking one of these up is a decision, so it stays on the run's own page.

### Running until the limit rather than until the agent says stop

*When Claude says the task is done* can be switched from ending the run to
sending it back in. `DONE` then stops meaning anything, and the run ends only
when a limit is reached. It is worth being clear about what that is: an agent
told to carry on past a task it believes finished will find work, and not all of
that work is good. The prompt it gets (Settings → **Carry-on prompt**) points it
at verification, tests and edge cases rather than at new features, and an
isolated checkout is strongly advised so the output arrives as a branch you can
throw away.

Because `DONE` no longer ends the run, something else has to. A run with no cycle
limit is refused unless it has a time limit — the clock is the only other limit
that keeps advancing whether or not a cycle survived long enough to report what
it spent. It counts the minutes the run *worked*: a run parked on the 5-hour
window stops the clock while it waits and starts it again when it resumes, so a
time limit is never used up by waiting. The other side of that is real and worth
knowing — a run that parks repeatedly can be alive for far longer than its time
limit in hours on the wall.

One correction to *"the run ends only when a limit is reached"*: it can also end
when the agent reports that it cannot get past something. **Needs review** is
honoured in this mode too, deliberately — the alternative is one more billed
cycle against the same wall, every cycle, until a limit finally stops it.

### A second look before the run ends

There is one switch per provider — Claude, Codex and local — that is off unless
you turn it on: when an agent replies `DONE`, the run takes **one more work
cycle** in which it is asked to look over its own work. It re-reads the task and
the diff of what it changed, looks for bugs, wrong edge cases, unhandled errors,
tests that are broken or missing, type errors and documentation the change made
wrong, runs the typecheck and the tests where there are any, and fixes what it
finds. It is not allowed to start new features or refactor working code. If it
finds nothing it says so and the run ends as it would have.

The cycle cap grows by one and by nothing else: every other limit still reads
before that cycle opens, and if one of them refuses the run ends the way it
would have. The run gets one second look, ever — picking it back up does not buy
another — and it is skipped on a run set to *carry on past `DONE`*, which already
sends the agent back in with the same instruction, and whenever a task check has
found something missing or you have stopped the run. The text the cycle is sent
is a setting of its own, and the run's log and its stop reason say when one
ran.

Stopping a run signals the current work cycle and prevents any further one. If
the stop lands between cycles there is no process to signal, but the run still
ends — it is recorded as `stopped`, not as a failure.

### Picking a run back up

A run that ended — because it crashed, because Claude Code exited non-zero,
because UsageFoundry restarted under it, because you stopped it, because it hit
one of its own limits, or because the agent reported the task done — has a
button on its page: **Resume**, or **Ask for more** when it completed. It keeps
its folder, its isolated checkout and branch, its spend so far, and its Claude
Code session, so it continues the conversation rather than starting a new one.
The session is recorded as soon as Claude Code names it, not when the work cycle
finishes, so a run that crashed — or that UsageFoundry restarted underneath —
still has one to continue.

A run that genuinely never got that far starts again from the original task
instead, and says so on its page. When it had already worked, the agent is told:
the prompt opens by naming how many cycles the previous attempt ran and where its
output is — the run's own branch when it is isolated, the folder otherwise — and
tells it to read that before doing anything. There is no conversation left to
carry any of it, and an agent handed a bare task does the first thing the task
says, which is the work it is standing on.

A resume Claude Code refuses is retried once, then stops the run. On 2.1.319 it
refuses an empty, non-JSON or unreadable transcript (“No conversation found with
session ID”) and one ending in the line it writes when the model ends the
conversation (“Claude ended this conversation.”). Both stop reasons point at
*Start another like this*, not `claude --resume <id>`, which is no way back;
any other refusal names the command.

The form takes a message as well as the limits. Whatever you write is sent
verbatim as the next turn of the same conversation — that is how you keep
talking to a run after it has finished, when looking at what it built shows up
the next thing to ask for. Leave it blank and a run that was cut off mid-task is
simply told to continue.

A run that reported `DONE` is the one case where blank is not "continue": the
continuation prompt asks for `DONE` when the work is complete, so replying to a
`DONE` with it buys an immediate second `DONE` and a billed cycle that did
nothing. Blank there sends the same pushback prompt as *When Claude says the
task is done* above — re-read the task, run the tests, fix what fails — which
you can edit in Settings.

That is what the agent said, not how the run ended. A run that stopped because
it used up its work cycles is *finished* in the same green sense and said
nothing of the kind, so blank tells it to continue like any other run cut off
mid-task — the pushback would open by telling it that it had reported the task
complete, and then forbid it from starting the work it was reopened to do.

A run that ended as **Needs review** is the other case where blank is not
"continue". The usual reason you are picking one of these up is that you have
cleared whatever stopped it, so blank asks the agent to check that first and say
what it finds, rather than telling it to carry on into the same wall — and if the
wall is still there, to say what is still missing and report it again instead of
spending a cycle working around it. Write a message and yours is sent instead, as
always.

Resuming asks for the limits again, pre-filled from the run, because the usual
reason a run needs picking up is that its own limits ended it. They are totals,
not top-ups: a run that used 1 of 1 cycles needs the cycle limit raised above 1,
and the button refuses and says so rather than queueing a run that would stop
again on its first check. The time limit is the exception — it runs from the
moment it starts again, since counting the hours it spent dead would refuse
every run older than its own limit. (A run that *parks* keeps its worked
minutes; only a pick-up restarts the clock.) Everything else carries over untouched.

### Keeping a run out of the bulk pick-ups

Two controls pick up runs by the handful: the notice at the top of **Runs** after
a restart, and **Pick up N stopped** on the Fleet card. Both act on a set, so a
run you deliberately stopped is in it — and a press aimed at the other
twenty-four starts it again.

That sheet asks for two limits, a cycle count and a spending cap, and they apply
to every run in the batch. They are laid **over** each run's own rather than in
place of it: a time limit, a token ceiling or an enforcement mode you chose per
run and the sheet never asked about survives the press. And a run that would be
left with neither a cycle cap nor a time limit is refused by name and left
alone, exactly as one picked up on its own page is — the loop needs a limit that
only moves one way, and a bulk press is not a way around that.

**Set aside** on the run's page is the answer. Both controls skip it from then
on, and their counts drop by one so the number on the button is what the press
would actually start. Nothing else about the run changes: it keeps the status it
ended with and the reason it ended for, and the page carries a *set aside* chip
so it is not a decision you have to remember making.

On a run that is still going the button reads **Stop and set aside** and does
both, in that order — the run is marked first, so there is no moment where it has
finished and a bulk press could still catch it.

It is not a lock. **Resume** on the run's own page works exactly as it did, and
using it puts the run back among the others — picking a run up by name is the
decision being taken back. **Put back** does the same without starting anything.

### Running the same task again

Two ways, and the cheap one is worth knowing first.

**Start another like this** — a link in the header of any run page. It opens the
new-run form pre-filled from that run: the same task, the same workspace and
folder, the same isolation, the same limits, the same permission mode, and the
same model — the one that run was actually started with, so a copy costs what
the original did even if the default in Settings has moved since. Nothing
happens until you press *Start run*, and nothing about the original run changes.
This is not a resume — it is a new run that happens to be configured identically,
which is what you want when last week's task comes round again but you would
rather not touch the run that already finished.

**Templates** — a named, saved version of the same thing. The *Templates* card at
the top of the new-run form loads one into the form, or saves whatever the form
is currently holding under a name. Loading a template fills in every field and
starts nothing; you can edit anything before you run it, and editing the form
does not write back to the template.

What a template holds is the task, the model, the limits, how it behaves, and —
optionally — the folder. *Remember the workspace and folder* is a switch on the
save row, because both answers are right for different tasks: "update the
changelog for this project" wants a folder recorded, "run the test suite and fix
what fails" wants to be asked. A template with no folder leaves the picker alone
rather than guessing.

The **model** is a seed rather than a fixture. Loading a template fills the
*Model* field, and what starts the run is whatever is in that field when you
press *Start run* — so you can run one template on a cheaper model once without
editing the template. A template that leaves it blank names no model, and a run
from it falls back to Settings → *Model* the way any other blank field does.
Where there is no form in front of you it is inherited outright: a chat proposal
made against a template, and a workflow block naming one, both run on that
template's model. It moves what a run costs and nothing about what it may do.

Two things it does **not** do, each on purpose:

- **It does not apply a live-enforcement mode quietly.** There is deliberately no
  global "default enforcement", because one edit that turns *every* run into a
  cycle-killing run is a mistake with no undo. A template is a second way to
  inherit that choice, so a template carrying *Stop mid-cycle* (or *Stop, then
  resume*) says so in a banner above the form — worded as "stops cycles in
  flight", with "carries on next window" added for the second — and the banner
  carries a button, *Let the cycle finish instead*, that puts it back to the mode
  that loses no work. Same for `bypassPermissions`,
  which gets the danger banner it gets everywhere else.
- **It does not let you save something that cannot run.** A template with no
  cycle limit and no time limit is refused when you save it, with the same
  message `POST /api/runs` would give — the point of validating twice is that the
  error arrives while you are still looking at the form that caused it, rather
  than the week you finally use the template.

A template is form input and nothing more. It holds no folder, blocks no run,
occupies no concurrency slot, and deleting one cannot affect anything that has
already started — a run copies every value it needs the moment it is created.

---

## Watching every running run at once

**Live**, beside **New run** at the top of **Runs**, opens `/runs/live`: one tile
per running run, each with its task and folder, the model it is on, the work cycle it is on against
its limit, how long it has been running, what its finished cycles cost, what
Claude Code's own telemetry has counted of the cycle in flight, how full its
context is (a Codex run's against its window; a Claude run's as a plain figure,
with no limit drawn, because nothing here knows its model's window), and the last
fifty lines of its log. Tiles come and go as runs start and stop, without a reload.
The badge on the button counts the runs going now.

The two money figures are never added together. **Spent** is what finished
cycles reported; **Telemetry — first-party** is the cycle in flight, and says
**none reported this cycle** for a run whose CLI exports none — any run, unless
**Let agents report per-request cost over OpenTelemetry** is on in **Settings**
or the run has a spending limit enforced mid-cycle.

Open a tile's task for the run page, which has the whole
log and the controls.

---

## Finding a run you have already done

**Runs** is three lists, and only the third one reaches the whole history.

The two at the top are what is happening now: runs in flight, then runs that
finished in the **last 24 hours**. Both are the four-second poll and neither is
filtered — they are the page's answer to "what is the fleet doing", and they stop
at that boundary.

**Older runs** is the fold underneath, and it asks the server. It carries its own
**Search** box — matching the task text, the folder and the run id — and segments
for how a run ended: All, Completed, Needs review, Stopped, Failed, Blocked. Both
narrow **every** matching row rather than the newest page of them, which is the
distinction worth knowing: *Failed* means the failed runs, not the failed runs
among the newest hundred. The count on the fold and the `1–100 of n` under the
list are counted over the whole table, so the list can say what it is a slice of,
and **Previous** / **Next** walk it a hundred rows at a time.

A run sits in exactly one of the three at any moment. The 24-hour boundary is
rounded down to the minute, so a run can stay one list too high for up to a
minute after it crosses — that is by design, and it is why the fold does not
re-request every four seconds.

If a search matches nothing the fold stays open with a **Clear filters** button
in it. A fold that vanished with its own filter would take away the only way back
out.

**`⌘K` reaches a run the list has not got to.** Type part of a task, a folder or
an id and quick open asks the server, so a run further back than the newest
hundred comes back — it could not before, and the empty list it used to give read
as "no such run exists". Each result reads `id · task`. With nothing typed it
offers the six newest runs, the panes and your workflows. It navigates and
nothing else: no run starts, nothing is approved and nothing is stopped from
there, because a keystroke away from spending money is what every approval gate
in this app exists to prevent.

**A run's own log has a filter.** On the run page, **Find in this log** narrows
by text and **Show** narrows by kind — everything, what the agent said, tool
calls, this app's notices, or warnings and failures. Two things about it are
worth trusting rather than checking: *Tool calls* includes the calls that
**failed**, and *Warnings and failures* catches a parked or blocked status line
and not only tool errors. The header count reads `n of m lines` while a filter is
on.

The one limit: it searches the log **on the page**, and a long run's log is
replayed with a cap. If the replay was cut, the field says so underneath while a
filter is on, naming how many earlier events were never sent — nothing in them
can match. The whole log is in the database either way.

---

## Two runs, one project

Several runs can be in flight at once. What happens when two of them want the
same folder depends on whether that folder is a git repository.

**A git repository — they run in parallel.** Each run gets its own `git worktree`
on its own branch, under `.uf-worktrees/` beside the repository, and works there.
Your own checkout is never touched while the run works: your uncommitted changes
stay yours, and you stay on your branch. When it finishes, the run page shows
what it changed and can bring the branch home — see [Reviewing and landing what a
run did](review-and-land.md).

Two consequences worth knowing before you rely on it:

- A worktree starts from your **last commit**. Uncommitted work is not carried
  over, and neither is anything gitignored — no `node_modules`, no build output.
  Your `.env` files are copied across (configurable in Settings) so the first
  command does not fail on a missing variable; everything else the agent installs
  itself. Checkouts are reused between runs, so that cost is paid once per slot.
  A pattern can name a path as well as a filename — `apps/web/.env.local` — and
  a repository can have its own list under **Per-repository overrides**, which
  replaces the global one for that folder and everything under it. When nothing
  is copied the run log says which of the three happened: nothing to seed, a
  list that matched none of the gitignored files that are there, or files it
  matched and the run left out — refused for a symbolic link or failed to copy —
  each named in a line of its own below.
- Work the agent leaves **uncommitted** stays in the worktree and never reaches
  your branch. That is why the isolated-run preamble tells it to commit as it
  goes — keep that instruction if you edit the wording.

A checkout under `.uf-worktrees/` is usable **from inside the container only**.
`git worktree` records an absolute path to its gitdir, and the container knows
your repository as `/workspace/…` while you know it as whatever you mounted — so
`cd`-ing into one of those directories on the host gives you `fatal: not a git
repository`. Nothing is lost: the *branch* lives in the real repository, which is
what the handoff card hands you. The same asymmetry runs the other way, so a
worktree **you** created on the host is not usable by a run either, and the
folder picker will say so rather than offering isolation. Two habits follow from
it: review the branch from your own checkout, not by opening the worktree, and do
not run `git worktree prune` on the host while a run is in flight — from there
those registrations point at paths that do not exist.

**Checkouts are a bounded pool, and running out refuses the run.** A repository
gets up to 64 slots under `.uf-worktrees/`, reused between runs — but a checkout
left holding uncommitted work is never reused, because reusing it would destroy
that work, and nothing clears one on its own. So the pool only shrinks: every
run interrupted mid-cycle retires a slot until you commit or purge what is in
it. When a repository has none left, a run that asked for isolation is **refused
with a sentence** naming the repository, the store and what took the slots. It
is not quietly moved into your own checkout — that would put an agent on your
current branch, unable even to commit, which is the one thing isolation is for.
The **Branches** page lists slot pressure per repository as soon as the first
checkout is retired, with each one's uncommitted path count, so this is visible
long before it stops a run. Commit or purge from that page to free them.

You can turn this off per run with **Where Claude writes → This folder** (the
other option is *Own branch*), in which case it behaves like the case below.

**Anything else — they take turns.** A plain folder has no repository to branch
from, so a second run on it is **queued**, not refused, and starts on its own when
the folder frees up. The folder picker marks what is busy and what is waiting, and
the run page shows a queued run's position in line.

The folder is not the only thing a queued run can be waiting for, and the page
says which of the three it is rather than assuming. **Its folder** is the case
above, and the only one with a position in line — "3 runs ahead", or "next up"
when what holds the folder is the run currently in it. **A run slot** is
`Settings → Runs → Runs at the same time` being full: the folder is free and
nothing is ahead of it, so the page names what is running against the ceiling
("waiting for a slot — 4 of 4 running") instead of a position that would always
be zero. **New work being held** is the fleet-wide pause on the Runs page, which
outranks both — nothing starts while it is on, whatever the folder and the cap
are doing.

"The same folder" is more inclusive than string equality, deliberately: a run
started on the **whole workspace** holds every folder inside it, two workspaces
pointing at one directory count as one, and on macOS a name differing only in case
is the same folder. Queueing is strictly first-come — a run waiting on the whole
workspace is not overtaken by smaller runs submitted after it.

A server restart closes a run out so it cannot hold its folder forever:
`stopped` after a clean shutdown, `failed` after a crash, and only the crash's
stop reason can name the command that picks the session back up by hand:
`claude --resume <id>`, or `codex resume <id>` for a Codex run. Queued runs are
cancelled, not started later, so nothing spawns unattended from a forgotten
prompt.

### Budget policy

| Rule | Behaviour |
|---|---|
| `maxIterations` | Cap on iterations. `null` disables it, but only alongside `maxDurationMinutes`. |
| `maxRunCostUSD` | Stop when this run's own spend reaches it. `null` disables it. |
| `maxDurationMinutes` | Cap on the minutes the run **worked** — wall clock since it started, less every window it sat out. `null` disables it. |
| `maxWeeklyFraction` | Stop at N% of the weekly window (cost-denominated). **Needs a reading** — Anthropic's own percentage, or a ceiling you set. Always ends the run. |
| `maxSessionFraction` | Stop at N% of the 5-hour window (cost-denominated). **Needs a reading**, as above. Parks the run instead under `live-resume`. |
| `enforcement` | `between-cycles` \| `live` \| `live-resume` — when a tripped rule is acted on. Under `live-resume` a run also parks when **Claude itself** refuses a cycle for want of allowance, which needs no fraction and no ceiling. |
| `continueAfterDone` | Ignore the agent's `DONE` and send it back to the same task. |

A fraction guard with **nothing to read** — no ceiling set and Anthropic's own
percentage unavailable — is refused when you start or reopen the run, where you
can do something about it. It never ends a run that is already going: on a stock
install that reading is the account's own percentage, which is discarded after an
hour without a fresh answer, so acting on its absence would turn an unreachable
host into every fraction-guarded run in the install stopping at its next cycle
boundary. Every cycle records that the guard could not be read and that the run
carried on under its remaining guards — and *every* guard that can be read is evaluated
before that verdict is returned. That ordering is the whole of it: the
unenforceable weekly guard used to answer first, so a run at 97% of a 50%
5-hour guard spawned another cycle anyway, under a log line about the weekly one.

`maxRunCostUSD` is the one guard that needs **no ceiling** — it is absolute. Use
it on day one, before you have enough history to calibrate.

The loop always needs a **monotone terminus**: at least one of `maxIterations` or
`maxDurationMinutes`. Those two are the only quantities that move one way and
keep moving — this run's own spend stops accruing the moment a cycle is killed
before it could report, and both window fractions can fall. A policy with
neither is refused at creation, and refused again as `no_terminus` if it reaches
the guard by some other route.

### A work cycle that goes quiet

Every rule above bounds what a cycle *spends*, and none of them bounds a cycle
that has stopped doing anything at all. A `claude` wedged on a socket read never
exits, so nothing in the run loop ever comes back: the run sits at *running*,
holding its folder against every other run in that project, its checkout, and one
of your concurrent-run slots, until the container is restarted.

So a cycle also has a deadline — **Settings → Unattended runs → Silent cycle
limit**, two hours by default. It measures *silence*, not duration: the clock is
the time since Claude Code last printed anything, and any output resets it. A
cycle that is still reporting is working however long it takes, which is why a
run is never ended for taking its time here — ending one for the time it has worked is
what `maxDurationMinutes` under `live` enforcement is for. The default is
generous on purpose, because the stream is silent for the whole of one model turn
and the whole of one tool call: a run whose test suite takes an hour is silent for
an hour and perfectly healthy.

When it fires the child is signalled the same way *Stop* signals one — `SIGINT`
first, so the cycle may still report what it cost — the run ends as **failed**
with a stop reason naming the deadline, and its folder and checkout go to
whatever was queued behind it. It cannot be switched off; the shortest it can be
set to is five minutes.
