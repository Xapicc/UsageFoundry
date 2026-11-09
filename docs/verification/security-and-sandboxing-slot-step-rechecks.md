# Verification: Security and sandboxing, whether a link planted at a run's slot between a step's check and the step is followed

[← Verification index](../verification.md)

Kept apart from [security-and-sandboxing-server-git-slots.md](security-and-sandboxing-server-git-slots.md), which this continues: its last two *Not yet verified* items (board tasks `9e0badc3` and `2dbe18b7`) ask whether a link swapped in after `isSlotDirectory` and before the use gets through. The entry below measures that for the four steps board task `8ccb63c6` names; those items still read as inferred there, because this file was written without editing that one.

## Verified

- **A link planted at a run's slot after a step had checked it was followed
  by the stamp's `update-ref`, the handoff card, an assist's cwd, the
  verify command and its switch back at `d6bc737b`, and is not with the
  change, 2026-11-09.** Board task `8ccb63c6`, git 2.39.5. Each case plants
  the link from inside `spawn`, just after the first git child following
  the check has been started in the real slot (that child has already
  changed directory, so it ran where the check looked and everything after
  it runs where the link points), and the link's target is a checkout of
  another repository with the run's branch name out. Driven through the
  real `createRun` and run loop for the stamp and handoff (the stub CLI
  commits once, and the planter is armed from its spawn), and through
  `assistCwd` and `verifyBranchForReview` on recorded rows for the rest.
  At `d6bc737b` all ten cases first written failed: with the link planted
  after the stamp's branch read, or after its last `commit-tree`,
  `update-ref` moved the far repository's branch; the handoff's `status`
  ran through the link and a card was written; `assistCwd` returned the
  link (and, for a run with isolation off, a folder that had become one);
  the verify command ran with the far checkout as its cwd (its recorded
  `realpath(".")` was the far directory), a check whose slot became a link
  after its `rev-parse` of the branch passed on the far checkout's status,
  and `switchBack`'s `checkout` moved the far checkout to the branch the
  slot was meant to go back to, from either plant point. With the change
  each case ends with no git child through the link and the far branch
  where it was, and where the step has a sentence for it (the stamp's and
  the handoff's log lines, the verify command's refusal) the one the
  earlier checks already give. The stamp now asks again after `headBranchOf` and, through a new
  required `refuseWrite` on `stampBranchCommits`, immediately before
  `update-ref`; `emitHandoff` asks again before its `status`, and its
  seeded-file reads ask `repoPathFor` again before the branch read and
  before `seededOnBranch`; `assistCwd` asks both proofs again after
  `headBranchOf`; the verify command is guarded before `runVerify`, after
  it, and again before the status reads; `switchBack` asks before each of
  its three children. `slotLinkAfterCycle.test.ts`' last `describe`; drive
  it with `npx tsc -p tsconfig.test.json --outDir .test-build/<tag> && node
  --test .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Each of the
  twelve guards fails exactly its own case when removed alone (compiled
  build edited in place): the cases for the folder's branch read, the
  verify command's exit and the `switchBack`'s leftovers read were added
  after the first run and were not run against `d6bc737b`'s source, so
  those three rest on that removal and not on a failing-before run.
  Caveat: the link was planted by the test from a wrapped `spawn`, not by a
  chat turn or another process, so the few synchronous lines between a
  check and the child it guards are not driven; for a probed subcommand
  (`update-ref`, `status`, `checkout`) `git()` resolves the cwd's realpath
  as it is called and refuses a call whose cwd has stopped naming it
  (`prepareContentCall`'s location fingerprint), which is read in code and
  not driven here. Not covered: the `checkout` at the start of
  `runOnSwitchedBranch`, which follows `switchBlocker`'s awaits, and
  `seededOnBranch`'s own chain of reads once it has started, which Land and
  Deliver share.

## Not yet verified by hand

- **Whether the location fingerprint alone refuses a probed call whose
  slot became a link between the probe's first child and the call's.**
  Inferred from `prepareContentCall`, which reads `realpathSync(dir)` as
  the call starts and `watch`es the spelling; this change adds a check in
  front of it and never relied on it. Settle with a wrapped `spawn` that
  plants the link after the first probe child of an `update-ref` in a slot,
  with the check in front of it removed, then read whether `update-ref` was
  spawned through the link.
