# Architecture

[← Documentation index](README.md)

```
src/lib/
  transcripts.ts   JSONL parser — incremental byte-offset reads, dedupe; and
                   `parseCompactionBoundary`/`readCompactions`, a separate pass
                   for the compaction records, off the metering path entirely
  windows.ts       5-hour block + weekly rollups, burn rate, projection,
                   calendar day/week/month history (display only)
  toolComposition.ts  what *filled* those contexts — tool calls paired with the
                   size of the result that answered them, denominated in
                   characters because a `tool_result` carries no usage block;
                   its own dedupe key and rollup, never a cost source
  contextSamples.ts  how full a live run's context is, sampled off its own
                   transcript (or a Codex rollout) and kept as a series for
                   the run page's chart. It measures and records; nothing acts
                   on it
  pricing.ts       per-model rates, cache-TTL multipliers, fast mode
  modelCatalogue.ts  which model ids this install may start work on: the
                   operator's list, seeded from the table above so there is
                   no second answer to which models exist. Validation and
                   never a guard — it reaches the doors that start work and
                   no budget, mode or isolation choice
  modelDiscovery.ts  asks `/v1/models`, at boot and daily, with the credential
                   runs bill against, and adds what the list was never offered.
                   Adds and never edits; an install that never touched its
                   list reads the additions as its default and stays unpinned
  adminApi.ts      Admin API client (rate limits, usage, cost) w/ pagination
  budget.ts        policy evaluation
  orchestrator.ts  the run loop as named phases: `RunState` is hydrated once and
                   is the shared mutable every phase reads and writes; per cycle,
                   prepare → guards → rescan → build → spawn → settle → decide, and
                   `startRun` is the loop over them with `closeRun` in its
                   `finally`. Re-exports every name it used to own, lifted into the
                   modules that follow, so nothing that imports it moved
  runEvents.ts     the run's event vocabulary and its one write path: the
                   `RunStatus`/`RunEvent` types, the SSE bus, persist-then-
                   publish, the ops projection `logLifecycle` performs on the
                   life events, and the one sink a parser with no branch for a
                   type reports through
  streamLine.ts    one line of Claude Code's `stream-json` output, folded into
                   the cycle's totals: the hook and refusal readers, the cost
                   fold of a `result`, and what a cycle is still inside — the
                   tools it has not come back from and the background
                   sub-agents, published on the bus rather than written to
                   `run_events`
  piStreamLine.ts  the Pi provider's half of the same fold: one line of a local
                   cycle's `--mode json` stdout, and the log's name for a Pi
                   tool
  codexStreamLine.ts  the Codex half: one line of `codex exec --json`, stated
                   in Claude Code's tool vocabulary, and the notice latch the
                   wall and policy refusals settle against
  codexRefusals.ts  the Codex wall and the content refusal, read in Codex's own
                   words — the two predicates a `codex` refusal is asked by,
                   kept beside the parser that latches them
  injectionFates.ts  what this app put into a run's window, and what a
                   compaction took from it: the survival table, pinned to the
                   CLI version it was read off, and the notice one compaction
                   leaves on the run's log
  sandboxOverlay.ts  what one child may write, and what a sandboxed `Bash` may
                   not read: the per-child write set and its bubblewrap argv,
                   the read boundary, and the Codex half of the same write set
  childEnvironment.ts  the environment a spawned child is handed, and what it
                   is stripped of: the credential and telemetry strip, the
                   context-regime variables it reports, and the telemetry and
                   GitHub credentials a cycle carries
  liveStream.ts    the pure half of /api/runs/live/stream, the one SSE
                   connection /runs/live holds for every running run: each
                   tail's length and byte budget, and each event cut to the
                   line a tile draws
  liveTiles.ts     that stream folded into the page's tiles, client-side
  cycleInvocation.ts  what one work cycle *says* and how it is invoked — the
                   next prompt and every notice appended to it, `cycleEnding`'s
                   two contracts, and `buildArgs`. Lifted out of the file above,
                   which re-exports each name it used to own, so nothing that
                   imports `@/lib/orchestrator` moved. `buildCodexArgs` and
                   `buildPiArgs` beside it are the other two providers' argv
  piCycle.ts       what a local cycle's Pi is spawned with: its root-owned
                   per-cycle config directory (`models.json`, `settings.json`,
                   `mcp.json`, the operator's rules), the bubblewrap around the
                   whole process, its environment, and where its sessions are
  piTask.ts        the run's prompts given back, word for word, after a compaction
                   in that cycle
  piMgvault.ts     mgvault in that cycle: the service the enabled plugin names,
                   and the extension that does its hooks' work inside the sandbox
  piExtensions.ts  the operator's own Pi extensions: what the stacks' receipts
                   record, the switch per extension in Settings, and which ones
                   a cycle loads (only in a mode that already has `bash`)
  runTasks.ts      the background tasks a run started, reduced from the
                   `system:task_*` events the loop above already stores — the
                   log feed drops every `system:` line on purpose, so this is
                   their only reader. Pure and client-safe, over the events the
                   run page already holds: no route, no poll, no new column.
                   Never a sub-agent delegation, which is its own event kind
  backgroundWork.ts  what a work cycle does with the background sub-agents it
                   starts: the ceiling on the CLI's wait for them, derived from
                   what is left of the run's time limit, and the note the next
                   cycle opens with when the CLI stopped any. Pure, over
                   `runTasks.ts`'s reducer and `budget.ts`'s worked clock
  fileCostNotice.ts  what a `Read` of this repository's largest files costs,
                   generated once at `createRun` and frozen on the row, because
                   the appended prompt is part of the cached prefix
  tmpdirNotice.ts  the literal `$TMPDIR` a sandboxed Bash command gets, derived
                   from the child's uid and frozen on the row for the same reason
  readGuard.ts     an optional generated hook plugin (off by default) that
                   refuses a whole re-read and caps one read, delivered on the
                   same `--plugin-dir` list; root-owned code, agent-writable
                   ledger beside it
  tokenEconomizer.ts  Microsoft's TokenEconomizer (Claude Code hooks over a
                   Python package baked into the image), loaded as one more
                   `--plugin-dir` on Claude cycles when its Settings switch is
                   on; state on its own named volume. Off by default
  tokenEconomizerReport.ts  one repository's TokenEconomizer record for the
                   Project manager's fold — what it did, never a saving
  notify.ts        the outbound webhook: one signed, vendor-neutral, six-field
                   JSON body per ending that needs a person, fire-and-forget
                   beside `logLifecycle` and never awaited; off unless the
                   environment names a URL and a secret
  git.ts           the one way this app runs git — argv only, environment scrubbed
  diff.ts          a run's <base>...<branch> as a budgeted file list + patches
  gitDirWatch.ts   the keys, hooks and `info/attributes` in a repository's
                   git directory that make the operator's own git run a
                   command, compared between a run's start and its end. Pure,
                   and the report types are `apiTypes.ts`'s
  gitDirRead.ts    the disk and database half: reads that directory without
                   running anything planted there, once before a run's first
                   cycle and again after every terminal status, onto the row
  runTouchScan.ts  the files a run's `kind: "tool"` events named, as one indexed
                   range scan over `run_events` — `readCountsFor`'s own CASE,
                   unfiltered by tool name and keeping the rows it drops at its
                   `ELSE NULL`, which are the touches outside the checkout
  runTouches.ts    the pure half of the same feature: the touched set differenced
                   against the diff's file list, into four groups. Reaches
                   nothing, because `RunTouches.tsx` imports it — the split is
                   what keeps `node:fs` out of the browser bundle
  pathMap.ts       a path hierarchy as a drawable tree over any per-file
                   payload, and the fold plan under it: a depth cutoff when
                   over budget, never a top-N and never `capGraph`'s
                   degree-first prune, so no file is ever dropped. Holds no
                   map's vocabulary — the payload and its directory rollup are
                   the caller's — and reaches nothing, for `runTouches.ts`'s
                   own reason
  touchedMap.ts    `pathMap.ts`'s payload for the picture at
                   /runs/[id]/touched: those four groups as a directory tree,
                   the node set files and the layout the path hierarchy,
                   because tool → file is a star. Adds no field that could be
                   read as an outcome
  conflictMap.ts   `pathMap.ts`'s second payload, for the picture at
                   /runs/[id]/conflicts: a pending merge's conflicted files as
                   a directory tree, sized by clash count and filled by git's
                   conflict type. A file the preview never opened carries a
                   *null* count and never a zero, because `landState.ts` reads the
                   merged content of only the first `MAX_CONTENT_FILES`
  review.ts        the on-demand reviewer (a third, deliberate child process)
  reviewCoverage.ts  which changed lines a reviewer not shown them read itself,
                   out of its own stream; pure, and what Land asks of an approval
  land.ts          the landing claim and the four exits that take one — Land,
                   Commit, Purge and Deliver — and the re-exports that keep
                   `./land`'s pre-split surface unchanged; what they read
                   before acting is in landState.ts, the merge into the
                   checkout and its resolution in landResolve.ts, the push in
                   landDelivery.ts and the branches page in landBranches.ts —
                   split on 2026-11-29 so each part is its own file
  landState.ts     what a land, a resolution or a delivery reads before it acts:
                   the branch's state, its squashes, the preview and the conflicts,
                   and the shared refusals all three exits ask
  landResolve.ts   conflict resolution on the run's branch: the throwaway resolve
                   checkout, the merge opened into it, and the agent that settles
                   the text
  landDelivery.ts  Deliver's outward half: the verify-gated push, the pull
                   request, and the state the card reads from it
  landBranches.ts  the branches page and the deletion doors: the inventory, the
                   careful Delete and the branch-deletion reads they share
  projects.ts      the operator's own checkouts across the mounts — branch,
                   upstream, ahead/behind as of the last fetch, unmerged
                   branches — and a press each to push the current branch to
                   its upstream and to fetch that upstream's remote
  repoLock.ts      one repository's worktree registry, one caller at a time —
                   it waits rather than refusing, because the run loop is one
                   of the four callers; `landing` in land.ts is the other
                   claim, over the operator's checkout, and it refuses
  checkoutClaim.ts who is writing to a finished run's checkout from outside a
                   work cycle — a resolution being set up, a Commit or a
                   Purge — so that none opens under another; keyed on the
                   branch, which a chain's links share; imports nothing, so
                   `reopenRun` in orchestrator.ts can read what land.ts takes
  verifyCommand.ts what an operator's Land check may be, and nothing that runs
                   one — split from landGate.ts, which spawns, so the Settings
                   field can warn about a shell line without dragging
                   node:child_process into a client bundle
  chat.ts          the orchestrator chat (a fourth, deliberate child process),
                   and the shared spawn a workflow's deciding block reuses
  chatProposals.ts the chat's proposals and questions: the rows, the pure plans,
                   and the approval decisions — re-exported by chat.ts in full,
                   which keeps the turn this module reads around
  chatStream.ts    what a turn's output says while it is still being produced —
                   pure, so the durable half can be tested without a child, and
                   it counts an event type it has no branch for rather than
                   dropping it
  mcpTools/        the /api/mcp tool surface: the four definition lists, by
                   subject, and the per-tool handlers the route dispatches to,
                   in eight files — in src/lib/ because a route file may export
                   only its HTTP methods, `runtime` and `dynamic`
  workflows.ts     saved graphs of run blocks — form input, never a run; and
                   the blocks that decide what to run, which are not
  workflowGraph.ts what a graph is on the wire, and every refusal decidable
                   without the disk; re-exported by workflows.ts, not in full
  workflowSpec.ts  the pure half of an instance — the normalised spec, and what
                   its next step is, from the spec and the runs it already
                   holds; re-exported by workflows.ts, not in full
  workflowBlockTurn.ts
                   the half of a block turn that works the block's own row — a
                   turn's spend and verdict, and the shape of each block kind's
                   outcome; the state between turns stays in workflows.ts;
                   re-exported by workflows.ts, not in full
  workflowPlans.ts what a press of Run or a proposal would run, with every
                   refusal the disk never gets to see; re-exported in full
  workflowHalt.ts  what a halt does to one instance, from rows alone; the
                   transaction that walks it stays in workflows.ts;
                   re-exported by workflows.ts, not in full
  workflowReading.ts
                   instance rows as the page and the boot read them — tallies,
                   block rows, the one board reading; reads only;
                   re-exported by workflows.ts, not in full
  schedules.ts     when a saved workflow presses its own Run — the one place
                   an agent starts with nobody present
  workspace.ts     the folder walk, shared by the picker and the chat's tools
  knowledge.ts     an Obsidian vault in one of the mounts, read as a link
                   graph — parse, resolve, cache; read-only, and no write path
  vaultSkill.ts    the vault-lookup skill a run is handed: generated per spawn
                   as a plugin directory, never installed into ~/.claude
  dreaming.ts      failures that recurred, counted from the transcripts'
                   is_error results — its own incremental cache, never the
                   usage scan's; writes nothing
  dreamingLedger.ts  what a night wrote into the vault and what each night
                   decided — the deduplication key and the retraction list,
                   since the vault has no history of its own
  dreamingRun.ts   the half that spends: selects what has recurred and is
                   unwritten, starts one run in the vault (on a branch when
                   the vault is a repository that can be isolated), and the
                   nightly clock over it, the second clock in this app after
                   schedules.ts, and it never catches up after a boot
  dreamingLanding.ts  carries such a night's branch from the run ending to the
                   merge queue, and claims its signatures only once it landed
  dreamingProjects.ts  the night's project pass: unread finished runs and
                   closed board tasks grouped by repository, the prompt
                   section that grows each repository's project note, and
                   the board task for a test it files when a reported
                   regression's fixes changed no test file
  knowledgeGraph.ts  what the graph view shows before anything draws it —
                   the search query, the colour groups, the filters, the
                   local-graph walk, and the settings the browser stores
  forceLayout.ts   the force-directed layout under it: Barnes-Hut repulsion,
                   link springs, centring, and an alpha that cools to a stop
  canvasView.ts    what every <canvas> needs and none of them owns: the
                   world/screen transform, the cull rectangle, framing, the
                   nearest-within-reach hit test, device-pixel sizing under a
                   ResizeObserver, the wheel's deltaMode, the colour probe.
                   Knows what a pixel is and never what is drawn on it
  db.ts            SQLite (runs, events, reviews, chats, proposals, workflows,
                   schedules, settings)
  toolInventory.ts what the agents can run beyond what the image ships:
                   UF_PY_TOOLS, UF_GH_EXTENSIONS and the stacks' receipts
                   parsed, resolved on the agents' PATH (UF_AGENT_PATH, which
                   is the child's and not the server's), and counted against
                   run_events — four readings composed into one word
  stacks.ts        the receipts the boot-time stack applier wrote, typed and
                   validated. A reader: what a stack installs is decided by a
                   file on the host and applied before the server starts
  updates.ts       what the app asks the host's updater for, and when it says
                   the restart may happen. It replaces nothing itself:
                   scripts/updater/uf_updater.py does, on the host
src/app/api/       usage · account · runs · branches · projects · calibrate ·
                   settings · folders · chat · mcp · workflows · knowledge · tools
```

Transcripts are re-read incrementally: only bytes appended since the last scan
are parsed, and a partial trailing line is left unconsumed for the next pass.
