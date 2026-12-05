# Isolation, branch chains, landing and the merge queue

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing src/lib/land.ts, mergeQueue.ts, and resolveIsolation/ensureWorktree in orchestrator.ts.**

Each paragraph now lives in the topic file its heading links to: find the rule by its claim below and open that one file. A line number cited elsewhere as `docs/agent/isolation-and-landing.md:N` counts lines of this file before it was split on 2026-09-27; each entry ends with the line its paragraph started on at the split, and a citation older than that may be off by a few lines. A paragraph that only goes on with the rule above it (its figures, its limits, the tests that pin it) has no line of its own, and a bolded step or sub-claim under a lead is listed beneath it.

## [Worktrees, seeding and slots](isolation-and-landing/worktrees-and-branch-chains.md)

- An isolated run works on a branch, and a worktree contains committed work only. (was line 20)
- The merge target is recorded, never assumed. (was line 58)
- Work an agent left uncommitted goes onto its own branch, and nowhere else. (was line 62)
- A checkout on the run's branch is adopted as it stands only once git is known to have finished writing it.
- A fresh run whose branch already exists checks it out again only while it still points at the commit the run started from.
- A null `isolation` means isolated-but-not-yet-planned, and every reader of the column takes it that way.
- `repo_root` is the repository a checkout was cut from, and is null on a run that was not given one.
- A slot outlives the run that worked in it, so anything read from one has to prove the slot still holds that run's branch first.
- The new-run form says a run will not get a checkout of its own before it starts, from the probe's own test.
- No agent may prune git's list of worktrees, and an isolated run is told the operator's checkout is not its own.

## [Branch chains](isolation-and-landing/branch-chains.md)

- A run can be told to carry on the branch its dependency was working on, and what it claims is the branch rather than the checkout. (was line 8)
- A continued branch takes the chain's base, never the predecessor's tip. (was line 10)
- The chain claims a branch, not a slot, and that is what makes an unrelated run taking the checkout harmless. (was line 12)
- A handed-over checkout keeps what the predecessor left uncommitted, and says how much. (was line 14)
- A continuing agent is told whose commits it is standing on. (was line 18)

## [Land and the verify gate](isolation-and-landing/land-verify-and-deliver.md)

- The tool does now merge, and every protection the old "never merges" rule bought is a check in `land.ts` rather than a caveat. (was line 22)
- The check in front of Land, and what an empty one means. (was lines 69–81)
- The check is per repository first, and the install-wide one is only what a repository did not name; a Dreaming night's land goes through it.
- Which tree the check runs in is the whole of whether it checks anything. (was lines 83–97)
- A slot a later run took over is switched to the branch for the command, by Land and Deliver as by a review block.
- Land is withheld on the gate's refusals that need no command run, and the card says why.

## [Commit trailers: which run wrote this](isolation-and-landing/commit-trailers.md)

- Every commit on a run's branch used to carry the one identity the container is configured with, and now names its run, tasks, night and model in its message, and never in its author.
- Two routes, split by who makes the commit.
  - The app's own commits take their trailers where they are made.
  - The agent's own commits are stamped by this server after the cycle that made them.
- Never git's trailer machinery: no `--trailer`, no `git interpret-trailers`.
- The app's own commits are written under the operator's identity, and a repository with none refuses them saying what to set.
- Why not a hook, and why not at land: a stamp changes SHAs, and a review's `head_sha`, a verify proof and `squashBase` all read one.
- What `stampBranchCommits` never rewrites.
- What it cannot cover, and what says so.
- The stamp changes SHAs, so it runs where no SHA has been read.

## [Another git process in the operator's checkout](isolation-and-landing/another-git-in-the-checkout.md)

- A land that meets another git process's lock is asked again, from a fresh read, four times in all, and only over a checkout proved as it was.
- The abort that takes a refused land back is asked again on the same terms.
- A merge open in the checkout refuses the land and halts the queue, and nothing here aborts it.
- The waits are not a clock on the land.

## [Who may land a branch](isolation-and-landing/who-may-land-a-branch.md)

- One branch, one Land button: the last run on it, and only once nothing behind it can still commit. (was line 16)
- A branch a live pass of a workflow loop is working on may be landed by that pass's own merge block and by nothing else, and every other refusal names the pass. (was line 52)

## [A verify command on a slot a later run reused](isolation-and-landing/review-verify-command.md)

- A review block's verify command takes the same two steps, and nothing about the slot is read twice.
- A slot a later run reused is switched back to the run's branch for the command, and put back after, because the block judges when every branch has finished and by then the early slots are somebody else's.
- Anything that stops the switch refuses with the original sentence and says why nothing was switched, and nothing unrun is approved.
- The borrow is exclusive, and the writers it keeps out are the reason, not a convenience.
- The exclusion runs from the other side too, because `holdSlot` and `borrowSlot` only keep out what asks them (decided 2026-10-20, board tasks 92ffa0e0 and f6983243).
- A pass is not recorded over a tree something wrote to.
- The switch back is best effort and never a verdict.
- What the check still cannot tell from the work.
- Options not taken, and why, for whoever reopens it.
- Land and Deliver switch a slot a later run took over, as the block does (decided 2026-10-08, board task 4b2c2080; a concurrency change).
  - The card says what the press will do.
  - A press during another's switch is refused, not waited for.
  - The merge queue is unchanged.
  - The `landing` claim and the borrow compose without a cycle.
  - The switch is undone before anything is merged.
  - Two runs whose slots hold each other's branches are refused, not worked around.

## [Deliver, and what may leave](isolation-and-landing/deliver.md)

