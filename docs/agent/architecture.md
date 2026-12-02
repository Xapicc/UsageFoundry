# Architecture

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing src/lib/ generally — the three data sources, the module map, how events flow.**

Each paragraph is in one topic file under `docs/agent/architecture/`; the lines below are their lead claims, under the file that holds them.

## [The three data sources](architecture/data-sources.md)

- Three data sources now, still never summed or mixed in the UI.
- The two original sources: a table setting the subscription view against the API-account view — source, code, route and nature.

## [The module map](architecture/module-map.md)

- The subscription pipeline: a fenced module map, one entry per module: `transcripts.ts`, `pricing.ts`, `settings.ts`, `planUsage.ts`, `windows.ts`, `budget.ts`, `orchestrator.ts`, `git.ts`, `diff.ts`, `review.ts`, `land.ts`, `projects.ts`, `mergeQueue.ts`, `templates.ts`, `toolComposition.ts`, `contextSamples.ts`, `agents.ts`, `workflows.ts`, `workflowGraph.ts`, `workflowSpec.ts`, `workflowBlockTurn.ts`, `workflowPlans.ts`, `workflowHalt.ts`, `workflowReading.ts`, `schedules.ts`, `canvasGraph.ts`, `unsavedWork.ts`, `chat.ts`, `mcpLimits.ts`, `mcpTools/`, `repoSpend.ts`, `repoReading.ts`, `priorReads.ts`, `holdoutExport.ts`, `holdoutReadback.ts`, `holdoutInference.ts`, `fleet.ts`, `fleetPickUp.ts`, `workspace.ts`, `tasks.ts`, `cycles.ts`, `liveStream.ts`, `liveTiles.ts`, `ops.ts`, `requestLog.ts`, `retention.ts`, `health.ts`, `status.ts`, `db.ts`.

## [The module map: tools, stacks and plugins](architecture/module-map-agent-tooling.md)

- What an agent can run, and what is loaded into its cycle: a fenced module map, one entry per module: `toolInventory.ts`, `stacks.ts`, `stackRequests.ts`, `scripts/apply-stacks.mjs`, `plugins.ts`, `vaultSkill.ts`, `readGuard.ts`, `tokenEconomizer.ts`, `fileCostNotice.ts`, `tmpdirNotice.ts`.

## [The run loop, agent child processes and the event stream](architecture/run-loop-and-child-processes.md)

- Four kinds of agent child process, from four modules, and no more — and two numbers bound how many of them exist at once.
- Every long-lived child also outranks the server as an OOM victim, and that is a second thing `privsep.ts` decides once.
- `orchestrator.ts`'s loop calls `currentSnapshot()` (a fresh transcript scan, shared with every other caller that asks while it is running — see *One aggregation per burst* in `docs/agent/metering/transcripts.md`) *before every iteration*, evaluates …
- Several runs can be in flight at once.
- Events flow: `emit()` writes to `run_events` and publishes on a `globalThis` EventEmitter → `/api/runs/[id]/stream` replays persisted history first (honouring `Last-Event-ID`), then tails live.
- A hook's injection is a line on the run's log, and the hook lifecycle `--include-hook-events` reports is filtered before it is stored.
