# An operator session's wait on its runs

[← security index](../security.md)

Read before editing `src/lib/runWait.ts`, `src/app/api/runs/watch/route.ts`, `src/app/api/runs/wait/route.ts`, the `watch_runs` tool in `src/lib/operatorMcp.ts`, or the `/api/runs/wait` line in `src/middleware.ts`.

A Claude Code session that started runs through `/api/operator/mcp` had no way to be told when one stopped, short of polling `get_run`. Claude Code documents no way for an MCP server reached over HTTP to start a turn in a session (its channels are stdio servers it spawns itself), and it does take a turn when a background command it started exits. So `watch_runs` answers with a `curl` for the session to start in the background, and `GET /api/runs/wait` holds that request open until the first of the named runs stops working. The exit is the wake.

- **The wait carries a capability, never `UF_AUTH_TOKEN`, because the command it rides in is written into the operator's shell and the session's transcript.** The operator MCP is registered so that the master token reaches neither — a `headersHelper`, or a variable Claude Code expands itself ([middleware-login-and-sessions.md](middleware-login-and-sessions.md)) — so a session's shell usually has no token to send, and should not be given one for this. `POST /api/runs/watch`, behind the ordinary gate, mints 32 random bytes per wait and keeps them in module state keyed by their SHA-256, so the map never holds a value that opens anything. What one opens is the statuses of the runs it was minted for, once.

- **A capability is spent when its wait connects, and one never connected dies after ten minutes.** That is what makes the copy left in the transcript harmless: by the time anybody could read it, it has been used or has expired. It is module state rather than a row because a restart ends every held wait anyway. The `curl` then exits non-zero, and the `howTo` the watch answers with tells the session to ask again.

- **`/api/runs/wait` is exempted from the edge gate and checks its own credential, and `/api/runs/watch`, which mints it, is not exempted.** The exemption is `/api/mcp`'s: a credential held in module state, which the edge runtime cannot read. Removing the route's check makes any run's status readable by anybody who can reach the port, so keep the line in `middleware.ts` and the check together. A refused wait writes no audit row, as an exempted path's refusal must not; it is a GET, which `auditMutation` does not wrap. `src/middleware.test.ts` pins both halves.

- **The answer is run ids and statuses, and never a title.** It follows the webhook body in `notify.ts`: a title is text a model can write, and a capability is a weaker credential than the token that reads one through `get_run`.

- **The command's address is the `Host` the caller dialled, which is why the operator MCP forwards `host` to the handler it calls.** `req.url` carries the server's bind address in production, which a shell on the host cannot dial. `UF_PUBLIC_URL` wins when it is set, for a proxy. Both words of the command are single-quoted, because `Host` is the caller's text.

- **`paused` does not end a wait, and `waiting-for-stack` does.** A full window parks a run and the sweeper picks it back up by itself, so a session woken for it would have nothing to do but wait again. The stack park is the one only a person ends, which is why `notify.ts` notifies for it. Every member of `TERMINAL_STATUSES` ends a wait, and so does a run deleted while it is waited on, which reads `not-found`.

- **A held wait reads its runs again every 30 seconds, as well as on each status event.** The event ends it promptly. The re-read is for a status written without one, because a wait that misses its run's ending never returns, and the session then looks exactly like one whose run is still going.

- **What is not established: that an idle interactive session wakes on the exit.** Claude Code's documentation says a `-p` session takes one more turn with a background command's outcome, and says nothing either way about an interactive session waiting for input. What has been measured is in `docs/verification/interface-pages-and-api.md`.
