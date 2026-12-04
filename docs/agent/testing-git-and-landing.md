# What the test suite covers, and what earns a test: git, landing and the merge queue

[← testing index](testing.md)

This page is the third part of the index at [testing.md](testing.md), which holds the bar every test is held to and the check that the index is complete. It is built the way that page is, and the way [testing-edges-and-pages.md](testing-edges-and-pages.md) is: one section per topic file under `testing/`, each with a table of the test files whose grounds that file holds, and an "Also in" cell naming the other topic files that hold grounds for the test by name. The rule for the cell is in the intro of [testing-edges-and-pages.md](testing-edges-and-pages.md). A test file's row is on the page that holds its section, so a test whose grounds are spread across pages carries labels this page defines for files on another one.

## [The git this app runs](testing/git-children.md)

| Test file | Also in |
|---|---|
| `git.test.ts` |  |
| `runTrailers.test.ts` |  |
| `runTrailersCycle.test.ts` |  |

## [The filter probe in front of this app's git](testing/git-filter-probe.md)

| Test file | Also in |
|---|---|
| `gitFilterProbe.test.ts` |  |

## [Landing, delivery and the land gate](testing/landing-and-delivery.md)

| Test file | Also in |
|---|---|
| `landAfterVerify.test.ts` | [contention] |
| `landIndexLock.test.ts` | [contention], [harnesses] |
| `landMovedBranch.test.ts` |  |
| `landUnwind.test.ts` | [contention] |
| `landView.test.ts` | [cards] |
| `landWithoutIdentity.test.ts` |  |
| `repoLock.test.ts` |  |

## [A link planted while a door of land.ts awaited](testing/link-rechecks.md)

| Test file | Also in |
|---|---|
| `landDeliverLinkRechecks.test.ts` |  |
| `resolveLinkRechecks.test.ts` |  |
| `pastSquashLinkRechecks.test.ts` |  |
| `commitDeletePurgeRechecks.test.ts` | [data-dir] |
| `slotLinkAfterCycle.test.ts` | [slots], [slot-links], [land-verify] |

## [Deleting a landed branch, a squashed chain's second land and a reused slot](testing/branch-deletion-and-slot-reuse.md)

| Test file | Also in |
|---|---|
| `deleteBranch.test.ts` |  |
| `diffSlotReuse.test.ts` |  |
| `landAfterSquash.test.ts` | [resolution] |

## [The verify gate in front of Land](testing/land-verify-gate.md)

| Test file | Also in |
|---|---|
| `landGate.test.ts` |  |
| `slotLinkAfterCycle.test.ts` | [slots], [slot-links], [link-rechecks] |

## [Deliver, and Push of the operator's branch](testing/delivery.md)

| Test file | Also in |
|---|---|
| `deliverBlockRun.test.ts` | [pick-ups] |
| `deliverMovedBranch.test.ts` |  |
| `deliverRun.test.ts` |  |
| `delivery.test.ts` |  |

## [Projects: Push, fetch and the inventory](testing/projects-push-and-fetch.md)

| Test file | Also in |
|---|---|
| `projectPush.test.ts` |  |
| `projects.test.ts` |  |

## [Another git process in the operator's checkout](testing/landing-contention.md)

Cases in `landAfterVerify.test.ts`, `landIndexLock.test.ts`, `landUnwind.test.ts`, `land.test.ts` and `mergeQueue.test.ts`, each listed under its own section, that pin what a land does when another git process holds a lock in the checkout.

## [The merge queue](testing/merge-queue.md)

| Test file | Also in |
|---|---|
| `mergeQueue.test.ts` | [resolution], [contention] |
| `mergeQueueDrain.test.ts` | [fleet] |
| `mergeQueueOrder.test.ts` |  |
| `mergeQueueView.test.ts` |  |

## [Conflict resolution: its checkout, limits and refusals](testing/conflict-resolution.md)

| Test file | Also in |
|---|---|
| `conflictedPaths.test.ts` |  |
| `midOperationSlot.test.ts` | [landing] |
| `resolutionBudget.test.ts` |  |
| `resolutionMarkerless.test.ts` |  |
| `resolutionSilence.test.ts` | [merge-queue] |
| `resolveCheckout.test.ts` |  |

[slots]: testing/checkout-slots.md
[slot-links]: testing/slot-links.md
[fleet]: testing/fleet-stop-and-hold.md
[data-dir]: testing/data-dir-retention-and-migrations.md
[pick-ups]: testing/workflow-pick-ups.md
[landing]: testing/landing-and-delivery.md
[link-rechecks]: testing/link-rechecks.md
[merge-queue]: testing/merge-queue.md
[contention]: testing/landing-contention.md
[resolution]: testing/conflict-resolution.md
[cards]: testing/components-usage-and-run-cards.md
[land-verify]: testing/land-verify-gate.md
[harnesses]: testing/test-harnesses.md
