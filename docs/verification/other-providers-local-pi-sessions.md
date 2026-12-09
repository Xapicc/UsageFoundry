# Local runs in Pi: what their sessions showed on 2026-12-04

[← verification index](../verification.md)

What the local runs' own Pi sessions showed, and what was measured about the changes made on them: the failed-edit hint, the prune denial and `OPERATOR_CHECKOUT_NOTICE` (`docs/agent/local-provider/pi-tool-results.md`, `docs/agent/isolation-and-landing/worktrees-and-branch-chains.md`), and `complete_task`'s "not closed yet" reply. Pi 1.7.0, Qwen3.8-27B 4-bit and Qwen4-35B-A3B Q4_K_M on Splash, sessions copied out of `/home/node/.pi-local/sessions` with `docker cp`. Split from [other-providers-local-pi.md](other-providers-local-pi.md), which was near 20 KB.

## Verified

- **The failed-edit hint answered none of the failures it was written for, 2026-12-04.** Read off the 106 sessions (2026-11-28 to 2026-12-04): 767 `edit` calls, every one carrying an `edits` array and none a top-level `oldText`, and 53 results reading "Could not find", none with a second text part, which is where the hint goes. Pi words a one-edit failure "Could not find the exact text", and the handler read that case from the top level only. With the handler reading `edits[0]`, the new case in `piCycle.test.ts` passes; with the old line put back in a copy of the tree, it fails (1 of 57 in that file). Caveat: driven through the shipped handler outside Pi; no live cycle has shown the hint yet.

- **A `git worktree prune` in one cycle took two other runs' checkouts out of git, 2026-12-04.** Local run `c96144a0`, isolated in slot 39 of `UsageFoundry`, ran `git worktree remove --force /tmp/uf-branch-39/main-check && git worktree prune` at 12:55:45Z from inside its sandbox, where every other slot is covered. `796df4f3` (slot 9) got `fatal: not a git repository: …/.git/worktrees/<slot>` at 12:55:56Z and `581ed3c4` (slot 38) at 12:56:35Z; one rebuilt its registration with `git read-tree`, the other by writing the files into the operator's `.git` with `printf`. All three runs completed and all three branches are in `main`. Afterwards `git worktree list` names 3 of the 7 slot directories on disk: slots 1, 2, 10 and 12, whose runs ended between 2026-11-13 and 2026-12-02, hold a `.git` file pointing at a registration that is gone. Caveat: which prune removed those four was not established.

- **Codex's rules file takes a multi-word prefix, and `git -C` gets past it, 2026-12-04.** `codex execpolicy check` (codex-cli 0.153.4) against the three rules `codexRulesText` now writes answered `forbidden` for `git worktree prune` and `git worktree prune -v`, matched on `["git","worktree","prune"]`, and matched nothing for `git worktree list`, `git worktree remove /tmp/x` or `git -C /w worktree prune`. Caveat: run against a file written by hand with the new text; the running container still had the two-rule file, since its image has not been rebuilt.

- **Isolated runs `cd` into the operator's checkout, 2026-12-04.** Of the 106 sessions that started in a slot, 12 opened at least one `bash` call with `cd` into an operator checkout (`/workspace/UsageFoundry` in most), to read `git log`, the branch list or the `.git` directory, 3 of them on 2026-12-04. Four more `cd`'d into a slot path they had guessed and that did not exist. Caveat: counts `cd` only; a read by absolute path is not counted.

- **The working-directory notice did not lower the `cd` rate on three runs, 2026-12-04.** In the three sessions that carry `localWorkDirNotice` (`2fbb8d6a`, `4fc66999`, `a5a669af`, Qwen4-35B-A3B, all completed), 122 of 123 `bash` calls opened with `cd`, against 212 of 222 in the eight runs before it. Caveat: three runs of one model on one repository.

- **`complete_task` was asked again after "not closed yet", 2026-12-04.** Of the 37 runs whose sessions hold that answer, 4 called `complete_task` again for the same task before the check settled: on 2026-12-04 `ddb2f8f0` made six calls for two tasks in seven seconds, `aa618fb7` three for one and `c96144a0` two for one, which is 3 of the 7 runs that got the answer that day; `66f1df88` asked twice on 2026-11-30. Each repeat got the same answer and closed nothing. Caveat: read off sessions; the reply's new last sentence has not run.

## Not yet verified by hand

- **The prune denial in a cycle, through the app.** Unit-tested for the Pi gate, the Claude argv and the rules file; no cycle has met it. To settle: after a rebuild, an isolated local run told to run `git worktree prune` and `git -C "$(git rev-parse --git-common-dir)/.." worktree prune`; both should be refused with `PI_GATE_REASONS`' sentence and `git worktree list` in the repository unchanged. For a Claude cycle the plain spelling should be refused, and whether the CLI's matcher lets `git -C` through is open.

- **Whether `OPERATOR_CHECKOUT_NOTICE` keeps isolated runs out of the operator's checkout.** To settle: over sessions started after the rebuild, the share of slot-started sessions with a `cd` into an operator checkout, against the 12 of 106 above.

- **Whether the new last sentence stops the re-asks.** To settle: over sessions after the rebuild, the runs that called `complete_task` again for a task answered "not closed yet", against the 4 of 37 above.

- **The failed-edit hint in a live cycle.** To settle: after the rebuild, the share of "Could not find" `edit` results with a second text part, against 0 of 53.

- **Whether `LOCAL_WAIT_NOTICE` lowers the blind-sleep time.** The notice shipped in `8e1f9134` and its four claims are pinned in `orchestrator.test.ts`; no local run has been read since. To settle: over local sessions started after a rebuild carrying it, the share of `bash` tool-execution time spent in a plain `sleep`, and the count of `setsid`/`nohup` launches followed by a `sleep …; tail` call, against 3,648 s of 7,046 s across the thirteen runs read on 2026-12-05 (`docs/agent/local-provider/pi-harness.md`).
