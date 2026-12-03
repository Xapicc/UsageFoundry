# Verification: Security and sandboxing, the `stands` each caller of `seededOnBranch` hands it once its read has begun

[← Verification index](../verification.md)

Split from [security-and-sandboxing-land-and-resolver-rechecks.md](security-and-sandboxing-land-and-resolver-rechecks.md), which was past 20,000 bytes. Its entry for board task `ab8ff82c`, since moved to [security-and-sandboxing-seeded-read-and-card-preview.md](security-and-sandboxing-seeded-read-and-card-preview.md), drove each caller's argument at the callee's first ask; this continues it to the two asks after.

## Verified

- **Each caller's `stands` for `seededOnBranch` now holds at the two asks
  after the first, 2026-11-13.** Board task `f912db37`, git 2.39.5, Node
  22.23.4, on `ba743730`. `seededOnBranch` asks `stands` before its `log` and
  before each of its two `ls-tree`s (the target's, then the run's base). The
  `ab8ff82c` cases plant ahead of the first ask, so a caller whose argument
  held there and not after (a proof that answers once and is then cached)
  passed every case. `landState`, `landRun`, `seededForDeliver` and
  `pushAndOpen` were not driven between the `log` and the `ls-tree` at all;
  the handoff's was driven at the second ask only.
  - Harness: `landResolverRechecks.test.ts`, the describe "and keeps refusing
    it once the read has begun", nested in "each caller of seededOnBranch hands
    it a proof that refuses a link". Nine cases: the four callers at each of
    two points, and the handoff at the later one, its earlier point being the
    older describe's last case. A link to a copy of the operator's checkout
    is planted as a child of the read exits, on a branch carrying `.env`:
    either its `log --name-only`, or its first `ls-tree`. The matcher names
    the target the exit measures from, `refs/heads/main` for Land and the
    handoff and `refs/remotes/origin/main` for Deliver. The first point has
    the callee's second ask refuse, the second its third.
  - `.env` has to reach the branch after the first read of it, or the card's
    read refuses it before the press begins. So for `landRun` and
    `pushAndOpen` a commit of `.env` is made, from inside the spawn wrapper,
    as the first child after that read is spawned: `landState`'s `rev-list`,
    and `pushAndOpen`'s first `remote get-url`. Neither child's answer
    bears on the refusal. For the Deliver card the commit is made between
    its `landState` and its own read, and the case first reads the card
    unlinked and asserts it refuses over `.env` itself, in a sentence that
    is not the moved-folder one, so that the later sentence cannot be the
    file's.
  - With the arguments: no `log` or `ls-tree` ran through the link, and
    each caller's own refusal came back, as in the older cases. The Land
    card poll's `rev-list` and `merge-base` still read through the link
    after the refusal, so it asserts on the seeded-file read's children
    alone; the other four assert that no git child at all ran through it.
    `main` in the copy, the bare remote and `landed_at` were untouched.
  - Without them, each of the five call sites turned into `() => true` in the
    compiled `land.js` or `orchestrator.js`, one at a time: the caller's two
    new cases failed, and the older first-ask case of the same caller with
    them (the handoff's two, its older case being the one at the `log`).
    No other case failed.
  - A stateful argument, which is what the cases are for: each caller's
    argument made honest for its first N asks and `() => true` after. At N=1
    the caller's two new cases failed and its older first-ask case passed,
    except the handoff's older case, planted at the `log`, which also failed.
    At N=2 only the case planted at the first `ls-tree` failed. That is the
    separate power of the two points: the `log`'s catches the second ask
    and the `ls-tree`'s the third.
  - Stable: 18 runs of the describe alone, six at a time, all nine passing
    every time. Planted as the child exits and not as it spawns, for the reason
    in `slotLinkAfterCycle.test.ts`' harness (board task `fc5a11ed`).
  - Caveat: in-process, mutations made in the compiled build and not in the
    source, and run against `landResolverRechecks.test.ts` alone. The file's
    count was 63 cases and is now 72. The stateful mutations are counters,
    the one kind of statefulness the brief named. All five arguments are
    stateless in the code today, read from it and not measured.

## Not yet verified by hand

- **As root, through the built app.** The same open item as the main file's
  first, and settled the same way. Press Land and Deliver on a run whose branch
  carries `.env` from the built, standalone server, with a link planted at the
  checkout between the card's read and the press's, and read that the press
  refuses with "Could not read which files … carries".
