# The orchestrator chat

[← Documentation index](README.md)

Filling in the run form once is fine. Filling it in eleven times, once per open
GitHub issue, is the part nobody does. The **Orchestrator** page is a chat that
can read your issues and propose a run for each one — and then stops, because
proposing and starting are deliberately different things here.

Ask it something like *"check the open bugs on acme/api and propose a run for
each one that has a reproduction"*. It will list your folders, run `gh issue
list`, and write one proposal per issue into the panel beside the conversation.
Nothing is running at that point. You tick the ones you want and press Approve,
and those become real runs — queued behind whatever is already working, under
the concurrency limit you already set.

**A proposal carries a task, not a policy.** This is the whole reason the feature
is safe to have. Every guard a proposed run will start under — its budget, its
work-cycle limit, its permission mode, whether it gets its own checkout — comes
from something *you* wrote: the **template** the proposal names, or, when it
names none, the **default guard set** under Settings → Run defaults. The chat
picks which of those applies and what the work is; it cannot set, raise or
invent a single guard, and there is no field on a proposal that would let it.
Every proposal card says which guard set it will run under, spelling the
untemplated one out in full — an approval gate that does not show what is being
approved is a gate that gets clicked through.

**The prompt is the exception, deliberately.** Prompt text is the half of a run
a model may write. So a proposal can rewrite the template's prompt for that one
run when the template nearly fits — the card marks it — and `save_template` can
save a new template for reuse. Rewriting a template you already have is a card
of its own, showing the template's name, prompt and model as they are and as
they would be: every workflow that names the template would otherwise start its
next run with text you never read, scheduled ones included. Approving writes
exactly what the card shows, and is refused if the template was edited since.
Neither can touch a guard: a new template takes your default guard set, and an
existing one keeps the guards it already has.

**It can also pick the model, and that is not a guard.** A proposal can name one
— `sonnet` for a mechanical sweep, `opus` for something hard — and
`save_template` can name one on a template it saves or proposes rewriting. The
card says which, whenever the chat named one, because what it displaces is your
own default under Settings → Run defaults. It moves what the run *costs* and nothing about what it may do:
the budget, the work-cycle limit, the permission mode and the checkout are still
yours, and a run's spend lands in the same meters whatever model produced it.
Where the chat names none, the run takes the template's model, then your
default — which is what happened before it could name one at all.

**The approval is per batch and there is no way to turn it off.** Not a setting
left switched on by default — there is no setting. The route takes the explicit
list of proposals the page was showing when you clicked, so anything the chat
added in between is not swept into a decision you did not see.

**It can order runs against each other.** A proposal can carry a short label and
say it starts after another proposal in the same conversation — *on-success*
(only if that one completed) or *on-finish* (once it is out of the way either
way), optionally carrying on that run's branch so the second agent opens with the
first one's commits already there. Ask for *"fix it, then a separate run that
adds the regression test on top"* and you get two cards, the second saying what
it waits for. Approve them in the same click: the batch is created in dependency
order, and a dependent approved on its own is failed by name rather than started
with nothing in front of it. That last part is the point — a run told to wait and
started immediately is indistinguishable from a run that was never told, and both
agents then work in the same checkout in whatever order the queue felt like.

**It can correct a card it has already proposed.** If the chat gets something
wrong and notices — the wrong folder, a task that reads badly, a dependency it
meant the other way round — it can replace the card in one move rather than
waiting for you to reject it and asking again. The replaced card does not
disappear: it moves to **Decided**, marked `superseded`, with a line naming the
card that took its place, so scrolling back shows what was proposed and what
happened to it. It cannot be approved, and it is not counted anywhere as
waiting. If you press Approve on one anyway — your screen was a few seconds
old — the click is refused and says so, and nothing starts.

**It can propose a whole workflow, and approving one saves it.** For work with a
shape worth keeping — a nightly sweep, a fix/review/land chain, a per-repository
routine — the chat can write a [workflow](workflows.md)
rather than a handful of runs. The card lists every block with the guard set it
runs under, where it runs, what it waits for, how many runs any deciding block
may start and whether any merge block may pay to reconcile a conflict.

Approving it **saves the workflow and starts nothing**. You press Run on it
yourself, after opening the graph if you want to. That is deliberate, and it is
the same argument as everywhere else here: an orchestrator block's runs start
with nobody looking *because you fixed its folder, its guard set and its fan-out
cap when you saved the graph* — and a graph a model wrote has no such person in
it. Saving rather than starting puts one back, so two separate decisions of yours
stand behind every number in it before an agent exists.

One consequence worth knowing: the chat cannot set a **workflow budget**, for the
same reason it cannot set any other guard, so a workflow it proposed is saved
without one. It runs by hand exactly as it is; putting it on a
[schedule](workflows.md#on-a-schedule) needs a budget, which you add in the
editor. The card says so.

**It can propose a schedule, and approving one is the exception worth reading
twice.** Ask for *"run the dependency sweep every Monday at nine"* and you get a
card naming a workflow you already saved, how often, and in which time zone.
Approving it puts that workflow on a [schedule](workflows.md#on-a-schedule), so
it **starts itself at every occurrence with nobody present**. The chat can only
propose one for a workflow that already has a workflow budget. That budget, and
every block's guards, are what bound each start, and the chat can set neither.
The card shows the first start in your own time, so a schedule written in the
wrong zone is visibly an hour out before you approve it. It also shows the limits
each start runs under and any schedule this one replaces. A paused schedule stays
paused. If the workflow loses its budget before you click, the card says approval
will be refused, and it is.

**It can propose starting a workflow you saved, with its inputs filled in.**
If a [workflow](workflows.md#inputs-filled-in-at-run) asks for inputs at Run,
the chat can write them for you. Ask for *"start the triage workflow for issue
12"* and you get a card marked **start workflow**. It names the workflow, the
saved folder it would work in, and every input in full. An input the chat did
not write is marked *saved default*, so you can tell your own text from the
chat's. If the workflow has no workflow-wide limit, the card says so.

**Approving that card is you pressing Run**, and its agents start at the
click. The workflow starts exactly as it is saved: its blocks, templates,
guards and limits are its own, and the chat can set none of them. All the chat
wrote is text, which goes into the blocks' tasks and standing instructions and
nowhere else, and a choice among the folders you saved. The press is listed on
the workflow's page like any other, marked "you, from a chat proposal", and its
instance page shows the inputs it was started with.

Three things are refused, and the card says so before you click:

- **A workflow with no inputs.** The chat can only propose starting one that
  asks for some. This keeps the rule above intact: a workflow the chat wrote
  has no inputs until you open it in the editor and add one, so the chat can
  never write a graph on one card and start it on the next. For any other
  workflow, press Run on its own page.
- **A workflow with a deliver block.** It pushes branches and opens pull
  requests, and a tick in a list is not where a publish is agreed to.
- **Values or a folder that no longer fit.** If the workflow is edited or
  deleted while the card waits, so that an input the card names is gone, a
  required one has no value or the chosen folder is no longer saved, approval
  is refused and the card is marked failed.

One more case is not a failure. If the workflow cannot start *right now* — an
earlier press is still working in that folder, a window is past the workflow's
limit, the install limit is reached — the card **stays waiting** and the page
says why. Approve it again once that has cleared.

The other places runs start without a click are a schedule you approved and a
workflow's [orchestrator block](workflows.md#a-block-that-decides-what-to-run),
and neither is this gate switched off. Both are the same gate moved. For a block,
you approved a graph that already named the folder, the guard set and the largest
number of runs the block may ever start. The chat has none of those fixed in
advance, which is exactly why it stops at a card.

**What the chat itself may do: anything, and it is told not to.** It runs with no
tool allowlist at all — every tool the CLI has, this app's own alongside them —
because the job of an orchestrator is to find out enough to propose good work,
and the allowlist this replaced (this app's tools, `Read`/`Glob`/`Grep`,
read-only `gh`, three `git` subcommands) refused every question it had not
anticipated: a build log, a CI run, `gh api`, `git -C <path> log`. A proposal
written without looking is still a proposal you then approve.

So the limit is the instruction rather than the mode. The system prompt says its
job is to look and propose: read code, read issues, run whatever tells it
whether something is broken — and not to edit a workspace, commit, push, or act
on anything on GitHub, because a task small enough to just fix is a proposal that
says it is small. Everything else that bounds it is unchanged and is not a matter
of instruction: nothing it can call starts a run, its MCP surface is only this
app's, its credential dies with the turn, and `chatTurnBudgetUSD` caps the spend.
The cost of the trade is worth stating plainly — the chat can now write into a
checkout you also work in, and the GitHub token in its environment authenticates
writes as well as reads.

**It can look before it proposes.** `get_usage` gives it the 5-hour and weekly
windows, so it can tell you that approving ten runs into a nearly-spent window
means ten runs that stop on their first guard check. `get_run` gives it any run's
log, spend, status and the list of files that run changed, so "why did that one
fail, and what should we do about it" is a question it can actually answer.
`list_past_proposals` shows it what your *other* conversations proposed and what
became of each, so it can notice work you already rejected, or work that already
ran and failed. A rejection records no reason, so the chat cannot know why you
rejected something unless it asks. `list_recurring_failures` shows the tool
failures that keep coming back across sessions and the notes the **Dreaming**
pass wrote about them, so a brief can point a run at what is already known.

**It sits beside the Project manager.** `/projects` shows this same panel beside
the list of checkouts — the latest conversation, with New chat and a link that
opens it in Orchestrator — and each row has **Ask the orchestrator**, which writes
a message naming that project into the composer for you to send. `list_projects`
gives the chat the page's own reading, so it and the page agree about what is
unmerged and what a push would send; ahead and behind are as of the last fetch,
and it says so. It can explain those and propose runs for what needs an agent — a
rebase, a conflict, a review before landing. It cannot push or fetch: those stay
the Push and Fetch buttons on `/projects`, and Land on `/branches`, and the chat
is told to send you there rather than run `git push` itself, which the token in
its environment would otherwise let it do.

The one tool that is narrower than the rest is `get_run_diff`, which returns
**patch text** and only for the runs this conversation proposed, including the
runs of a workflow it proposed starting (for a workflow block: the runs of its
own instance). A capability token *is* its holder's
identity, so nothing on the server can tell the chat's own turn from an agent
that read the token out of the config file of a turn in flight — and where a
work cycle is confined to the folder it started in, an unscoped `get_run_diff`
was the source of every repository this install has run against. For any other
run the chat still has `get_run`'s file summary, and it can read the folder
itself.

**A turn that is not going to finish can be stopped.** While the chat is
working, **Stop** appears beside Send. It signals the process answering — and
everything that process started, the same ladder a run's Stop button uses — and
fails the turn out with "you stopped this message", so the thread is usable
again immediately. It is a way to *end* a turn, never a way to send around one:
the chat still refuses a second message while a turn is in flight, which is what
stops two billed children on one conversation.

There is a deadline under it as well, and it is on **silence** rather than on
how long the turn takes. A turn may run for as long as it keeps producing
something; one that has produced nothing for fifteen minutes is stopped, by the
process watching it and, failing that, by a sweeper that reads the row rather
than waiting on the child — so the bound holds even when the child dies in a way
that never reports back, the case where the only recovery used to be restarting
the server and stopping every run in flight to clear one thread. The line beside
"Thinking…" says how long ago the turn last said anything, which is the figure
worth watching: a turn that answered four seconds ago is working, however long it
has been going. What bounds a long turn is money — the per-turn limit in
Settings, and the install's own ceiling, which is re-asked while the turn runs.

An API error the turn hits — an overloaded upstream, a rate limit, a dropped
connection — is Claude Code's to retry, and most clear by themselves. If one
ends the turn, the error is what the thread reports, because waiting is the
right answer to an overloaded upstream and it is not the right answer to an
expired credential. Nothing is resumed or re-asked automatically either way: a
chat turn is a question you put minutes ago, and re-asking it unattended is
spend nobody is present to want.

**It costs money, and the cost is shown apart.** A chat turn spends against the
same 5-hour window as everything else. It is refused outright when that window is
already past the ceiling you configured, and `chatTurnBudgetUSD` (default $2,
blank for none) caps a single turn. What it has spent appears on the chat page
only — never added to a run's spend and never to the dashboard meters, the same
separation reviews already get.
