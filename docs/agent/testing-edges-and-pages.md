# What the test suite covers, and what earns a test: the install's edges and its pages

[← testing index](testing.md)

This page is the last part of the index at [testing.md](testing.md), which holds the bar every test is held to, the check that the index is complete and the first sections; the git and landing sections are on [testing-git-and-landing.md](testing-git-and-landing.md). It is built the same way: one section per topic file under `testing/`, each with a table of the test files whose grounds that file holds. A test file's row is on the page that holds its section, and its "Also in" cell names the other topic files that hold grounds for it, as there. The rule for the cell is *grounds, by name*: a file is cited when a paragraph in it states what the test earned against the bar **and** spells the test's own name, because the name is how a reader and the completeness check at the foot of [testing.md](testing.md) find that paragraph. A file that only lists the test among others (`test-harnesses.md`'s database-opening list), says whose harness another test is driven on, or discusses the functions the test exercises without naming the test is not cited. `src/lib/docClaims.test.ts` fails a cell that cites a file which does not name the test, matching the name at both ends so that `agents.test.ts` is not found inside `liveSubagents.test.ts`. The converse is not checked and not promised: a file that holds grounds may be missing from a cell. Mentions are left out on purpose, not for want of a check — a cell complete by mention would carry twenty labels on `orchestrator.test.ts` and send a reader to files that only list it.

## [Stream parsers, assist output and the outbound webhook](testing/stream-parsers-and-webhook.md)

| Test file | Also in |
|---|---|
| `codexRollout.test.ts` |  |
| `mcpStatus.test.ts` |  |
| `notify.test.ts` |  |
| `review.test.ts` | [pricing], [grants], [sandbox] |
| `toolComposition.test.ts` |  |

Units that are about no test file in the tree:

- `rateLimitEvent.test.ts` is gone, with the module it covered: the provider's own utilisation off the `stream-json` stream fed one dashboard card and nothing else, and card and parser were removed …

## [The live page: its stream, tiles and sub-agent roster](testing/live-page-folds.md)

| Test file | Also in |
|---|---|
| `liveStream.test.ts` |  |
| `liveSubagents.test.ts` |  |
| `liveTiles.test.ts` |  |

## [The model decider](testing/model-decider.md)

| Test file | Also in |
|---|---|
| `modelDecider.test.ts` |  |

## [The local provider](testing/local-provider.md)

| Test file | Also in |
|---|---|
| `fixRoundGroups.test.ts` |  |
| `localCertification.test.ts` |  |
| `localLandGate.test.ts` | [harnesses], [local-review] |
| `localProvider.test.ts` |  |
| `piCycle.test.ts` |  |
| `piExtensions.test.ts` |  |
| `reviewBlock.test.ts` | [local-review] |
| `sendBackTasks.test.ts` |  |
| `src/app/api/runs/[id]/agent-cost/route.test.ts` |  |

## [Workflow review blocks on a local branch](testing/local-review-blocks.md)

| Test file | Also in |
|---|---|
| `localLandGate.test.ts` | [harnesses], [local] |
| `reviewBlock.test.ts` | [local] |
| `reviewBlockGuards.test.ts` | [workflows], [harnesses] |
| `reviewBlockRun.test.ts` | [workflows], [harnesses] |
| `reviewBlockVerifyFirst.test.ts` | [harnesses] |

## [A local cycle's prompts after a compaction](testing/local-task.md)

| Test file | Also in |
|---|---|
| `piTask.test.ts` |  |

## [Updating from GitHub](testing/updates.md)

| Test file | Also in |
|---|---|
| `updaterScript.test.ts` |  |
| `updates.test.ts` |  |
| `src/app/settings/_components/updatesView.test.ts` |  |

## [mgvault in a local cycle](testing/local-mgvault.md)

| Test file | Also in |
|---|---|
| `piMgvault.test.ts` |  |

## [Auth, credentials, config and the request log](testing/auth-config-and-status-routes.md)

| Test file | Also in |
|---|---|
| `authGuard.test.ts` |  |
| `config.test.ts` |  |
| `configCheck.test.ts` |  |
| `FirstRun.test.tsx` |  |
| `credential-audit.test.ts` |  |
| `requestLog.test.ts` |  |
| `sessionToken.test.ts` |  |
| `src/app/api/login/route.test.ts` | [sign-in], [bodies] |
| `src/middleware.test.ts` | [sign-in], [run-waits] |

## [Request bodies and settings](testing/request-bodies-and-settings.md)

| Test file | Also in |
|---|---|
| `http.test.ts` | [harnesses] |
| `otlp.test.ts` |  |
| `settings.test.ts` |  |
| `src/app/api/jsonObjectBody.test.ts` |  |
| `src/app/api/otlp/v1/logs/route.test.ts` |  |
| `src/app/api/settings/route.test.ts` | [harnesses], [run-doors] |

## [The run streams and the run doors](testing/run-streams-and-run-doors.md)

| Test file | Also in |
|---|---|
| `operatorMcp.test.ts` | [run-waits] |
| `src/app/api/fleet/route.test.ts` |  |
| `src/app/api/runs/[id]/reopen/route.test.ts` |  |
| `src/app/api/runs/[id]/stream/route.test.ts` |  |
| `src/app/api/runs/route.test.ts` |  |
| `src/app/api/runs/live/stream/route.test.ts` | [harnesses] |

## [Provider sign-in: the Claude and Codex auth modules](testing/provider-sign-in.md)

| Test file | Also in |
|---|---|
| `claudeAuth.test.ts` |  |
| `codexAuth.test.ts` |  |
| `src/app/api/runs/claudeSignedOut.test.ts` |  |

## [The health and status routes](testing/health-and-status-routes.md)

| Test file | Also in |
|---|---|
| `readOnlyBanner.test.ts` |  |
| `src/app/api/health/route.test.ts` |  |
| `src/app/api/status/route.test.ts` | [sign-in] |

## [Sign-in limits](testing/sign-in-limits.md)

| Test file | Also in |
|---|---|
| `loginLimiter.test.ts` |  |
| `src/app/api/login/limits.test.ts` | [harnesses] |

## [Container, compose and backups](testing/container-and-deployment.md)

| Test file | Also in |
|---|---|
| `deployment.test.ts` | [build-context], [stacks], [token-economizer] |

## [The image's build context](testing/image-build-context.md)

| Test file | Also in |
|---|---|
| `deployment.test.ts` | [container], [stacks], [token-economizer] |

## [Backups and restore](testing/backup-and-restore.md)

| Test file | Also in |
|---|---|
| `backupRestore.test.ts` |  |
| `restoreDb.test.ts` | [harnesses] |

## [The knowledge vault reader, vault skill and pointer](testing/knowledge-vault-and-graph.md)

| Test file | Also in |
|---|---|
| `knowledge.test.ts` |  |
| `vaultPointer.test.ts` |  |
| `vaultPointerCredentialSpawn.test.ts` | [cycle] |
| `vaultSkill.test.ts` |  |

## [The knowledge graph view, its layout and the canvas](testing/knowledge-graph-and-canvas.md)

| Test file | Also in |
|---|---|
| `canvasView.test.ts` |  |
| `forceLayout.test.ts` |  |
| `knowledgeGraph.test.ts` | [harnesses] |

## [Dreaming](testing/dreaming.md)

| Test file | Also in |
|---|---|
| `dreaming.test.ts` |  |
| `dreamingClock.test.ts` |  |
| `dreamingLanding.test.ts` |  |
| `dreamingLedger.test.ts` |  |
| `dreamingScan.test.ts` |  |

## [The toolbar's usage readout](testing/toolbar-usage-readout.md)

| Test file | Also in |
|---|---|
| `usageRemaining.test.ts` |  |
| `UsageRemaining.test.ts` |  |

## [The dashboard's "waiting on you" line](testing/waiting-on-you.md)

| Test file | Also in |
|---|---|
| `src/app/api/waiting/route.test.ts` |  |
| `waitingView.test.ts` |  |

## [What a run left in its repository's git directory](testing/git-dir-watch.md)

| Test file | Also in |
|---|---|
| `gitDirWatch.test.ts` |  |
| `gitDirRead.test.ts` |  |
| `RunGitDirNotice.test.tsx` |  |

## [Components: Meter, Markdown and the UI kit](testing/components-meter-markdown-and-kit.md)

| Test file | Also in |
|---|---|
| `Disclosure.test.tsx` |  |
| `LimitField.test.tsx` |  |
| `ListView.test.tsx` |  |
| `LiveTelemetry.test.tsx` | [cards] |
| `Markdown.test.tsx` |  |
| `Meter.test.tsx` |  |
| `RenderFailure.test.tsx` |  |
| `Table.test.tsx` |  |

## [Components: the ascii skin](testing/components-ascii-skin.md)

| Test file | Also in |
|---|---|
| `AsciiBar.test.tsx` |  |
| `AsciiFrame.test.tsx` |  |

## [Components: usage, context and run cards](testing/components-usage-and-run-cards.md)

| Test file | Also in |
|---|---|
| `BranchWork.test.tsx` |  |
| `ContextOccupancy.test.tsx` | [samples] |
| `InstallSpendCard.test.tsx` |  |
| `LiveRunFigures.test.tsx` |  |
| `OpenTasksChart.test.tsx` |  |
| `RunHandoff.test.tsx` |  |
| `UsagePeriods.test.tsx` | [ui-kit] |

## [Components: the window card, its outlook and the usage notices](testing/components-window-card-and-notices.md)

| Test file | Also in |
|---|---|
| `CodexWindows.test.tsx` |  |
| `UsageNotices.test.tsx` |  |
| `windowCardNotes.test.ts` |  |
| `windowOutlook.test.ts` |  |

## [Stacks, the tool inventory and the end of the function list](testing/stacks-and-tool-inventory.md)

| Test file | Also in |
|---|---|
| `applyStacks.test.ts` |  |
| `cycles.test.ts` | [run-page] |
| `logLine.test.ts` |  |
| `repoReading.test.ts` |  |
| `repoSpend.test.ts` |  |
| `stackRequests.test.ts` |  |
| `stackWait.test.ts` | [budgets], [cycle], [edges], [queue], [validation](testing/completion-validation.md) |
| `stacks.test.ts` |  |
| `toolInventory.test.ts` |  |
| `unsavedWork.test.ts` |  |

## [TokenEconomizer: availability, env pins and the catalogue refresh](testing/token-economizer.md)

| Test file | Also in |
|---|---|
| `tokenEconomizer.test.ts` |  |

## [An operator session's wait on its runs](testing/operator-run-waits.md)

| Test file | Also in |
|---|---|
| `src/app/api/runs/wait/route.test.ts` |  |

[queue]: testing/run-queue-and-admission.md
[cycle]: testing/work-cycle-prompts-and-endings.md
[budgets]: testing/budgets-and-spend.md
[samples]: testing/context-samples.md
[run-page]: testing/run-page-panels-and-file-maps.md
[argv]: testing/spawn-argv-and-child-env.md
[grants]: testing/settings-grants-and-credentials.md
[sign-in]: testing/sign-in-limits.md
[ui-kit]: testing/components-meter-markdown-and-kit.md
[cards]: testing/components-usage-and-run-cards.md
[stacks]: testing/stacks-and-tool-inventory.md
[harnesses]: testing/test-harnesses.md
[bodies]: testing/request-bodies-and-settings.md
[run-doors]: testing/run-streams-and-run-doors.md
[edges]: testing/dependency-edges-and-rivals.md
[token-economizer]: testing/token-economizer.md
[container]: testing/container-and-deployment.md
[build-context]: testing/image-build-context.md
[pricing]: testing/pricing-and-models.md
[landing]: testing/landing-and-delivery.md
[sandbox]: testing/sandbox-and-read-guard.md
[workflows]: testing/workflow-instances.md
[local]: testing/local-provider.md
[local-review]: testing/local-review-blocks.md
[run-waits]: testing/operator-run-waits.md
