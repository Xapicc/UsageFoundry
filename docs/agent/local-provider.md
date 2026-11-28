# The local provider

> **Read before editing `localProvider.ts`, `localCertification.ts`, `certifyingReview.ts`, `/api/runs/[id]/review` and its `send-back`, `/api/local-provider`, the `local` branch of `runIteration` or the cycle loop in `orchestrator.ts`, `certificationOf` in `land.ts`, or the verdict a review of a local branch is asked for in `review.ts`.**

A third value of `runs.provider`: a model behind an Anthropic-compatible API on a machine the operator runs, signed into from Settings > Local model. Experimental, on the `local-provider` branch. Every rule below fails silently — nothing throws, and a local run that broke one looks like a local run that worked.

Each rule now lives in the topic file its heading links to, moved verbatim on 2026-11-27 when this file passed 20 KB: find the rule by its lead claim below and open that one file.

## [A local cycle's environment, meters and credentials](local-provider/cycle-environment.md)

- A local run is Claude Code pointed elsewhere, and the difference is the environment and nothing else.
- A local cycle's base URL and tool-deferral switch are set on the child, because the server's environment no longer points anywhere.
- A local cycle's reasoning effort is its own setting, `medium` by default.
- A local cycle's own MCP server loads its tools up front, never behind tool search.
- Every work cycle's Python caches its bytecode in the checkout's own git directory.
- A local cycle waits fifteen minutes for a byte, not three.
- One local run works at a time unless the operator says otherwise.
- A local cycle compacts against the window the sign-in names, not the one the CLI assumes.
- A local cycle has its own `CLAUDE_CONFIG_DIR`, and that is what keeps it out of every meter.
- The subscription credential can never reach the local server.
- Every model role is named, not only `--model`.
- Spend is unknown, not zero, and so is live telemetry.

## [Signing in, and starting a local run](local-provider/sign-in-and-runs.md)

- The sign-in is a probe and a row.
- The model is frozen at the door and the endpoint is read per cycle.
- The chat can propose a local run, on the same terms as the form.

## [Certifying a local branch: the review, the verify command and Send back](local-provider/certification-and-review.md)

- A branch any local run committed to does not land and is not delivered until a frontier model's review of its tip says APPROVE.
- So an auto-resolve batch buys no resolution for such a branch.
- The frontier model is the existing review, held to a verdict.
- Such a branch is reviewed when its run ends, not when somebody remembers to press Review.
- The verify command runs before the frontier model is asked.
- ESCALATE certifies nothing and starts nothing.
- A rejection is sent back from the review card, at most `localFixRounds` times per branch.
- What this does not stop.
