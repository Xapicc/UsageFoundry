# The local provider

> **Read before editing `localProvider.ts`, `piCycle.ts`, `piTask.ts`, `piMgvault.ts`, `piExtensions.ts` and `/api/pi-extensions`, `buildPiArgs` and `PI_TOOLS` in `cycleInvocation.ts`, `PI_ADAPTER` and `handlePiStreamLine` in `orchestrator.ts`, `localCertification.ts`, `certifyingReview.ts`, `reviewCoverage.ts`, `fixRoundDiff` and `resolveScopeDiff` in `review.ts`, `commitsSinceDiff`, `parseCombinedDiff` and `resolutionMergeDiff` in `diff.ts`, `/api/runs/[id]/review` and its `send-back`, `/api/local-provider`, the `local` branch of the cycle loop in `orchestrator.ts`, `certificationOf` in `land.ts`, or the verdict a review of a local branch is asked for in `review.ts`.**

A third value of `runs.provider`: a model behind an OpenAI-compatible API on a machine the operator runs, signed into from Settings > Local model, whose work cycles run in Pi inside a bubblewrap this app builds. Every rule below fails silently — nothing throws, and a local run that broke one looks like a local run that worked.

Each rule lives in the topic file its heading links to: find the rule by its lead claim below and open that one file.

## [A local cycle is Pi, in this app's sandbox](local-provider/pi-harness.md)

- Every local run is spawned in Pi, and nothing else.
- The executable is bubblewrap, and Pi runs inside it whole.
- A kill does not reach the commands a cycle started, so the server kills what still carries the cycle's mark.
- No managed sandbox, no local run.
- Each permission mode is a tool list that is never wider than the mode was for Claude.
- Each cycle gets a fresh config directory of root's, sticky, and removed after it.
- Nothing is discovered: everything Pi loads is named on the argv.
- What a Claude cycle carried and a Pi cycle does not.
- The kill denial reads the command as a shell would start it, and is still not a boundary.
- A local cycle is told to do long arithmetic in a script, and what "worked by hand" asks for.
- A local cycle is told that every `bash` command already starts in its working directory.
- A local cycle is told not to sleep-poll a command it backgrounded, because its `bash` is not timed out.
- A session is resumed by its file, never by an id Pi could read as a new one.
- The parser reads Pi's own words for an ending, which are not its exit code.
- A prompt that opens with `@` would be a file include.

## [What a Pi cycle's tool results carry](local-provider/pi-tool-results.md)

- A command that pipes its merged output somewhere keeps the whole of it, and its result says where.
- A failed `edit` is answered with the file's closest lines.
  - Its input is read in the shape Pi sends.

## [mgvault in a local cycle](local-provider/mgvault.md)

- A local cycle gets mgvault from the plugin Settings › Plugins switched on, and never as a plugin.
- Nothing in the plugin directory is executed.
- `MGVAULT_URL` is the one variable expanded, and what is left may hold no reference.
- The tools are declared `direct` and by name, in every permission mode, and one of the service's three is cut.
- The information rides the prompt itself, never the appended prompt and never a message of its own.
- The index rides the rules that say when to use the tools, ahead of the service's text.
- The hooks are four, at Pi's events, and none can fail a cycle or hold it.
- After a compaction the index, the rules and the documents this session read are on the summary, and kept as a session entry.
- What this costs and does not cover.

## [The operator's Pi extensions](local-provider/pi-extensions.md)

- An operator's Pi extension comes from a stack, and from nothing this app fetches or discovers.
- A stack names each extension's path and the tools it registers; the tools because Pi needs them on the argv.
- Off until pressed in Settings › Pi extensions, its own row, and read per cycle.
- Only a mode whose tools include `bash` loads them.
- They load after this app's own extensions, and their tools go last on `--tools`.
- A switched-on extension that does not load is a line on the run's log, never an absence.
- What this does not cover.

## [A local cycle's environment, meters and credentials](local-provider/cycle-environment.md)

- A local cycle's endpoint is its `models.json`, and its environment carries no Anthropic variable.
- The key and the board's token are literals in root's files, never `!command` or `${VAR}`.
- A local cycle's reasoning effort is its own setting, `medium` by default.
- A local cycle's MCP server is declared directly, never behind `codemode` or tool search.
- A local cycle's `find` has an fd on PATH, and the image build proves it.
- Every work cycle's Python caches its bytecode in the checkout's own git directory.
- A local cycle waits fifteen minutes for a byte.
- One local run works at a time unless the operator says otherwise.
- A local cycle compacts against the window the sign-in names.
- After a compaction a cycle is given its prompts back word for word.
- A local cycle's sessions are kept out of every meter.
- The subscription credential can never reach the local server.
- Spend is unknown, not zero, and so is live telemetry.

## [Signing in, and starting a local run](local-provider/sign-in-and-runs.md)

- The sign-in is a probe and a row.
- The model is frozen at the door and the endpoint is read per cycle.
- The model is also checked against the server's list at the door.
- The chat can propose a local run, on the same terms as the form.

## [Certifying a local branch: the review, the verify command and Send back](local-provider/certification-and-review.md)

- A branch any local run committed to does not land and is not delivered until a frontier model's review of its tip says APPROVE.
- So an auto-resolve batch buys no resolution for such a branch.
- The frontier model is the existing review, held to a verdict.
- Such a branch is reviewed when its run ends, not when somebody remembers to press Review.
- The verify command runs before the frontier model is asked.
- ESCALATE certifies nothing and starts nothing.
- A rejection is sent back from the review card, at most `localFixRounds` times per branch.
- A rejection is sent back automatically for the first `localAutoFixRounds` rounds, and the rest wait for a press.
- The branches page says where each local branch stands, in the gate's own words.
- The runs list says what a local run's latest review came to, and asks git nothing to say it.
- The runs list draws each fix round under the run its send-back chain began with.
- An approval certifies nothing while changed lines the prompt left out went unread.
- The reviewer is given the run's last message, as a claim.
- What this does not stop.
- A fix round queues at `REVIEW_FIX_PRIORITY` (10), from Send back and from the review block alike.

## [A fix round's review reads the fix](local-provider/fix-round-reviews.md)

- A Send back fix run's review is shown only what was committed since the rejection it answers, and its approval still certifies the tip.
- The fix alone is shown only where the rejection was a frontier model's reading of every changed line, and the git between holds no surprise; everything else reads the whole branch as before.
- What this does not cover.

## [A post-resolution review reads the resolution](local-provider/resolve-reviews.md)

- A review pressed after a conflict resolution moved a local branch's tip is shown the resolution's own delta, and its approval still certifies the tip.
- The combined diff is the resolution's own work and nothing else, which is why it is the whole of what the reviewer sees.
- The delta is shown only where the approval it sits on was a frontier model's whole reading of exactly the commit the resolution stands on; everything else reads the whole branch as before.
- What this does not cover.
