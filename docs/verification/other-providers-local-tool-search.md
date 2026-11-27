# Verification: Tool search on a local provider

[← Verification index](../verification.md)

## Verified

- **Splash takes the sign-in's `tool_reference` probe, 2026-11-27**, `splash serve` from a `splash-m5ultra` checkout (build `src-d9edffa5`) serving `mlx-community/Qwen3.8-27B-4bit` on an M5 Ultra. The request `probeToolReferences` builds, sent by hand with `curl` to `/v1/messages` — two tools, a `ToolSearch` `tool_use` and a `tool_result` whose content is `[{"type":"tool_reference","tool_name":"Read"}]` — came back `200` with `"type":"message"` after 365 prompt tokens. Sent by hand rather than through the function, so this shows Splash accepts the shape and not that the route stored it.

- **The pinned CLI takes `ENABLE_TOOL_SEARCH=true`, 2026-11-27**: the `claude` binary in the running `usagefoundry` container reports `2.1.319` and carries the string "ENABLE_TOOL_SEARCH=true overrides this", the override its own refusal names. Read from the binary, not exercised.

- **A local work cycle defers tools and finds them through `ToolSearch`, 2026-11-27**, the rebuilt container (CLI 2.1.319) against the same Splash. The sign-in kept from before the column existed read `resolvesToolReferences: false`; signing in again through `POST /api/local-provider` stored `true`, and Splash's log shows the two probes (13 and 365 input tokens). Run 4a942510, one isolated cycle on a throwaway repository with a seeded bug: the first request carried 16 tools and 17,449 input tokens, against 34 tools and 25,801 on the first request of earlier local runs in Splash.app's log that day — different repositories and prompts, so the size is indicative. The model called `ToolSearch`, got `tool_reference` blocks for `mcp__uf__list_my_tasks` and `mcp__uf__complete_task`, and Splash took them; the cycle fixed the bug, committed, and the tests pass on the branch. The cost seen: the request after the search offered 18 tools, which broke the cached prefix (8,192 of 26,039 tokens reused, 7.9 s to the first token) once.

- **Tool search and reasoning effort changed no outcome on 96 small graded tasks, 2026-11-27**, outside this app: the image's CLI 2.1.319 in a throwaway container per trial, with `localCycleEnv`'s variables, against the same Splash, four trials at a time. Twelve Python tasks with a failing visible test and held-out checks of the docstring's spec (six bug fixes, six harder: SemVer precedence, an expression parser, free slots, a CSV line, a two-bug ledger, strict Roman numerals; every seed failed and a reference solution passed every check), each run twice under `--effort xhigh`/`medium` × `ENABLE_TOOL_SEARCH` on/off. 95 of 96 passed; the one miss was `medium` with search on, two of eighteen CSV checks. Median per task: `xhigh` 87 s and 6,392 output tokens, `medium` 49 s and 4,397 (paired ratio 1.6×, `xhigh` higher in 35 of 48 pairs); search on 60 s, off 67 s. Without this app's MCP tools the first request was 12 tools and 11.1k tokens with search on, 21 and 18.2k off. The caveat is the ceiling: the model solved nearly everything, so these tasks cannot show a quality difference that harder work might.

## Not yet verified by hand

- **Whether tool search or effort changes outcomes on work near the model's limit.** The 96 trials above sat above it. To settle: replay tasks real local runs failed or needed review on, under each setting.

- **The probe has not been sent to LM Studio.** Its "no" is pinned against LM Studio's recorded 400 in `localProvider.test.ts`, not against a live server. To settle: sign in to an LM Studio endpoint and check the panel does not read `tool search`.
