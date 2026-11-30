# Dreaming: what recurred, and what was written about it

> Each paragraph records a correctness or safety decision whose violation is
> silent — nothing throws, nothing fails to typecheck, and the page looks right.
> **Read before editing `src/lib/dreaming.ts`, `src/lib/dreamingLedger.ts`,
> `src/lib/dreamingLanding.ts`, `src/lib/dreamingRun.ts`, `src/lib/dreamingProjects.ts`,
> `src/app/dreaming/`, or `src/app/api/dreaming/`.**
> The reasoning behind the shape is `git show a74a1bb:"proposals/implemented - Dreaming/"`, whose figures every
> constant here comes from.

This file is an index. Each line below is the lead claim of one paragraph, and the paragraph itself is in the topic file its heading links to. A paragraph that only goes on with the rule above it (its figures, its limits, the tests that pin it) has no line of its own.

## [Two halves, the corpus, signatures and the write policy](dreaming/halves-and-write-policy.md)

- Two halves, and only one of them can be wrong.
- Why the corpus is the error slice and not the day.
- The write policy is the feature, and its number is measured rather than chosen.
- A signature is a string, not a cause, and every surface has to say so.

## [The scan: days, its memo and deduplication](dreaming/the-scan.md)

- A day is the operator's day.
- The scan keeps its own cache and must never ride `scanUsage`'s.
- The scan memo holds each observation's instant, never its day.
- There is no eviction bound on the scan memo and that is deliberate.
- The scan deduplicates on the record, never on the signature, and the distinction is load-bearing.
- The scan drops the host's REPL `exists()` probes before it counts them, on board task 444d4779's 2026-11-30 recount.

## [The ledger: claiming, reconciling and retracting notes](dreaming/the-ledger.md)

- The ledger is the retraction mechanism, and that is why the feature can ship.
- What a person retracts with depends on the vault, and the Settings notice says both.
- Signatures are claimed before the run writes, not after it reports.
- `reconcileDreamingNotes` is keyed on the run and never on the night.
- `reconcileDreamingNotes` maps `NOTE n` on the stored `prompt_item`, never on a row's position among the run's rows that are left.
- An item's row records the note the item is about, never the hub that links it.
- Rows attached before that change are repaired once, by a pass that is not `reconcileDreamingNotes`.
- `recordNight`'s `selected` is sticky.
- A night's `outcome` is its decision and never its run's ending; the Nights tab reads the ending from `runs` at list time.

## [The writer: a run, its spend limit and its prompt](dreaming/the-writer.md)

- The writer is a run, never an assist.
- `dreamingMaxCostUSD` has no way to express "no limit".
- Everything the licence rests on lives in `buildDreamingPrompt`, which is why it is pure and tested.

## [The project pass: a note per repository, from its runs' reports](dreaming/project-pass.md)

- The project pass grows one vault note per repository from the reports of runs that finished there, and it rides the error half's night.
- It deduplicates on the run, never on what a report says.
- A repository's runs are shown newest first, twenty a night, from the last seven days, and the rest age out.
- The note is found by its `repo:` field, which is the only link between a run and its project's note.
- The prompt is the enforcement, as on the error half, and five of its sentences are asserted in `dreaming.test.ts`.
- Closed board tasks are read beside the reports, with a key of their own.
- A task that names an earlier one is shown that task, and a regression the writer reports goes in the note's `## Keeps breaking` section.
- A regression whose fixes changed no test file gets a board task for one, and the app files it, not the writer.
- Each repository's Claude Code auto-memory is folded into its note, because runs no longer load it.
- A night's prompt is fitted under one argument's limit before anything in it is claimed.
- What this does not cover.

## [Landing: a night on a branch, and when its signatures are claimed](dreaming/landing.md)

- A night is isolated whenever its vault can be, and where it cannot be nothing changes.
- The signatures are claimed when the branch lands, never when the run starts.
- One night's branch is in flight at a time, and the next night refuses while it is.
- The minute tick tries a branch once, and the next night tries again.
- A stopped night is not landed for the operator.
- What reaches the queue is `enqueue` with `autoResolve: false` and the operator's `landStrategy`.
- What this does not cover.

## [The nightly clock](dreaming/the-clock.md)

- The clock copies three of `schedules.ts`' rules and each was learned expensively.
- The cursor is an instant and never a day, and this is the fault that would have stopped the feature dead.
- Enabling the setting arms the clock, because `startDreaming` at boot alone was a switch with no timer behind it.
- A night refuses while the previous one is still running.

## [The pane, its row in the sidebar, and `list_recurring_failures`](dreaming/the-pane.md)

- The pane must keep three kinds of nothing apart.
- The pane does not poll.
- Both lists on the pane say when they are cut.
- The orchestrator reads both halves through `list_recurring_failures`, and the rules above follow it there.
- A night whose notes are on a branch is "waiting to land" on the pane until the branch is in the vault.
- A reason that moves by itself is drawn as of the read, and is never drawn as where the night ended.
- The pane is the eleventh row, directly under Knowledge, and `Pane.shortcut` is optional because of where that leaves the digits.

## [Steering agents to consult the vault](dreaming/vault-skill-steering.md)

- Steering an agent to consult the vault is cheaper than letting it investigate, and the steering belongs in the skill rather than in every prompt.
