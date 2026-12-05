# What the test suite covers, and what earns a test: workflow instances, loops and schedules

[← testing index](testing.md)

This page is part of the index at [testing.md](testing.md), which holds the bar every test is held to, the check that the index is complete and the first sections; the git and landing sections are on [testing-git-and-landing.md](testing-git-and-landing.md) and the install's edges and its pages are on [testing-edges-and-pages.md](testing-edges-and-pages.md). It was split off when that page outgrew the size every other doc keeps to. It is built the way they are: one section per topic file under `testing/`, each with a table of the test files whose grounds that file holds, and an "Also in" cell naming the other topic files that hold grounds for the test by name. The rule for the cell is in the intro of [testing-edges-and-pages.md](testing-edges-and-pages.md). A test file's row is on the page that holds its section, so a test whose grounds are spread across pages carries labels this page defines for files on another one.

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

[board-mcp]: testing/board-mcp-surface.md
[bodies]: testing/request-bodies-settings-and-run-streams.md
[chat]: testing/chat-turns-and-threads.md
[cycle]: testing/work-cycle-prompts-and-endings.md
[decider]: testing/model-decider.md
[delivery]: testing/delivery.md
[edges]: testing/dependency-edges-and-rivals.md
[fleet]: testing/fleet-stop-and-hold.md
[functions]: testing/function-list-queue-to-proposals.md
[gates]: testing/workflow-gates.md
[harnesses]: testing/test-harnesses.md
[local-review]: testing/local-review-blocks.md
[loop-board]: testing/workflow-loop-board.md
[loop-endings]: testing/workflow-loop-endings.md
[merge-queue]: testing/merge-queue.md
[pick-ups]: testing/workflow-pick-ups.md
[pricing]: testing/pricing-and-models.md
[queue]: testing/run-queue-and-admission.md
[refusals]: testing/chat-proposal-door-refusals.md
[schedule-routes]: testing/workflow-schedules-and-routes.md
[sign-in]: testing/sign-in-limits.md
[tasks]: testing/taskboard-authority-and-moves.md
[workflows]: testing/workflow-instances.md
