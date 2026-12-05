# UsageFoundry documentation

[← Back to the project README](../README.md)

## Start here

- **[Installation and setup](install.md)** — Docker, signing the container in,
  required environment, Linux `UF_UID`, multiple workspaces, GitHub access, and
  finding a field on the Settings page without losing an unsaved edit.
- **[Backup and restore](backup-and-restore.md)** — every run, every cost, every
  workflow and every schedule is one file in one volume with no second copy.
  How to snapshot it while runs are working, how to put it back, and why `cp`
  is not a backup here.
- **[Updating from GitHub](updating.md)** — Settings › Updates, the program on
  the host that does it, what needs approving in a terminal, and going back.
- **[Limits and accuracy](limits-and-accuracy.md)** — the two unrelated things
  called "your Anthropic limits", what the subscription view cannot see, where
  percentages come from, and how exact each figure is. **Read this before
  trusting a number.**

## Using it

- **[Runs](runs.md)** — the run loop, the guarantee stated honestly, budget
  policy, the **Needs review** ending an agent asks for when it cannot finish,
  picking a run back up, finding a run afterwards — the paged history, `⌘K` and
  the log's filter — and two runs on one project.
- **[Workflows](workflows.md)** — saved graphs of blocks, orchestrator blocks
  that decide what to run, merge blocks that land it, inputs filled in at Run,
  whole-graph budgets, and schedules.
- **[The orchestrator chat](orchestrator-chat.md)** — a conversation that
  proposes runs, workflows, schedules and starts of a saved workflow; nothing
  it writes starts until you approve it.
- **[Taskboard](taskboard.md)** — a backlog of briefs that start nothing on
  their own, what a claim is and is not, and the switch that lets a run complete
  the task it was given and file what it found.
- **[Reviewing and landing](review-and-land.md)** — diffs, the on-demand
  reviewer, AI conflict resolution, the merge queue, and branch cleanup.

## Under the hood

- **[Architecture](architecture.md)** — module map and incremental transcript
  parsing.
- **[Process maps](visuals/README.md)** — the journeys through the app drawn as
diagrams: how a run starts, what the orchestrator chat does before it proposes,
  what one work cycle does top to bottom, how a task gets closed, and where a
  run ends. Mermaid sources render on GitHub; `visuals/how-the-foundry-works.html`
  is a bundled single-page version, regenerated with
  `node docs/visuals/build-visuals.mjs`.
- **[Security](security.md)** — what the container holds and what is scoped away
  from whom.
- **[Verification log](verification.md)** — indexes `verification/`, one file
  per area, recording what has been exercised by hand against a real CLI and
  an explicit list of what has **not**. The security and sandboxing files are
  indexed on a second page,
  [verification-security-and-sandboxing.md](verification-security-and-sandboxing.md).
- **[Interface defects](interface-defects.md)** — every interface defect found,
  and the class of check that could have caught it.
- **[A fourth ending: `needs-review`](needs-review.md)** — **a design record, not
  a reference.** The feature is implemented and the durable description of it is
  [Runs](runs.md) plus `docs/agent/`; this is the argument behind each decision,
  and it warns in its own first paragraph that every line reference in it has
  drifted. Read it when you want to know *why*, not *what*.

For the reasoning behind the load-bearing design decisions — why a window is
derived rather than rounded, why a guard charges unpriced models a fallback
rate, why the folder claim has no `await` in it — see [`CLAUDE.md`](../CLAUDE.md)
in the repository root.

**Not here, deliberately.** Two kinds of document used to sit in this directory
without being listed in it, which read as an operator page nobody had indexed:

- The **UI density audit** is a brief written for build runs, all five of which
  have landed. It is `docs/agent/ui-density-audit.md`, an index over
  `docs/agent/ui-density-audit/`, beside the invariant it
  settles — `docs/agent/conventions.md` cites it as the reasoning behind the
  closed grouping vocabulary.
- The **external validator** pitch and the baseline measurement it rests on are
  no longer in the tree: 36a0416 moved the implemented proposals out to the
  operator's Knowledge Vault as summary notes, and the files as written are
  `git show a74a1bb:"proposals/implemented - ExternalValidator/README.md"`
  (`external-validator.md` and `validator-baseline.md` beside it). A
  validator has since shipped, in a shape that pitch argues against — the
  operator's half is *Checking the work before the task closes* in
  [`taskboard.md`](taskboard.md) and the reasoning is in
  `docs/agent/taskboard.md`. Both documents are kept as they were written: they
  are the argument the decision was taken against, and its README says where the
  two diverge.
