# mgvault in a local cycle

[← local-provider index](../local-provider.md)

Read before editing `src/lib/piMgvault.ts`, the mgvault half of `piMcpJson` and `preparePiCycleDir` in `src/lib/piCycle.ts`, or `mgvaultFile` in `buildPiArgs`.

- **A local cycle gets mgvault from the plugin Settings › Plugins switched on, and never as a plugin.** `piMgvault` finds the enabled plugin whose manifest is named `mgvault` and takes one thing from it, the service's base URL out of `.mcp.json`. No second switch, so the two providers cannot disagree about whether a run has the knowledge base; off, the cycle is what it was before. Read per cycle off the same `enabledPluginDirs()` a Claude cycle is handed. A plugin that is on and cannot be used is a line on the run's log and a cycle without it, the taskboard's rule.

- **Nothing in the plugin directory is executed.** It is in a workspace mount, where an agent can write it, and a Claude cycle runs its hook scripts outside any sandbox. A Pi cycle's whole process is confined (`pi-harness.md`), so running `session-start.sh` from this server would be a cycle's way out: edit the script, wait for the next cycle. The hooks' requests are made instead by `piMgvaultExtensionSource`, an extension of this app's, root's 0644 in the cycle's config directory, inside the sandbox.

- **`MGVAULT_URL` is the one variable expanded, and what is left may hold no reference.** The file is an agent's to edit and the environment is this server's, so expanding any name in it would put `UF_AUTH_TOKEN` in an `mcp.json` every cycle reads; and Pi expands `${VAR}` and runs `!command` itself. A URL with a credential, a query or no `/mcp` at its end is refused. The file is opened without following a link, and no reason on the log quotes it.

- **The tools are declared `direct` and by pattern, in every permission mode.** `mcp__mgvault__search`, `read` and `project_brief` are read-only, so `plan` and `default` get them too. Both halves are needed, the board's reasons (`cycle-environment.md`): without `exposure: "direct"` nothing is declared, and without the `--tools` pattern an explicit list drops it. The extension says on the log when the first request declares none. The name is not the one a Claude cycle sees (`mcp__plugin_mgvault_mgvault__*`).

- **The information is a message in the conversation, never the appended prompt.** The project's index rides a new session's first prompt as a `custom_message`, and what bears on a prompt rides that prompt. The index changes between cycles, and a resumed session whose appended prompt changed is given the new one mid-conversation and keeps both. A resumed cycle registers with the service and is given no second index. The text is fenced as the plugin's `session-start.sh` fences it: control characters removed, a tag inside defused, cut by line at 1,500 bytes (3,000 after a compaction), and the cut announced.

- **The hooks are four, at Pi's events, and none can fail a cycle or hold it.** Session start and every prompt at `before_agent_start`, a failed `bash`/`read`/`grep`/`find`/`edit`/`write` at `tool_result` (Claude's names, the plugin's matcher), and a compaction at `session_compact`. Each request is bounded at 2 s and a failure is one line per kind on stderr. Only the index says in the conversation that the service is down, so an agent does not take silence for nothing recorded.

- **After a compaction the message steers only between two turns.** `deliverAs: "steer"` puts it in the next request, and `triggerTurn: false` there put it one request late. After `agent_end` it is `triggerTurn: false`, because a steering message would start a turn in a cycle that had finished.

- **What this costs and does not cover.** Three tool declarations and an index on every local cycle's prompt. Auto-memory is reported `off`, since Pi loads none of Claude Code's and the service would otherwise hold it back as a duplicate. The service is unauthenticated and the sandbox shares the network, so this grants a local cycle nothing its `bash` could not already reach. `SubagentStart` has no counterpart, Pi having no sub-agents.