- The other exit. `deliverRun` pushes a run's branch and opens a pull request on the checkout's GitHub remote. (was lines 99–124)
- Deliver decides on every URL its push goes to, never on the fetch URL, and reads them again after the verify gate.
- The push carries the branch and nothing git's config adds to it.
- A workflow's deliver block is the second caller, and it asks nothing the button does not.
- Deliver refuses a branch that can still move, in Land's own words.
- The Land card offers it once, and states every refusal instead of discovering one. (was lines 149–165)

## [A seeded file on a branch, and why neither exit takes it](isolation-and-landing/seeded-file-on-a-branch.md)

- A branch whose history carries a file seeding copied in leaves by neither exit, and the handoff card offers no merge command for it.

## [Projects: the inventory, Push and Fetch](isolation-and-landing/projects-push-and-fetch.md)

- A project is a git folder the picker's walk finds, and every one is listed — read, refused with its error, or counted as not on this page.
- What one request reads is decided before any of it is read, and the cap is on the page.
- Ahead and behind are as of the last fetch, and the row says when that was.
- A mid-operation checkout is read off its git directory's files, the way the run-branch doors read one.
- An unmerged branch is one `--no-merged` lists against HEAD, less any squash `isLandedTip` says landed in the current branch.
- Push sends the commit the page showed, to the current branch's configured upstream, and nothing else.
- A run's branch is never Push's, whatever upstream it has.
- Push asks the remote before it pushes, so a branch deleted there is never made again.
- One function decides every refusal, for the button and for the press.
- Push takes `landing`, and refuses on anybody else's.
- There is no verify gate in front of Push, and that is a decision.
- Uncommitted work never blocks a push, and the answer says it stayed home.
- The credential is the repository's, and it goes only where every URL git will use is `https://github.com/`.
- Fetch is a press, plain, and asks for what the credential path needs.
- Neither has a clock.
- The wire.

## [Projects: the Project manager page](isolation-and-landing/projects-page.md)

- The page offers Fetch and Push of the current branch, and no door a run's branch has.
- A refused door shows the server's sentence where its button would be.
- A press's refusal stays where the button was until the operator asks afresh.
- The Push sheet states one snapshot and sends exactly it.
- Read on load, once after each press, and on Refresh — never polled.
- Rows with something to push sort first, then rows with something unmerged, then the rest — within the page.
- "No remote" means the repository has none.
- The orchestrator is the grid's second column from `xl`, and sits under the list below it.
- "Ask the orchestrator" drafts a message and never sends it.
- The pane is the ninth row, directly under Branches, on the operator's ask.
- A row's TokenEconomizer fold reads that repository's record on first open, and shows counts, never a saving.

## [Merge previews and the conflicts map](isolation-and-landing/merge-previews-and-conflict-map.md)

- Finding out whether a merge works must cost the operator nothing. (was line 26)
- What conflicts comes from the stage records; why comes from the messages, and only the first is trusted. (was line 28)
- The map at `/runs/[id]/conflicts` draws the preview the land card already fetched, and is allowed to claim less than the list beside it, never more. (was line 30)

## [Conflict resolution](isolation-and-landing/conflicts-and-resolution.md)

- A conflict is resolved on the run's branch, never in the operator's checkout. (was line 66)
- A resolution past a squash opens its merge from the squash, or it resolves conflicts the card never listed.
- No marker left is evidence only about a file git wrote markers into, so a conflict it left none in is refused before the spawn.
- While a resolution holds the run's checkout nothing else writes to it, and a restart does not hand it back open.
- The hold is the branch's, never the pressed run's, because a chain shares the checkout it protects.
- A resolution is shown as what it did, not only as what it said. (was line 32)

## [Clocks on the landing path](isolation-and-landing/landing-timeouts.md)

- Nothing on the landing path has a clock on its duration, and that is a rule rather than an omission. (was line 54)
- A resolution's child has one deadline, and it is an hour of silence rather than any length of run. (was line 56)

## [Clocks on the checkout start path](isolation-and-landing/checkout-start-clock.md)

- A git call that walks a whole tree while a run is given its checkout has thirty minutes, not `git()`'s twenty seconds.
- A call the clock ended says so, and the reason is never empty.
- A leftover `index.lock` is git's to explain, and nothing here removes it.

## [The merge queue: batches, workers and restarts](isolation-and-landing/merge-queue-batches-workers-and-boot.md)

- Several branches are a queue, never a batch, and the queue re-decides at every turn. (was line 34)
- The repository is the unit of serialisation, not the process. (was line 36)
- Every outstanding batch is on the page, because the worker has never known what a batch is. (was line 38)
- A queued merge is cancelled on boot, never resumed. (was line 50)

## [The merge queue: a row's turn](isolation-and-landing/merge-queue.md)

- A queue tells a branch's problem apart from the checkout's. (was line 40)
- A checkout something else holds is waited for, and never recorded against the row.
- A Cancel that reaches a row the worker has taken is recorded on the row, and honoured at the one point that would undo it.
- Auto-resolution is authorised per batch and recorded per row. (was line 42)
- The worker answers the row it took, including when this app is the thing that broke. (was line 44)
- `git()` never rejects, and that is a contract rather than an observation. (was line 46)
- The queue panel polls whatever it last said. (was line 48)

## [Branch inventory, squashes and deleting a branch](isolation-and-landing/branch-inventory-and-deletion.md)

- Every branch this app produced is reachable, and the cap is on the page rather than on the set. (was line 24)
- A squash is landed work that git cannot see. (was line 60)
- Delete deletes the exact tip it proved, and proves it against the target, never against whatever the operator has checked out.
- Getting rid of a branch is two doors, and only the careful one is called Delete. (was line 64)
- The other doors are claimed too, and by a *second* claim, because they are not about that folder. (was lines 126–147)
