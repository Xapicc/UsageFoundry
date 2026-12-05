# What the test suite covers, and what earns a test

> Extracted verbatim from `CLAUDE.md`, which grew past the size Claude Code will
> load into a session. Each paragraph records a correctness or safety decision
> whose violation is silent — nothing throws, nothing fails to typecheck.
> **Read before editing any src/**/*.test.ts, or when deciding whether a change needs one.**

This page is the index. The bar every test is held to comes first, each of its paragraphs listed by its lead claim and held in `testing/the-bar.md`; then one section per topic file under `testing/`, each with a table of the test files whose grounds that file holds and an "Also in" cell citing the other topic files that hold grounds for the test by name (the rule is in the intro of [testing-edges-and-pages.md](testing-edges-and-pages.md)). Read the bar, then the one topic file your change touches. The sections from git and landing to conflict resolution are on a second page, [testing-git-and-landing.md](testing-git-and-landing.md), and those from the stream parsers to the TokenEconomizer on a third, [testing-edges-and-pages.md](testing-edges-and-pages.md), because this one outgrew the size every other doc keeps to.

## [The bar](testing/the-bar.md)

- There is **no linter run** (`eslint.ignoreDuringBuilds` is on), and `npm test` holds only what earned a place against this bar, each file named with its grounds in its area's topic file: most are pure functions, the rest …
- Every one earns it on the same grounds — a failure mode that is silent and expensive (two agents in one working tree, or a run queued behind something that will never move, or a run told …
- The grounds for a test whose function's name does not say what would go wrong …
- That is the bar for adding another …

`npm run typecheck` plus a `docker compose up --build` smoke test is still the real verification loop, and `docs/verification.md` records what was checked by hand — including its "Not yet verified" list, which must stay honest.

Twenty-one are renderings rather than functions — every `*.test.tsx` in the tree, which is the whole of that class and is countable as `find src -name '*.test.tsx' | wc -l`.

## [Run queue and admission](testing/run-queue-and-admission.md)

| Test file | Also in |
|---|---|
| `branchRival.test.ts` |  |
| `budget.test.ts` | [harnesses], [install-window] |
| `diff.test.ts` | [review-coverage] |
| `land.test.ts` | [landing], [merge-queue], [harnesses], [contention] |
| `orchestrator.test.ts` | [cycle], [edges], [argv], [grants], [functions], [samples], [parsers], [codex-cycle], [budgets], [pricing], [merge-queue], [sandbox], [harnesses], [token-economizer], [slots], [install-window] |
| `patch.test.ts` |  |
| `planUsage.test.ts` |  |
| `queueOrder.test.ts` |  |
| `repoSpendAdmission.test.ts` |  |
| `runOrigin.test.ts` |  |
| `runWriteOrder.test.ts` | [write-order] |
| `windows.test.ts` | [harnesses], [pricing], [transcripts] |

## [Checkout slots: the walk, the store and the git that readies one](testing/checkout-slots.md)

| Test file | Also in |
|---|---|
| `checkoutGitClock.test.ts` |  |
| `cutOffCheckout.test.ts` | [cycle] |
| `mountRootIsolation.test.ts` |  |
| `slotLeafLink.test.ts` |  |
| `slotLinkAfterCycle.test.ts` | [slot-links], [land-verify], [link-rechecks] |
| `slotProbes.test.ts` |  |
| `slotUnregisteredContinuation.test.ts` |  |

## [A link planted at a run's slot or repository root](testing/slot-links.md)

| Test file | Also in |
|---|---|
| `repoRootLink.test.ts` |  |
| `slotLinkAfterCycle.test.ts` | [slots], [land-verify], [link-rechecks] |
| `slotLinkBeforeSpawn.test.ts` |  |
| `slotLinkStampChain.test.ts` |  |

## [Run write order](testing/run-write-order.md)

The cases in `runWriteOrder.test.ts`, listed under the section above, that pin the order runs are listed, queued, positioned and named in when several are written in one millisecond.

## [Work-cycle prompts, endings and deadlines](testing/work-cycle-prompts-and-endings.md)

| Test file | Also in |
|---|---|
| `backgroundWork.test.ts` |  |
| `cycleDeadline.test.ts` |  |
| `looplessRuns.test.ts` |  |
| `priorReads.test.ts` |  |

## [Refused resumes and the CLI's own sentences](testing/refused-resumes-and-cli-sentences.md)

| Test file | Also in |
|---|---|
| `cycleEndingSentence.test.ts` |  |
| `resumeMissingTranscript.test.ts` | [cycle] |

## [Second Guessing](testing/second-guessing.md)

| Test file | Also in |
|---|---|
| `secondGuess.test.ts` |  |

Its other cases are in `orchestrator.test.ts`, and the topic file's paragraphs state their grounds.

## [Dependency edges: `edgeSatisfied`, the rival pair and the restart-closed case](testing/dependency-edges-and-rivals.md)

Its cases are in `orchestrator.test.ts`, `shutdown.test.ts`, `stackWait.test.ts` and `workflows.test.ts`; see those files' rows above.

## [Fleet stop and hold](testing/fleet-stop-and-hold.md)

| Test file | Also in |
|---|---|
| `fleet.test.ts` | [harnesses], [cycle] |
| `restartClosedView.test.ts` |  |
| `src/app/api/runs/restarted/route.test.ts` |  |

## [Shutdown](testing/shutdown.md)

| Test file | Also in |
|---|---|
| `shutdown.test.ts` | [workflows], [cycle], [edges] |

## [Data directory ownership, retention and migrations](testing/data-dir-retention-and-migrations.md)

| Test file | Also in |
|---|---|
| `bootWithoutOwnership.test.ts` |  |
| `dataDirClaim.test.ts` |  |
| `holdoutExport.test.ts` |  |
| `holdoutInference.test.ts` |  |
| `holdoutReadback.test.ts` |  |
| `retention.test.ts` | [harnesses] |
| `retentionSweep.test.ts` | [status] |
| `schemaMigration.test.ts` |  |

## [Budgets and spend guards](testing/budgets-and-spend.md)

| Test file | Also in |
|---|---|
| `assistBudget.test.ts` |  |
| `calibration.test.ts` |  |
| `costBaseline.test.ts` |  |
| `costOutlierGuard.test.ts` |  |
| `costSplit.test.ts` |  |
| `installSpend.test.ts` | [chat], [harnesses] |
| `instanceBudget.test.ts` |  |
| `parksAndRefunds.test.ts` | [cycle] |
| `resumedCycleSpend.test.ts` |  |
| `validationGrant.test.ts` | [cycle] |

## [The install's ceiling on Claude's windows](testing/install-window-limit.md)

| Test file | Also in |
|---|---|
| `installWindowDoors.test.ts` |  |

## [The new-run form's limits, refusals and seed](testing/run-form-limits.md)

| Test file | Also in |
|---|---|
| `budgetPayload.test.ts` |  |
| `formProblems.test.ts` |  |
| `formSeed.test.ts` |  |

## [Codex cycles that end without reporting](testing/codex-killed-cycles.md)

| Test file | Also in |
|---|---|
| `codexKilledCycle.test.ts` |  |

## [Pricing and model choice](testing/pricing-and-models.md)

| Test file | Also in |
|---|---|
| `pricing.test.ts` |  |
| `templates.test.ts` | [refusals], [bodies], [run-form] |

## [The model catalogue and model discovery](testing/model-catalogue-and-discovery.md)

| Test file | Also in |
|---|---|
| `codexAccount.test.ts` |  |
| `codexInstructions.test.ts` |  |
| `codexModelDiscovery.test.ts` |  |
| `modelAdoption.test.ts` |  |
| `modelCatalogue.test.ts` |  |
| `modelDiscovery.test.ts` |  |
| `runModelPrecedence.test.ts` |  |

## [Transcript scanning and the usage snapshot](testing/transcripts-and-snapshot.md)

| Test file | Also in |
|---|---|
| `snapshotCoalesce.test.ts` |  |
| `transcriptCache.test.ts` |  |
| `transcriptChunkedRead.test.ts` |  |
| `transcriptCompaction.test.ts` |  |
| `transcriptForkDedupe.test.ts` |  |
| `transcriptDedupe.test.ts` |  |
| `transcriptPromptTier.test.ts` | [pricing] |
| `transcriptRecordCounts.test.ts` |  |
| `transcripts.test.ts` | [functions] |
| `transcriptScan.test.ts` |  |
| `transcriptScanMemo.test.ts` |  |
| `transcriptWalk.test.ts` |  |

## [Context samples and the live tick](testing/context-samples.md)

| Test file | Also in |
|---|---|
| `contextReading.test.ts` |  |
| `contextSamples.test.ts` |  |

## [Workflow instances, blocks and schedules](testing/workflow-instances.md)

| Test file | Also in |
|---|---|
| `bootBlocks.test.ts` | [harnesses], [pick-ups] |
| `src/app/api/workflows/dto.test.ts` |  |
| `haltedMembers.test.ts` |  |
| `instanceReading.test.ts` |  |
| `instanceSentences.test.ts` |  |
| `runWorkflowOrigin.test.ts` |  |

## [Workflow schedules, Duplicate and the workflow routes](testing/workflow-schedules-and-routes.md)

| Test file | Also in |
|---|---|
| `scheduleFire.test.ts` |  |
| `schedulePut.test.ts` |  |
| `src/app/api/workflows/[id]/route.test.ts` |  |
| `src/app/api/workflows/[id]/run/route.test.ts` |  |
| `src/app/api/workflows/[id]/schedule/route.test.ts` |  |

## [Workflow canvas ordering and page formatting](testing/workflow-canvas-and-formatting.md)

| Test file | Also in |
|---|---|
| `canvasGraph.test.ts` |  |
| `format.test.ts` | [tasks], [sign-in] |

## [Gate blocks](testing/workflow-gates.md)

| Test file | Also in |
|---|---|
| `gateBlock.test.ts` |  |

## [Workflow pick-ups](testing/workflow-pick-ups.md)

| Test file | Also in |
|---|---|
| `orchestratorPickUp.test.ts` |  |
| `orchestratorTurnRetry.test.ts` |  |

## [Loop blocks and their passes](testing/workflow-loops.md)

| Test file | Also in |
|---|---|
| `loopMergeOwnership.test.ts` |  |
| `loopMergeTail.test.ts` | [harnesses] |
| `loopSection.test.ts` | [fleet], [loop-endings] |
| `workflows.test.ts` | [functions], [pricing], [workflows], [decider], [pick-ups], [cycle], [edges], [loop-board], [loop-endings], [schedule-routes], [refusals], [chat], [delivery], [fleet], [local-review], [merge-queue], [bodies], [queue], [board-mcp], [gates] |

Units that are about no test file in the tree:

- Deliberately **not** tested: `STATUS_TONE`, `GLYPH` and `describeRun`, where the compiler is the test and a rendering earns one only when it pins something a reader would act on that is wrong in a …

## [A loop's board condition](testing/workflow-loop-board.md)

| Test file | Also in |
|---|---|
| `loopBoardCount.test.ts` |  |

## [How a loop is picked up, fails and ends](testing/workflow-loop-endings.md)

Cases in `loopSection.test.ts` and `workflows.test.ts`, each listed under its own section, that pin how a loop is picked up again, fails at its boundary or before it has a pass, and ends or settles inside its own release.

## [Chat turns, threads and the request helpers](testing/chat-turns-and-threads.md)

| Test file | Also in |
|---|---|
| `blockTurnReading.test.ts` |  |
| `chat.test.ts` | [proposals], [refusals], [functions], [pricing], [task-deps] |
| `chatOrder.test.ts` |  |
| `chatRequest.test.ts` |  |
| `chatStream.test.ts` | [pricing] |
| `chatTurn.test.ts` |  |
| `jsonRequest.test.ts` |  |
| `poll.test.ts` |  |
| `src/app/api/chat/[id]/route.test.ts` | [chat-thread] |

## [The chat page's thread: the cursored poll and what the page reads off it](testing/chat-thread-page-readings.md)

| Test file | Also in |
|---|---|
| `chatThread.test.ts` | [proposals] |

## [Chat proposals, questions and search](testing/chat-proposals.md)

| Test file | Also in |
|---|---|
| `dto.test.ts` |  |
| `proposalContinuation.test.ts` |  |
| `remoteReads.test.ts` |  |

## [Chat proposals: what the doors refuse](testing/chat-proposal-door-refusals.md)

| Test file | Also in |
|---|---|
| `src/app/api/chat/[id]/proposals/route.test.ts` |  |

## [Taskboard authority, moves and a run's board](testing/taskboard-authority-and-moves.md)

| Test file | Also in |
|---|---|
| `tasks.test.ts` |  |

## [Task comments, dependencies and the capability a run carries](testing/taskboard-comments-deps-and-mcp.md)

| Test file | Also in |
|---|---|
| `taskComments.test.ts` |  |
| `taskDepGraph.test.ts` |  |
| `taskDeps.test.ts` |  |

## [The board's MCP surface](testing/board-mcp-surface.md)

| Test file | Also in |
|---|---|
| `src/app/api/mcp/route.test.ts` | [projects], [bodies], [harnesses], [refusals] |

## [The completion validator](testing/completion-validation.md)

| Test file | Also in |
|---|---|
| `validation.test.ts` |  |
| `validationCwd.test.ts` |  |
| `validationQueue.test.ts` |  |
| `validationSettle.test.ts` |  |
| `validationStop.test.ts` |  |

## [Git, landing, delivery, the merge queue and conflict resolution](testing-git-and-landing.md)

The git this app runs and the filter probe in front of it, landing, delivery and the land gate, a link planted while a door of land.ts awaited, deleting a landed branch and a reused slot, the verify gate, Deliver and Push, the projects' push and fetch, another git process in the operator's checkout, the merge queue, and conflict resolution: their sections, with their tables, are in [testing-git-and-landing.md](testing-git-and-landing.md), which is the third part of this index.

## [Run page panels: background tasks, touched files and conflict maps](testing/run-page-panels-and-file-maps.md)

| Test file | Also in |
|---|---|
| `conflictMap.test.ts` |  |
| `runTasks.test.ts` |  |
| `runTouches.test.ts` |  |
| `touchedMap.test.ts` |  |
| `touchReplay.test.ts` |  |

## [The function list from the merge queue to the chat's proposals, and the agents route](testing/function-list-queue-to-proposals.md)

| Test file | Also in |
|---|---|
| `agentRegistry.test.ts` |  |
| `agents.test.ts` | [refusals] |
| `privsep.test.ts` | [chat-child], [knowledge] |
| `sandbox.test.ts` |  |
| `schedules.test.ts` |  |
| `serverLock.test.ts` |  |
| `src/app/api/agents/route.test.ts` |  |

## [Spawn argv, the child environment and appended notices](testing/spawn-argv-and-child-env.md)

| Test file | Also in |
|---|---|
| `fileCostNotice.test.ts` |  |
| `plugins.test.ts` |  |
| `promptArgv.test.ts` |  |
| `tmpdirNotice.test.ts` |  |

## [What a cycle or an assist is handed: settings pins, search grants and credentials](testing/settings-grants-and-credentials.md)

| Test file | Also in |
|---|---|
| `assistCredentialSpawn.test.ts` |  |
| `review.test.ts` | [parsers], [pricing], [sandbox] |

## [What a certifying review is handed and held to](testing/review-coverage.md)

| Test file | Also in |
|---|---|
| `reviewCoverage.test.ts` |  |
| `reviewPrompt.test.ts` |  |

## [A review that dies saying why on stderr](testing/review-stderr-tail.md)

| Test file | Also in |
|---|---|
| `reviewStderrTail.test.ts` |  |

Its one case drives `startAssist` against a stand-in child, because which end of a chunk the stderr buffer keeps cannot be asked of the pure parser beside it.

## [The MCP servers a judge never starts](testing/assist-mcp-args.md)

| Test file | Also in |
|---|---|
| `assistCredentialSpawn.test.ts` | [grants] |
| `review.test.ts` | [grants] |

## [Which credentials a judge is spawned with](testing/assist-credential-scope.md)

| Test file | Also in |
|---|---|
| `review.test.ts` | [grants] |

## [Names a dropped child runs, and what the chat child loads](testing/chat-child-lookups-and-config.md)

| Test file | Also in |
|---|---|
| `blockStartupGit.test.ts` |  |
| `cliPath.test.ts` |  |

## [The sandbox, Codex's rules file and the read guard](testing/sandbox-and-read-guard.md)

| Test file | Also in |
|---|---|
| `codexCycleHome.test.ts` |  |
| `codexRules.test.ts` |  |
| `readGuard.test.ts` |  |
| `sandboxMountPoints.test.ts` |  |

## [What a Codex cycle's stream and exit are read as](testing/codex-cycle-readings.md)

Its cases are in `orchestrator.test.ts`; see that file's row above.

## [The install's edges and its pages](testing-edges-and-pages.md)

Stream parsers and the outbound webhook, the live page, the model decider, the local provider, auth, credentials, config and settings, provider sign-in, the status routes, sign-in limits, the container, the knowledge vault, Dreaming, the toolbar readout, the dashboard's "waiting on you" line, the git-directory watch, the components, stacks and the TokenEconomizer: their sections, with their tables, are in [testing-edges-and-pages.md](testing-edges-and-pages.md), which is this page's last part.

## [Import cycles in `src/lib/`](testing/import-cycles.md)

| Test file | Also in |
|---|---|
| `importCycles.test.ts` |  |

## [Test harnesses: which tests open a database, and how this page is checked](testing/test-harnesses.md)

| Test file | Also in |
|---|---|
| `docClaims.test.ts` |  |

Units that are about no test file in the tree:

- Four more files and 91 cases across thirteen of them landed with the audit pass that added the two spawn-side token levers, the install-limit bounding and the gzip helper — counted as `git diff …

## [Waits and scene templates](testing/waits-and-scene-templates.md)

How a case passes a production timer without sleeping it, what a copied git scene differs in, and when a slow file is split. It holds no test file's grounds; the tests it names are listed under their own sections.

## Checking this page is complete

Every test file is named in the paragraph that holds its grounds, in the topic file for its area — by basename, or by path for the `route.test.ts` files, which all share one — and that name is the whole of what the check below looks for. It reads the topic files and never this page. The tables above, and those in [testing-git-and-landing.md](testing-git-and-landing.md) and [testing-edges-and-pages.md](testing-edges-and-pages.md), name every test file by design, so a check that read them would pass a test whose row was added and whose paragraph never was, which is how it once printed nothing while four files had no grounds anywhere. For the same reason a paragraph that names only its subject, a function or a module, is invisible to it: when you write one, put the file's name in it too.

```
find src -name '*.test.ts' -o -name '*.test.tsx' | wc -l          # how many there are; no figure is kept here
for f in $(find src -name '*.test.ts' -o -name '*.test.tsx' | sort); do
  name=$(basename "$f")
  [ "$name" = route.test.ts ] && name=$f          # every route handler's test has that basename
  grep -qF "$name" docs/agent/testing/*.md || echo "no grounds: $f"
done                              # names any test no topic file names
```

It prints nothing as this is written. Whoever owns a file it names owes that file's topic file the paragraph stating what it earned against the bar above, and this page its row. Do not put the name in a topic file before the paragraph exists — not in a list, not in another test's paragraph — because a mention is all the check can see, and that would silence it for a test nobody wrote grounds for. It is a floor rather than a proof: it cannot tell a paragraph from a passing mention.

[queue]: testing/run-queue-and-admission.md
[slots]: testing/checkout-slots.md
[slot-links]: testing/slot-links.md
[write-order]: testing/run-write-order.md
[cycle]: testing/work-cycle-prompts-and-endings.md
[fleet]: testing/fleet-stop-and-hold.md
[data-dir]: testing/data-dir-retention-and-migrations.md
[budgets]: testing/budgets-and-spend.md
[install-window]: testing/install-window-limit.md
[pricing]: testing/pricing-and-models.md
[catalogue]: testing/model-catalogue-and-discovery.md
[transcripts]: testing/transcripts-and-snapshot.md
[samples]: testing/context-samples.md
[workflows]: testing/workflow-instances.md
[schedule-routes]: testing/workflow-schedules-and-routes.md
[loops]: testing/workflow-loops.md
[loop-board]: testing/workflow-loop-board.md
[loop-endings]: testing/workflow-loop-endings.md
[pick-ups]: testing/workflow-pick-ups.md
[chat]: testing/chat-turns-and-threads.md
[proposals]: testing/chat-proposals.md
[refusals]: testing/chat-proposal-door-refusals.md
[tasks]: testing/taskboard-authority-and-moves.md
[task-deps]: testing/taskboard-comments-deps-and-mcp.md
[board-mcp]: testing/board-mcp-surface.md
[landing]: testing/landing-and-delivery.md
[link-rechecks]: testing/link-rechecks.md
[merge-queue]: testing/merge-queue.md
[contention]: testing/landing-contention.md
[resolution]: testing/conflict-resolution.md
[run-page]: testing/run-page-panels-and-file-maps.md
[argv]: testing/spawn-argv-and-child-env.md
[grants]: testing/settings-grants-and-credentials.md
[functions]: testing/function-list-queue-to-proposals.md
[chat-child]: testing/chat-child-lookups-and-config.md
[sandbox]: testing/sandbox-and-read-guard.md
[parsers]: testing/stream-parsers-and-webhook.md
[codex-cycle]: testing/codex-cycle-readings.md
[status]: testing/health-and-status-routes.md
[knowledge]: testing/knowledge-vault-and-graph.md
[graph-view]: testing/knowledge-graph-and-canvas.md
[cards]: testing/components-usage-and-run-cards.md
[stacks]: testing/stacks-and-tool-inventory.md
[harnesses]: testing/test-harnesses.md
[decider]: testing/model-decider.md
[delivery]: testing/delivery.md
[projects]: testing/projects-push-and-fetch.md
[live]: testing/live-page-folds.md
[chat-thread]: testing/chat-thread-page-readings.md
[branch-delete]: testing/branch-deletion-and-slot-reuse.md
[edges]: testing/dependency-edges-and-rivals.md
[run-form]: testing/run-form-limits.md
[token-economizer]: testing/token-economizer.md
[local]: testing/local-provider.md
[local-review]: testing/local-review-blocks.md
[review-coverage]: testing/review-coverage.md
[bodies]: testing/request-bodies-settings-and-run-streams.md
[sign-in]: testing/sign-in-limits.md
[gates]: testing/workflow-gates.md
[land-verify]: testing/land-verify-gate.md
