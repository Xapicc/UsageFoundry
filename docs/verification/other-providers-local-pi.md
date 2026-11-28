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

## Not yet verified by hand

- **A long local run that compacts.** `compaction_end` is read and logged but no run here has reached Pi's threshold. To settle: a local run with a small `contextTokens` at sign-in (say 65,536) on a task that reads many files, and its log.

- **A local run on a server other than Splash.** Only Splash answered a Pi cycle. To settle: sign in to LM Studio's OpenAI endpoint and run the end-to-end task above.

- **The vault skill in a Pi cycle.** `--skill <plugin>/skills` is emitted and unit-tested; no Pi cycle has loaded it. To settle: switch the vault skill on, run a local run that asks a vault question, and check the skill's tool call in the log.

- **Reopening an isolated run whose slot another run took.** On the test instance, reopening the first isolated run after a second run had been given the same slot failed before any cycle on "a branch named … already exists". Not investigated; it is the worktree step, not the harness.
