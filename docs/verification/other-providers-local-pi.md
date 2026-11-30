# Local runs in Pi

[← verification index](../verification.md)

What was measured about the Pi harness local runs are spawned in (`docs/agent/local-provider/pi-harness.md`), against Pi 1.7.0 (`@earendil-works/pi-coding-agent`, the Dockerfile's `PI_VERSION`) and Splash.app serving Qwen3.8-27B 4-bit, in this image under the compose seccomp profile.

## Verified

- **Pi will not run from a config directory it cannot write, and runs from a root-owned sticky one, 2026-11-28.** Root's 0755 with root's files: exit 1, "EACCES … mkdir '/opt/pi-agent/settings.json.lock'" and "EACCES … open '/opt/pi-agent/auth.json'". The same directory at 1777: exit 0, a full JSON stream, and the agent's `auth.json` and `models-store.json` beside root's unchanged `models.json` and `settings.json`.

- **A session is one flat file named by its header's id, and `--session <file>` resumes it, 2026-11-28.** `--session-dir` held `2026-11-28T13-03-36-109Z_01a22241-….jsonl`, not grouped by directory; resumed with `--session` on that path, the header carried the same id and the model answered from the first cycle. Through the app on a throwaway second instance (`usagefoundry:pi-harness`), a run reopened with a follow-up resumed the same session id and answered a code word only its first cycle had been given, ending `done`.

- **Context files load from every directory up to the root, and from the config directory, 2026-11-28.** A marker in `AGENTS.md` at the checkout, its parent, `CLAUDE.md` two levels up and `AGENTS.md` in `--agent-dir` all reached the request's system prompt.

- **A positional prompt starting with `@` is a file include, after `--` as well, 2026-11-28.** `-- "@notes.txt what does this say?"` failed before any request with "Error: File not found: …/notes.txt what does this say?".

- **A refused connection is an exit 0, 2026-11-28.** Against a port nothing listened on, Pi retried three times (`auto_retry_start` ×3), ended with `auto_retry_end {success:false, finalError:"Connection error.: connect ECONNREFUSED …"}` and an assistant `message_end` whose `stopReason` was `error`, then `agent_settled`, and exited 0.

- **`SIGINT` to the process group ends a cycle in about a second with exit 130 and no `agent_settled`, 2026-11-28.** Sent eight seconds into a reply, inside the bubblewrap; the stream stopped mid-delta.

- **The whole-process bubblewrap confines Pi's own file tools, 2026-11-28.** Outside the app, `bwrap --ro-bind / / … --bind <checkout> … --tmpfs <sibling tree>` around `pi`: the `write` tool got EROFS outside the checkout and wrote inside it, `read` of a file under the covered tree got ENOENT, `bash` could not write outside, and `curl` to the local server answered 200. Through the app (an isolated `acceptEdits` run on the test instance): a write to `~/.claude` was a read-only file system, `.credentials.json` could not be opened, `/data` was empty, the environment held no `ANTHROPIC_`, `OTEL_` or `CLAUDE_CODE_` variable, `pkill` was refused by the gate, and a file written inside the checkout was committed. Writes to the main checkout first "succeeded" into the covering tmpfs and reached nothing on disk; with `--remount-ro` added, both `touch` and the `write` tool failed there with EROFS.

- **A local run end to end, through the app, 2026-11-28.** On the test instance with the taskboard on: the agent called `mcp__uf__list_my_tasks` (declared directly), read, edited and ran `python3 check.py` inside the sandbox, committed on its branch, and the run ended with its spend unknown and 59,882 tokens counted; the frontier review of the local branch started on its own. The sign-in's probe of `/v1/chat/completions` accepted Splash.

- **A rules file in the per-cycle config directory grew the conversation every cycle, 2026-11-28.** Pi names `AGENTS.md` by its path in the system prompt, and the config directory is new each cycle. A session started from one directory and resumed from a second kept its first system prompt and gained a second system message of 20,216 characters naming the new path; the resumed request was 11,498 tokens against 8,454 for the same resume with the rules on `--append-system-prompt`, whose system prompts were byte-identical with no message added. Splash cached the shared prefix in both (5,920 and 5,856 tokens). Recorded through a proxy against Splash, outside the app.

- **A kill of a Pi cycle leaves its commands running, and the sweep stops them, 2026-11-28.** In this image under the compose profile, against a stand-in OpenAI server that had Pi run `sleep 7777`: after SIGINT, SIGTERM and SIGKILL to the process group the `sleep` was alive, reparented to pid 1, and the child had ended `signal: SIGINT, code: null` rather than Pi's exit 130. It was alive without `--new-session` too, and with SIGTERM sent first. With `UF_PI_CYCLE` in the environment, `killPiCycleLeftovers` run as the agents' uid killed the shell and both `sleep`s of `sleep 7777 & sleep 7777`, and none was left. Outside the app's run loop.

- **This container's root cannot read an agent process's `environ`, 2026-11-28.** Root (`CapEff a80425fb`, no `CAP_SYS_PTRACE`, the same set the running install reports) read 0 marked entries from a sandboxed command's `/proc/<pid>/environ`; uid 1000 read the mark and could signal the process.

- **A PID namespace takes every command with it and breaks `ps`, 2026-11-28.** `--unshare-pid` without `--proc` started under the compose profile and left no survivor after the same ladder; inside it `ps -e` failed with "fatal library error, lookup self", the only `/proc` being the outer one. `--unshare-pid --proc /proc` failed as before ("Can't mount proc on /newroot/proc").

- **An install denial applied before the binds is read back, and after them is not, 2026-11-28.** Through `piSandboxArgs` as it was and bubblewrap 0.8.0: a credential file inside a writable root, a `denyRead` directory inside the checkout, and a path in both `denyRead` and `denyWrite` each returned their contents. With the denials after the binds, a Pi cycle's `bash` got ENOENT for the path denied both ways and "Permission denied" for the credential file in its checkout, and a `touch` in the denied tree got EROFS.

- **A credential file that is not there stopped every local cycle, 2026-11-28.** On a throwaway instance with no Claude sign-in (`usagefoundry:bench-base`, sandbox on, its own volumes), eight local runs each ended in under a second on "Pi exited with code 1" with `bwrap: Can't create file at /home/node/.claude/.credentials.json: Read-only file system` on their logs: the managed policy names the file and `piSandboxArgs` bound `/dev/null` over it whether or not it existed. With missing credential files dropped by `piSandboxPolicy`, the same eight runs on the same instance completed.

- **The skipped rules through the app, 2026-11-28.** On that instance, with this operator's five rule files in its `~/.claude/rules` and a Python-only repository: each local run logged "No file in this repository matches the paths of interface-copy.md, typescript.md in the operator's rules" once, before its first cycle.

- **Stop through the app kills what the cycle left, 2026-11-28.** On the throwaway instance, a local run was stopped from the API while its `bash` ran `uv run --frozen pytest` (four processes of the cycle alive): the run's log read "Stopped 5 processes this work cycle's commands left running after Pi exited", with the shell, `uv`, the two Python processes and a resource tracker by pid, and none of the checkout's processes was left twenty seconds later. Across the other 55 local runs of that session no sweep killed anything and none failed to run; their cycle directories were gone and each run's sessions sat in its own directory.

- **A cycle sees only its own directories in Pi's stores, 2026-11-28.** A Pi cycle's `ls` of `.pi-local/cycles` and `.pi-local/sessions` listed its own config directory and its own run's directory; another cycle's `mcp.json` and another run's session were ENOENT, a `touch` in the session store got EROFS, and the cycle wrote in its checkout.

- **Pi resumes a session in the directory its header records, 2026-11-28.** A session resumed with `--session <file>` from another directory kept its first `<cwd>` in the system prompt and ran `bash` there (`pwd` printed the recorded directory, and a `touch` failed EROFS under a sandbox built for the new one). With the recorded directory removed, Pi exited 1 with no event and "Stored session working directory does not exist".

- **The gate refuses a wrapped command and lets a mention through, in Pi, 2026-11-28.** With the generated extension loaded by `-e`: `timeout 5 pkill -f …` came back as the gate's refusal, and `git commit -m "fix; pkill the zombie handler"` ran (and failed for want of a repository).

- **A board Pi cannot reach is said on stderr, and one it reaches is declared, 2026-11-28.** With `mcp.json` naming a port nothing listened on, the first request declared the seven built-in tools, the extension wrote its one line to stderr and Pi exited 0. With a stand-in MCP server at the URL, the request declared `mcp__uf__list_my_tasks` and stderr was empty.

- **Pi reads the reserve this app writes, and sends the cap as `max_completion_tokens`, 2026-11-28.** Pi's own `SettingsManager` over this app's `settings.json` returned `reserveTokens` 32,768 for a 131,072 window and 16,384 for 65,536, against 16,384 with no key. A request at the default 128,000 window carried `max_completion_tokens: 32000`.

- **The system prompt and tool declarations are the same bytes across cycles and config directories, 2026-11-28.** Three cycles of one session, each from a new config directory with the same appended file: `messages[0]` and `tools` were identical, and the prompt carries no date. A session whose last cycle was killed mid-command resumed with a "No result provided" tool result in the orphaned call's place, and one whose last line was truncated resumed.

- **A model id with `/` or `:` reaches the server as written, 2026-11-28.** `mlx-community/Qwen3-Coder-30B-4bit`, `qwen3-coder:30b` and `some-model:high` (with `--thinking low`) were each the request's `model`, the last with `reasoning_effort: low`; `off`, `xhigh` and `max` went out as `none`, `xhigh` and `max`.

- **mgvault reaches a Pi cycle, tools and index, 2026-11-30.** Pi 1.7.0 in a throwaway container of `usagefoundry:latest`, against a stand-in OpenAI server and the real mgvault service, the directory and argv made by this app's compiled `preparePiCycleDir` and `buildPiArgs`, the URL by `piMgvault` from the real `plugin-container`. The first request declared `mcp__mgvault__search`, `read` and `project_brief` after Pi's tools (after its four read-only ones under `plan`) and carried the project's index after the prompt; a `search` call returned ranked notes; a resumed cycle kept the first index and gained records for its own prompt and no second one. Once as uid 1000 inside `piSandboxArgs`' bubblewrap under the compose seccomp profile. Caveat: outside the run loop, no read boundary, a stand-in model.

- **The operator's transcripts are covered in a Pi cycle's sandbox, 2026-11-30.** In the running container as uid 1000, bubblewrap with `piSandboxArgs`' argv from this app's compiled code: without `transcriptDirs`, `ls ~/.claude/projects` listed 433 entries; with it, none, and a write there failed with EROFS. Caveat: a shell in the sandbox, not a Pi cycle through the app; `~/.claude/history.jsonl` was still readable.

- **A failed call gains mgvault's record, and a compaction gives the index again, 2026-11-30.** Same setup. `ModuleNotFoundError: No module named 'pytest'` from `bash` came back with the recorded failure after it. At a threshold compaction between two turns, `triggerTurn: false` put the message after the next reply and `deliverAs: "steer"` put it in the next request; after `agent_end`, `triggerTurn: false` stored it and no further request was made.

- **A cycle without the service goes on, 2026-11-30.** Pointed at a port nothing answers on: exit 0 in 1.6 s, Pi's built-ins and no mgvault tool declared, the index replaced by `MGVAULT UNAVAILABLE`, and four lines on stderr. Caveat: a refused port; a host that drops packets is bounded by the 2 s timeouts and Pi's 10 s wait for a `direct` server, neither timed.

- **mgvault through the app, 2026-11-30.** On the operator's install, rebuilt with the change, three isolated local runs of one task (`7d643d13` and its two automatic fix rounds) against Splash serving Qwen3.8-27B 4-bit. Each called `mcp__mgvault__search`; the first session holds the project's index and records as a `custom_message`, the project matched from a `.uf-worktrees` slot, and no log line said mgvault was missing. A `read` of a path without its `repo:` prefix was refused by the service and retried with it. Caveat: the prompt asked for the search, so this is not evidence a model reaches for it unasked; no cycle compacted, and no call earned a failure record.

## Not yet verified by hand

- **Whether a local model uses mgvault unasked, and whether it helps.** To settle: the same task twice, the plugin on and off, with no mention of it in the prompt, compared on the review's verdict and the rounds it took.

- **The session standing through the app.** Measured against Pi with this app's functions, outside the run loop. To settle: on a test instance, move a finished local run's worktree, reopen the run with a follow-up, and read its first log line.

- **A threshold compaction at the new reserve.** The stand-in conversation was too short for Pi to find anything to summarise, so no `compaction_start` was seen at 100,000 of 131,072 tokens. To settle: the long local run below, with `contextTokens` 131,072, and the token count at its first `compaction_end`.

- **Whether Splash refuses a request whose prompt and `max_completion_tokens` exceed its window.** The reserve was changed on the arithmetic, not on a refusal seen. To settle: `curl` Splash's `/v1/chat/completions` with a prompt near the window and `max_completion_tokens` larger than what is left.

- **A long local run that compacts.** `compaction_end` is read and logged but no run here has reached Pi's threshold. To settle: a local run with a small `contextTokens` at sign-in (say 65,536) on a task that reads many files, and its log.

- **A local run on a server other than Splash.** Only Splash answered a Pi cycle. To settle: sign in to LM Studio's OpenAI endpoint and run the end-to-end task above.

- **The vault skill in a Pi cycle.** `--skill <plugin>/skills` is emitted and unit-tested; no Pi cycle has loaded it. To settle: switch the vault skill on, run a local run that asks a vault question, and check the skill's tool call in the log.

- **Reopening an isolated run whose slot another run took.** On the test instance, reopening the first isolated run after a second run had been given the same slot failed before any cycle on "a branch named … already exists". Not investigated; it is the worktree step, not the harness.
