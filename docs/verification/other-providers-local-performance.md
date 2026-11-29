# Verification: Local-provider performance

[← Verification index](../verification.md)

Measured on 2026-11-28 on the M5 Ultra (64-core GPU, 96 GB) against `mlx-community/Qwen3.8-27B-4bit` served by
Splash from the `splash-m5ultra` checkout with Splash.app's launch options (`--max-memory 48G --max-cache-disk 0
--max-context 262144`), CLI 2.1.319 in the container, `localRunEffort` medium and `localAutoReview` on. The
harness is `scripts/local-bench/` (`bench.py`, `proxy.py`, `replay.py`). "Stock Splash" is
`m5ultra/calibration` at c04273bd; "patched Splash" adds its branch `perf/agent-prefix-cache` (b337500b, 63100435).

## Verified

- **A tool search cost a local run a full re-read of its conversation, 2026-11-27.** Splash.app 1.7.3's server log of a
  day of local runs on this install: 597 requests, 1,709 s to first token and 7,919 s of decode. Six requests were the
  first after a `ToolSearch` had added a deferred tool (`mcp__uf__list_my_tasks`, `complete_task` and their
  neighbours) to the request's tools; each reused at most 11,616 of 113,716-213,096 tokens and took 89.4, 182.4,
  191.1, 165.9, 167.5 and 101.5 s: 898 s together, 53% of the day's time to first token and 9.3% of its model time.
  Qwen's chat template renders the tool list first in the system turn, so a tool joining it moves the head every
  cached prefix starts from. Read from the log; the request bodies of that day were not recorded.

- **Patched Splash answers the request after a tool search from cache, 2026-11-28.** `replay.py` on a recorded pair
  (the last request before a search for `mcp__uf__` tools and the first after it, 16 then 19 tools), both padded to
  about 121,000 tokens, `max_tokens` 1, a fresh server each: stock answered the second in 74.8 s with 11,552 tokens
  cached; patched in 1.57 s with 120,672 cached, its head's tool signature unchanged across the search. The pair was
  recorded from a bench run; the padding is source text, not a conversation.

- **With `alwaysLoad` this app's tools are in the first request and nothing joins the head, 2026-11-28.** The recording
  proxy showed every request of a local cycle carrying the eight `mcp__uf__` tools from the first (24 tools, one tool
  signature for the whole batch) where before they arrived through `ToolSearch` (16 tools, then 17 to 20).

- **On four bug fixes in a 184-file Python repository, the change cut time to first token by about two thirds,
  2026-11-28.** `bench.py`'s `winnow` suite (four bugs seeded into a one-commit winnow snapshot, graded by hidden checks
  and by its own 3,400-test suite failing nothing the seed does not), two runs at a time, stock Splash restarted and a
  fresh copy seeded before each batch, two batches a side. Before (main): 2,401 and 1,823 s for the batch, 3,851 and
  3,098 s of run time, 624 and 272 s to first token, 660,675 and 319,198 tokens prefilled, five and three tool
  signatures, the worst request 164.2 s at 144,815 tokens with 8,192 cached. After (this branch): 1,224 and 1,622 s,
  2,292 and 3,027 s, 142 and 170 s, 177,621 and 213,284 prefilled, one signature each, the worst request 12.3 s. Every
  branch of all four batches passed. The batch times also move with what the model generated (175,778 and 161,729
  output tokens before, 134,629 and 150,359 after), so time to first token and tokens prefilled are the measured
  effect; the batch time's 33% (means of two) is not attributable to it alone.

- **Patched Splash alone keeps the prefix as well, 2026-11-28.** The same `winnow` suite on main (no `alwaysLoad`, so
  the eight `mcp__uf__` tools still came through `ToolSearch`) against patched Splash: one tool signature for the batch
  (15 tools at the head, the deferred ones declared where their search returned them), the worst request 11.2 s, and
  1,219 tokens prefilled a request against 2,963 and 1,492 before and 1,110 and 1,134 with `alwaysLoad`. Requests of
  146,329 and 155,511 tokens came back with 138,912 and 148,032 cached. All four branches passed. The model called the inline-declared tools twelve times (`list_my_tasks`, `get_my_task`, `create_task`,
  `comment_on_task`), none refused. One run of that batch went to 270,000 output tokens and 3,355 s, through a compaction, so its batch time says nothing about either change.

- **On eight small tasks the change was smaller and within the run-to-run spread, 2026-11-28.** `bench.py`'s `mini`
  suite (contexts under 40,000 tokens), two at a time: before (main, stock Splash) 709 s, 110 s to first token, 7 of 8
  passing; after (this branch, patched Splash) 556 s, 73 s, 7 of 8. The same miss both times, a `max_length` edge.

- **Four local runs at once finished a batch sooner than two, 2026-11-28.** The `mini` suite on this branch and
  patched Splash (whose default is four concurrent requests): `maxConcurrentLocalRuns` 2 took 556 s; 4 took 384 s and
  447 s in two batches, passing 8 and 7 of 8, about 242 against 174 output tokens a second across the machine. The
  `winnow` suite at 4 took 1,031 and 1,064 s against 1,224 and 1,622 s at 2 (140,397 and 112,287 output tokens against
  134,629 and 150,359), every branch passing; each run took longer and time to first token rose to 260 and 219 s from
  142 and 170, the prefills interleaving with the other lanes' (of C4's 261 s, 160 were each request's own prefill, 45
  decode of other lanes and 56 their prefill; no cached prefix was lost). The default stays 1 (`budgets-and-guards/concurrency-and-install-ceiling.md`);
  4 is what this machine and Splash's own lane default measured best at. Two batches each, at contexts up to about 160,000 tokens.

- **`localRunEffort` low was slower than medium and passed fewer, 2026-11-28.** The `mini` suite at four at a time:
  464 s, 108,282 output tokens, 6 of 8 against medium's 384 s, 92,845 and 8 of 8. Low also renders reasoning
  instructions ahead of the tool list, so its sessions shared no cached head with medium's.

- **Thinking is most of a local cycle's output, 2026-11-28.** The proxy's usage readings over one `mini` batch: 68,670
  of 96,533 output tokens (71%) were thinking, a median of 196 a request and 5,212 at the 99th percentile. A
  2,048-token thinking cap would have removed 13,027 of them. Not tried, since the bench sits near its ceiling and
  could not show what a cap costs in quality.

- **Inside the run sandbox a Python test suite took 38% longer, all of it the python stack recompiling its standard
  library, 2026-11-28.** winnow's suite (3,400 tests, many spawning Python subprocesses) in a bench checkout, one run at
  a time, through a local cycle's `Bash`: 69.2 and 69.3 s with 121 s of user CPU, against 50.0 s and 31 s run
  directly in the container. The checkout's `.venv` points at the `python` stack's CPython 3.13
  (`/var/lib/uf-stacks/pkg/python/python`, python-build-standalone `install_only`), whose standard library ships
  3 `.pyc` files and is root's at 755, so no process the agent uid starts can cache what it compiles: importing
  `winnow.cli` took 0.11 s a process in the sandbox against 0.023 s. With `PYTHONPYCACHEPREFIX` on a writable
  directory the same command took 51.2 s (33 s user) on the first run and 49.7 s on the second. The tests that spawn
  processes carried it: `test_two_processes_one_winner` 12.1 s against 3.0. Seven tests also fail only in the sandbox
  (process visibility, `pgrep`), unrelated to the time. Not changed: precompiling at install executes the downloaded
  interpreter, which the `archive` verb promises never to do (`docs/agent/security/stacks.md`), and a shared
  writable cache prefix is a second directory every run can plant code in for the others.

- **A per-cycle bytecode cache in the checkout's own git directory took the sandboxed suite back to 51 s,
  2026-11-28.** This branch's `pythonCacheEnv` sets `PYTHONPYCACHEPREFIX` to `<git dir>/uf-pycache`, the worktree's
  `.git/worktrees/<slug>` for an isolated run. The same one-command local cycle as above: the prefix reached its
  `Bash` (`…/.git/worktrees/uf-local-bench-winnow7-78523df9139a-1/uf-pycache`), and the suite took 51.9 s and 51.4 s
  with 37 s of user CPU, against 69.2 s and 121 s without it. Outside the sandbox the prefix changed no test's outcome
  (the same 8 failures with and without it); in the sandbox 17 and 18 failed against 15, the process-timing tests that
  also vary between runs without it. One run, one repository.

- **The python stack compiled at install starts a process in a sixth of the time, 2026-11-28.** The applier's
  archive `bytecode` key, written into this install's `stacks/python/stack.json`: the boot reinstalled the stack,
  its receipt reads "byte-compiled python/lib/python3.13", 1,037 `.pyc` files sit root-owned under its 755
  `__pycache__` and nothing under `{pkg}` is the agent's. Ten processes importing ten standard-library modules as the
  agent uid took 0.29 s against 1.64 s with the cache prefix pointed at an empty directory and `-B`, which is how every
  process ran before. Not measured through a run's sandbox; the per-cycle cache above covers what a cycle compiles of
  its own repository.

- **Opus and the local model on the same four tasks: the local runs spent 2.6 times as long in the model, 2026-11-28.**
  `bench.py run winnow … --provider claude` against the same suite on a fresh copy each, four runs at once on both sides,
  one batch each, this install's own settings: `claude-opus-5-5[1m]` at `xhigh` and Qwen3.8-27B 4-bit at `medium` on
  Splash.app 1.7.3-5-g63100435 (`--max-memory 64G`), whose one tool signature for the batch is the app's first real
  run of the prefix fix. Opus: 2,110 s of run time, 992 s for the batch, 87,095 output tokens over 160 requests, 656 s
  in the model and 920 s in tools (from the transcripts' timestamps). Local: 2,520 s, 868 s, 121,188 tokens over 162
  requests, 1,727 s in the model and 623 s in tools. So 1.4 times the output at about half the rate while generating —
  133 against 70 tokens a second, the local figure with four runs sharing the GPU and its time to first token inside
  it (211 s). By task the spread is wide: Opus wrote 50,017 tokens on `abspath` where the local run wrote 17,361, and
  the local runs wrote 47,381 and 41,635 on `jpeg` and `payswithin` against 8,228 and 20,143. Every branch passed its
  hidden checks; one Opus branch failed one more suite test than the seed (`test_an_upstream_that_never_answers_still_records_the_prefix`,
  a network timeout), not rerun. Opus spent $7.22 by the CLI's figures.

- **Splash keeps every replayed reasoning token in the prompt, and on a read-heavy cycle that was 4% of the context, 2026-11-28.** Pi 1.7.0 sends each earlier assistant turn's thinking back as `reasoning_content`, the field Splash.app streams it in (recorded through a proxy, `localRunEffort` medium, this branch's `models.json`). One Pi cycle of eight requests over four files of this repository (one read of 24,000 tokens): its last request replayed as sent was 29,164 prompt tokens and with every `reasoning_content` removed 27,939, a difference of 1,225, which is the reasoning tokens of the seven responses before it to the token; a three-request cycle gave 2,580 against 2,525, its 55 reasoning tokens, and the same 55 with a later user turn appended, so the template drops none of it at a turn boundary. Thinking was 1,232 of that cycle's 2,487 output tokens. Every request after the read was answered with all but 44 to 913 of its tokens cached; the replay without reasoning re-read 25,795 tokens in 11.5 s, since the cached state holds the reasoning. Outside the app, one cycle each, and a cycle that reads less and thinks more would carry a larger share.

- **Telling a Pi cycle not to draft edits in its reasoning did not reduce its thinking, 2026-11-28.** Read off eleven real local sessions first: 308,143 of 428,381 output tokens were thinking, two lines of it arithmetic, and sixteen turns of 2,000 or more thinking tokens (76,035 together) ended in nothing but a read, the model having composed its replacement text before reading what it replaced. A sentence in the appended prompt asking it to compose an edit in the tool call was then tried against the same build without it, on a throwaway instance (`usagefoundry:bench-base` and `bench-notice`, sandbox on, board on, four local runs at once, Splash.app, `localRunEffort` medium), a fresh seed per batch. `mini`, two batches a side: 23,630 and 15,752 thinking tokens without it, 24,407 and 25,605 with; 7 and 7 of 8 passing against 8 and 7. `winnow`, one batch a side, on the three tasks both sides finished: 54,492 against 50,438, every branch passing its hidden checks (the fourth run chased the known pid-file flake for 39 minutes on the notice side and was stopped). Four doc-editing tasks on a snapshot of this repository, which is where the long turns came from, two batches a side: 21,786 and 41,397 without, 87,928 and 43,781 with, a largest turn of 4,920 and 10,951 against 15,574 and 14,242, every branch passing its checks on both sides. The spread between two batches of one side is as large as any difference between the sides, and the long turns were the model working through an index's cross-references, not drafting. Not shipped.

- **Stripping replayed reasoning from a Pi cycle's requests made it slower, 2026-11-29.** A proxy in front of Splash.app removed `reasoning_content` from every earlier assistant turn of each request; the other side went through the same proxy as sent. Throwaway instance (`usagefoundry:bench-base` built at `9cd3092b`, sandbox on, board on, four local runs at once, `localRunEffort` medium). `winnow`, one batch a side: every task took longer stripped (384 s against 295, 948 against 572, 875 against 450, and the fourth stopped by hand at 1,415 s against 951), on 289 requests against 221 and 128,522 thinking tokens against 91,634; every branch passed its hidden checks, the stopped one included. The four doc-editing tasks, two batches a side: 575 s and 473 s kept (88 and 85 turns), 342 s and 1,223 s stripped (54 and 168 turns), every branch passing its checks. In the 1,223 s batch one run came back to a paragraph count it had already settled at turns 26, 45, 77, 90 and 94 of 99, its thinking saying "I think I've been confusing myself": a conclusion reached in reasoning is gone from the next request. What stripping saved was small: `winnow`'s largest conversation peaked at 70,254 prompt tokens against 96,045, the others within a quarter, and the cache held on both sides (194,884 uncached prompt tokens of 11.4 million stripped, 232,391 of 8.9 million kept). One to two batches a side. Not shipped.

- **A local cycle's tool time is test suites, and neither the mount nor the sandbox slows them, 2026-11-29.** Pi's `durationMs` over the fifteen local sessions on this install: `bash` 2,360 s over 518 calls (median 14 ms), every other tool about 7 s; the 57 calls over 5 s were twitchDashboard's `pytest` (65-80 s) and this repository's `npm test` (60-120 s), and 13 of them (846 s) re-ran a suite nothing had been edited since, only to filter its output another way. In a throwaway container of the live image under the compose seccomp profile, with the stacks python and the live cycle's bubblewrap argv, two runs each: twitchDashboard's 986 tests took 72.7/70.3 s on virtiofs, 71.5/68.9 s on the container's disk, 69.2/83.1 s and 69.7/81.6 s in bubblewrap on each (the last two runs only, with a local run sharing the machine); this repository's `tsc` and `node --test` took 57.4-59.6 s in all four. twitchDashboard's suite is one core's work (wall equal to user time), much of it `hashlib.scrypt` in test setup.

- **Keeping a suite's output cut a cycle's re-runs and its time in `bash`, and the batch time did not show it, 2026-11-29.** `keptOutputCommand` (`pi-harness.md`) against the build before it, `bench.py`'s `winnow` suite, throwaway instance (`usagefoundry:bench-base` and `bench-keep`, sandbox on, board on, four local runs at once, `localRunEffort` medium, Splash.app 1.7.3), a fresh seed per batch, two batches a side alternating. Time in `bash` per batch 717 and 968 s before, 570 and 722 s after; a suite re-run with the same first stage and nothing written since 4 (206 s) and 5 (253 s) before, 0 and 2 (104 s) after; six of eight runs grepped the kept file rather than re-running. Batch time 630 and 655 s before, 623 and 1,273 s after, on 87,212 and 80,152 output tokens against 99,053 and 138,789 — one run of the last batch wrote 74,795 alone — so what the model generated, not the tools, set the batch time. Every branch passed its hidden checks; one failed one suite test more than the seed (`test_an_upstream_that_never_answers_still_records_the_prefix`), which passed two of three reruns on that branch, which does not touch it.

## Not yet verified by hand

- **Whether keeping a suite's output shortens a batch.** Two batches a side could not separate the tool time it saved from the spread in output tokens. To settle: four or more alternating `bench.py run winnow` batches a side, compared on run time minus decode time from `bench.py splash`.


- **A stack whose `bytecode` step fails at boot.** The throw-as-failure path and the compile's failure path were read,
  not run: no compile has failed here. To settle: point `bytecode.python` at a file that is not an interpreter in a
  scratch stack and check the receipt is `failed`, `{pkg}` is gone and the next stack still installs.


- **The change on Splash.app itself.** Everything above ran the server from the `splash-m5ultra` checkout with the
  app's options; the app bundles its own copy. To settle: point the sign-in at Splash.app and rerun `bench.py run
  winnow` before and after.

- **Patched Splash with other clients of its Anthropic route.** Its tests cover the dialect; no other client than
  Claude Code was run against it.
