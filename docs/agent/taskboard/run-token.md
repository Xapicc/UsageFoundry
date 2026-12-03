# The per-run token: what authorises a work cycle's board tools

[← taskboard index](../taskboard.md)

Read before editing `mintRunCapability` or `revokeRunCapabilities` in `src/lib/chat.ts`, the `{ kind: "run"; runId }` arm of `CapabilitySubject`, the run's `--mcp-config` argv, or `notHeldByRun` and the run-subject handlers in `src/lib/mcpTools/taskboard.ts`.

**The run id comes from the token and never from the call, and that sentence is
the entire authorisation of this surface.** `CapabilitySubject` gained a third
arm, `{ kind: "run"; runId }`, and it is the one whose id is load-bearing rather
than descriptive: `complete_task` passes `subject.runId` to `updateTask`, which
compares it against the row's own `claimed_by_run_id` through
`taskTransitionRefusal` — the same pure function the operator's route and the
chat tools ask. Ahead of it, `notHeldByRun` refuses `complete_task` and
`release_task` on a task the run does not hold that nobody has claimed — open,
or closed by somebody else — in a sentence naming no title. It words a refusal
and permits nothing: the rule lets `from === to` through, so a `done` task
another run closed came back as completed by this one, and `releaseTask`
refused an open task by quoting its title, both for any id on the board — two
writes answering as a read wider than `get_my_task`'s. An id on no row and a
task another holder has claimed still reach the rule's sentences, which name
the holder and never the title. A task the run *does* hold that is already
`done` is answered from its row before any close is tried — completed by this
run, or closed by the operator, whose close leaves the run column set — since
the same no-op would report a close the call never made, and the run repeats it. **No tool on this surface takes a run id**, and that is not an
omission to be tidied: an argument would be a work cycle able to close every task
on the board by guessing an id out of a list, and `list_my_tasks` hands it a list.
`create_task` places what it files the same way — `origin: "run"`,
`created_by_run_id`, the folder, and the parent — from the token and the run's own
row rather than from the arguments, which is why its schema has no `folder` and
no `mountId`. **The folder a run reads the board for and the pair it may file
against are two answers and must not be collapsed into one.** The read compares
a string against `tasks.folder` and needs no mount; the write is the
`mount_id`/`folder` pair `normalizeTaskInput` proves, and that door refuses half
a pair by design. `describeFolder` returns a null `mountId` for a path under no
configured mount — a mount the operator renamed or removed while a run was in
flight — so passing it through beside a live folder refuses **every**
`create_task` that run makes, for half a pair it never named, over a field its
schema does not have. Filing therefore drops both when the mount cannot be
identified and the task lands unplaced, which the tool result says rather than
claiming a folder: an unplaced brief is still a brief, and a message asserting
one would send the model looking for it on a project board. The one exception is `parentTaskId`, which a run may name because
it may find something while working a task other than the one it was started for;
it defaults to the first task the run was started for, and a parent that has been **deleted** is
dropped rather than refused, because otherwise an operator deleting a brief
mid-flight would have every `create_task` refused by `createTask`'s
dangling-parent check and the new brief — the thing worth keeping — would be
lost to the state of a row it is only annotated with.

**The token is minted per run, lives as long as the run's loop and is revoked
outright, with no grace.** `mintRunCapability` and `revokeRunCapabilities` in
`chat.ts` follow `otlp.ts`'s `ingestTokenFor` rather than `mintCapability` beside
them, and the difference is the clock: a chat turn's capability expires on
`CHAT_TIMEOUT_MS` because a turn that has not finished by then is not going to,
where a run has no such bound — parks, resumes, the 429 ladder, a weekly wall —
so a lifetime here would be a run whose tools stop existing partway through,
which reads as a model that chose not to call any. It is `Infinity` plus a
revocation in `startRun`'s `finally`, on every path the loop can leave by, and
**unconditionally** rather than gated on the setting: a run that had the board for
its first cycles and lost it to a Settings edit still minted a token, and a
revocation that fires only when the feature is currently on is one an operator
switching it off would skip for exactly the runs it matters for. It is minted
once per run and re-used across cycles for the exporter credential's reason — a
token per cycle is one more thing to revoke on each of the paths a cycle can end
on — and where OTLP's revocation waits out a batching timer, this one does not:
a tool call is synchronous with a child that no longer exists, so there is no
tail to lose, and a grace would be a window in which a token recovered from a
sibling's `/proc/<pid>/cmdline` still closes tasks. `security.md` carries what a
recovered one is worth and why the tool list is the bound that answers for it.

**A run's MCP config is deliberately not strict, and the claim is not the
config.** `--mcp-config` rides every cycle's argv; `--strict-mcp-config` never
does. The chat child passes it because its tool surface is closed by design — an
orchestrator turn is meant to reach this app and nothing else — where a work
cycle's is not: the operator's own MCP servers, configured in the `~/.claude`
this app mounts, are part of what their agents work with, and strict here would
strip every one of them out of every run the moment the setting was switched on.
That regression is invisible from inside this app and would read, to the
operator, as their servers having broken. The **file** is written per cycle even
though the token in it is per run, and removed in the cycle's own `finally`: a
config left on disk is a live capability, where the token it names is bounded by
the loop. Ownership is passed as `null`, which is the opposite of the chat's and
is stated rather than absorbed — the run child is not in `UF_CHAT_GID` and must
not be, so there is no file mode separating two work cycles from each other.
`security.md` holds what that costs.
