/**
 * The environment a spawned child is handed, and what it is stripped of.
 *
 * Lifted out of `orchestrator.ts`: the credential and telemetry strip
 * (`childEnv`), the context-regime variables it reports, the knowledge and
 * Python-cache additions a cycle gets, the telemetry and GitHub credentials a
 * cycle carries, and the one rule that decides whether a policy needs live
 * spend telemetry to mean what it says.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import fs from "node:fs";
import path from "node:path";

import type { BudgetPolicy } from "./budget";
import { GITHUB_TOKEN, OTLP_SELF_URL } from "./config";
import { getSettings } from "./settings";
import { agentEnvironment } from "./stacks";
import { piCycleEnv } from "./piCycle";
import { ingestTokenFor } from "./otlp";

/**
 * Environment for the spawned agent.
 *
 * The child is a full Claude Code session with tool access, so it can read its
 * own environment and so can anything it runs. Two classes are withheld:
 *
 *   `UF_*`, `ANTHROPIC_ADMIN_KEY` — UsageFoundry's own configuration. The
 *   Admin API key is an organisation-wide credential with no bearing on the
 *   task the agent was given, and `UF_AUTH_TOKEN` is the shared secret
 *   guarding this app. Excluding the whole `UF_` namespace means a future
 *   setting is withheld by default rather than by remembering to add it here.
 *
 *   `OTEL_*`, `CLAUDE_CODE_ENABLE_TELEMETRY` — telemetry routing is this
 *   app's decision, not an inheritance from whoever started the server.
 *   Otherwise an operator's ambient collector silently receives every run.
 *
 *   `DATA_DIR` — where this app's SQLite database lives, and the one exclusion
 *   here that the `UF_` namespace rule above does not cover, because the
 *   variable predates it and the CLI's own tooling reads the same name. An
 *   agent working on UsageFoundry itself routinely starts a dev server to check
 *   its work, and `next dev` runs `instrumentation.ts`, whose four reconcilers
 *   close out every row that says `running` on the grounds that its process
 *   died with the last server. Measured, not reasoned: one `setsid npm run dev`
 *   in a worktree marked three runs failed while their agents carried on
 *   working and billing for another minute, and the rows blamed a restart that
 *   never happened. Withheld, that second server falls back to `./.data`,
 *   writes an empty database of its own, and closes out nothing. `serverLock.ts`
 *   is the same failure guarded from the other side, for the routes this does
 *   not cover — a `.env` in the worktree, an agent that sets it by hand.
 *
 *   `NODE_OPTIONS` — compose sets it to give *this* process a stated heap
 *   ceiling, so that the container's `mem_limit` can be derived from a number
 *   rather than from whatever V8 chose off the host's RAM. The CLI is a Node
 *   program too, so inherited it would silently become every agent's heap
 *   ceiling as well — a figure with no measurement behind it for a process
 *   that holds a whole context window, and one whose failure is a fatal
 *   `heap out of memory` part-way through a billed cycle that the loop then
 *   files as the agent crashing. Withheld, a child keeps the default it has
 *   always had.
 *
 *   `__NEXT_*` — this process is a Next standalone server, and Next hands its
 *   own resolved configuration to the children it spawns through
 *   `__NEXT_PRIVATE_STANDALONE_CONFIG`. Inherited by an agent, `loadConfig()`
 *   returns that JSON verbatim and never reads the repository's own
 *   `next.config.ts`; a JSON round trip cannot carry a function, so
 *   `generateBuildId` is absent and `next build` dies in
 *   `generate-build-id.js` with `TypeError: generate is not a function` — an
 *   error that names nothing an agent could act on, which is why this cost two
 *   runs before it was found. Measured against a scratch Next app with no
 *   `next.config.*` at all, so it is every Next repository an agent is pointed
 *   at rather than one of them. The whole prefix rather than the one name, on
 *   the `UF_` rule above: these are Next's private channel to its own
 *   children, and nothing this app spawns is one of them.
 *
 *   `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`: the Codex CLI's
 *   three credential variables (`proposals/ProviderFallback/14-validation.md`
 *   §1f), which no child this app spawns may take from the environment. A
 *   `CLAUDE_BIN` child has no use for them, and a Codex cycle, the one child
 *   spawned as `CODEX_BIN` through this same function, authenticates from
 *   `$CODEX_HOME/auth.json`, the credential the Codex sign-in panel reports on.
 *   Withheld because a denylist fails open, and this one fails open on a key an
 *   operator may well have set for a sibling tool on the same server — reaching
 *   a session that has `Bash`, where `env` is read-only shell that `acceptEdits`
 *   auto-approves. Found by `proposals/ProviderFallback/13-recommendation.md`,
 *   which recommends *against* the provider switch that would have made these
 *   variables this app's business; the strip stands either way, and closing a
 *   credential shape before one exists is the cheapest this will ever be.
 *   `ANTHROPIC_API_KEY` is deliberately **not** here — it is what a work cycle
 *   bills against, and `claudeAuth.ts`'s copy writes out why.
 *
 *   `GH_TOKEN`, `GITHUB_TOKEN`: the names `agentGitEnv` hands a GitHub
 *   credential out under, withheld here so that it is the only thing that
 *   does. It runs after the strip, as an extra, so the token it chose survives
 *   and one the server merely had does not. Inherited, the operator's two
 *   levers stopped holding — a `UF_GITHUB_TOKENS` entry with an empty token,
 *   and a blank `UF_GITHUB_TOKEN` for the chat — while the run log said
 *   "configured to get none" over a cycle that had both, and the reviewer,
 *   the verify command and this app's own git, which runs repository-controlled
 *   filter drivers, had them too. `gh` documents `GH_TOKEN`, so it is the name
 *   an operator reaches for first; `config.ts` reads `UF_GITHUB_TOKEN` instead
 *   for exactly this reason, and this is what makes that choice hold.
 *
 * One variable is set rather than withheld. `CLAUDE_CODE_HARBOR_KITE=0` turns
 * off the CLI's cross-session messaging, which is on by default and spans the
 * whole container. Without it every session gets `ListAgents` and an inbox at
 * `cc-socks/<pid>.sock`, so any run, chat turn or reviewer can list and
 * message every other one on this uid. That includes a `plan` run asking an
 * `acceptEdits` run to write, a message that keeps a cycle going after it
 * should have ended, and nothing on the receiver's log. With the variable at
 * `0`, `ListAgents` is gone, `SendMessage` refuses peer addresses and keeps
 * working for the run's own sub-agents, and the inbox never opens.
 * `--disallowedTools SendMessage ListAgents` is the wrong lever: it takes
 * sub-agent messaging away and leaves the inbox open. It is set after the
 * extras so no caller can turn it back on, and every copy of this list that
 * spawns `claude` sets it too. `proposals/CrossSessionCommunication/` has the
 * finding, and `docs/verification/` has the measurement against the pin. It
 * is the CLI's internal name, so a pin bump re-checks it there.
 *
 * A second variable is set, by one caller and for one kind of child: a Claude
 * Code work cycle's `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, handed to `childEnv`
 * as an extra by `runIteration`. In `-p` mode the CLI keeps its process alive
 * after the agent ends its turn while a background sub-agent runs, and kills it
 * at ten minutes — which took four sub-agents, 210k–250k tokens each, and a
 * whole cycle of findings with it in run `350ef202`. The value is what is left
 * of the run's `maxDurationMinutes` and `0` (wait without limit) when none is
 * set, so the one guard that does not bind while the CLI sits idle is the one the
 * ceiling carries. It is an extra and not a constant here because it differs per
 * cycle, and it is not on the chat, reviewer or land-gate copies of this list:
 * none of them starts a background sub-agent, and a chat turn's pipe lifetime is
 * a separate problem. `backgroundWork.ts` has the reasoning and which guards
 * bind during the wait; the server's own value for it, if any, is left alone and
 * reported on the run's log.
 *
 * Everything else passes through. The CLI needs PATH, HOME, CLAUDE_CONFIG_DIR,
 * proxy and CA settings, and locale to function at all, so an allowlist would
 * fail in ways that are tedious to diagnose from inside a container.
 *
 * What passes through is `agentEnvironment`'s, not `process.env` itself: the
 * server's environment with the stacks' exports under it and the agents'
 * `PATH` over it. The server's own `PATH` is root's and carries neither the
 * stacks' `bin/` nor the pytools launchers, and the stacks' env is kept out of
 * this process because everything it spawns without dropping the uid is root.
 */
/**
 * Environment variables that change what a run's conversation carries.
 *
 * All seven pass through `childEnv` untouched, and that is deliberate rather
 * than an oversight to fix: the strip list below exists for credentials and for
 * telemetry routing, and an operator who set one of these in their compose file
 * meant it. Stripping them would be this app overruling a configuration
 * decision it does not own.
 *
 * What was wrong was that nothing recorded it. Two installs whose compose files
 * differ by `CLAUDE_CODE_MAX_CONTEXT_TOKENS` run different context regimes, and
 * every page in this app rendered them identically — so a run whose agent
 * compacted at a third of the usual window, or whose `Read` output was capped
 * at a tenth, looked exactly like one that was not. Named on the run's own log
 * for `githubTokenFor`'s reason: nothing else in this app would ever mention
 * it.
 *
 * Not settings keys, and not compose keys. `docs/agent/environment.md` is
 * explicit that compose renders every optional variable as `${VAR:-}`, so
 * seven new keys would render blank on every stock install — and there is
 * nothing for this app to *decide* here, only something to report. A stock
 * install's argv, environment and boot warnings are byte-identical after this.
 *
 * Verified present in the pinned binary by the survey that found them
 * (`git show a74a1bb:"proposals/implemented - ContextControl/18-implementation-sketch.md"`,
 * phase 0a); this app neither sets nor validates them, so a value the CLI
 * rejects is still the CLI's to reject.
 */
export const CONTEXT_SHAPING_ENV = [
  "DISABLE_AUTO_COMPACT",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "BASH_MAX_OUTPUT_LENGTH",
] as const;

/**
 * Which of those are set, and to what.
 *
 * Blank counts as unset, which is the same rule `env()`'s blank-is-the-answer
 * sibling in `config.ts` applies and the reason this cannot become a permanent
 * line on a stock install: compose renders an unset optional variable as the
 * empty string, and an empty string is not an operator naming a ceiling.
 */
export function contextShapingEnv(
  env: Record<string, string | undefined> = process.env,
): { key: string; value: string }[] {
  const set: { key: string; value: string }[] = [];
  for (const key of CONTEXT_SHAPING_ENV) {
    const value = env[key];
    if (value === undefined || value === "") continue;
    set.push({ key, value });
  }
  return set;
}

/**
 * The strip, applied. Every exclusion's reasoning is the block above
 * `CONTEXT_SHAPING_ENV`, which the three copies of this list cite in turn.
 *
 * Exported for the tests that pin the three provider credentials' absence and
 * an inherited GitHub token's, on `telemetryEnv`'s grounds: there is nothing
 * else in this app that would notice if any of them came back.
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...agentEnvironment(), FORCE_COLOR: "0" };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("UF_") ||
      key.startsWith("OTEL_") ||
      key.startsWith("__NEXT_") ||
      key === "ANTHROPIC_ADMIN_KEY" ||
      key === "OPENAI_API_KEY" ||
      key === "CODEX_API_KEY" ||
      key === "CODEX_ACCESS_TOKEN" ||
      key === "GH_TOKEN" ||
      key === "GITHUB_TOKEN" ||
      key === "CLAUDE_CODE_ENABLE_TELEMETRY" ||
      key === "DATA_DIR" ||
      key === "NODE_OPTIONS"
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra, CLAUDE_CODE_HARBOR_KITE: "0" };
}

/**
 * What a cycle's environment adds to keep Claude Code's auto-memory out: for a
 * run started with knowledge off, and for every run while `runAutoMemory` is
 * off, which is the default (`settings.runAutoMemory` says why).
 *
 * Claude Code's auto-memory is the CLI's own and is read from the main
 * checkout's project directory whatever the cwd, so the switch is the CLI's
 * variable rather than anything this app could leave out of a prompt. Exported
 * for its test: a run meant to be the no-knowledge half of a comparison that
 * silently kept its memory would make the comparison measure nothing.
 */
export function knowledgeEnv(knowledge: string | null, runAutoMemory: boolean): Record<string, string> {
  return knowledge === "none" || !runAutoMemory ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {};
}

/**
 * Where a work cycle's Python writes its bytecode: a directory in the checkout's own git directory, the
 * worktree's private `.git/worktrees/<slug>` or a plain checkout's `.git`, as `PYTHONPYCACHEPREFIX`.
 *
 * The `python` stack's standard library ships without `.pyc` files and is root's, so a cycle could cache
 * nothing it compiled and every Python process compiled the standard library again: winnow's suite took 69 s
 * through a cycle's sandboxed `Bash` against 51 s with a writable prefix, at a quarter of the CPU
 * (2026-11-28, `docs/verification/other-providers-local-performance.md`). **Here and nowhere shared**, because
 * a cache another run can write is a place to plant code that this run imports: a git directory is writable by
 * the runs on its own repository and no others (`sandboxSettings`), and those runs can already write its
 * `hooks/`, which git executes. It goes with the slot when `git worktree remove` takes the worktree's git
 * directory, and stays out of `git status` and so out of `git add -A`. None for a folder that is not a git
 * checkout. Exported for its test.
 */
export function pythonCacheEnv(cwd: string): Record<string, string> {
  const dotGit = path.join(cwd, ".git");
  let gitDir: string | null = null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (pointer) gitDir = path.resolve(cwd, pointer[1].trim());
    }
  } catch {
    // No .git at all: a folder that is not a checkout, which has no private place for a cache.
    return {};
  }
  return gitDir ? { PYTHONPYCACHEPREFIX: path.join(gitDir, "uf-pycache") } : {};
}

/**
 * The environment a work cycle is spawned with: `childEnv`'s, turned into a Pi
 * cycle's for a local run (`piCycleEnv`).
 *
 * One function for `runIteration`'s spawn and for the `cycleEnvPins` the run
 * loop puts on a Claude cycle's argv, so the pins name the endpoint the cycle
 * was actually given. `piDeniedEnv` is null for every cycle that is not Pi's,
 * and for a Pi cycle the managed policy's `credentials.envVars` — which nothing
 * but this strip keeps from it.
 */
export function cycleEnv(
  extra: Record<string, string>,
  piDeniedEnv: readonly string[] | null,
): NodeJS.ProcessEnv {
  const env = childEnv(extra);
  return piDeniedEnv !== null ? piCycleEnv(env, piDeniedEnv) : env;
}

/**
 * Does this policy need telemetry to mean what it says?
 *
 * `run_cost` and `run_tokens` are on `LIVE_ENFORCEABLE_CODES`, but the figures
 * they compare against only move when a cycle's `result` event is folded in
 * after it ends. Under live enforcement that made them between-cycles guards
 * wearing a live label: an operator who asked to be stopped mid-cycle at $5 was
 * stopped at $5 plus a whole cycle, which is the bound they chose live
 * enforcement to escape. `telemetrySpendSince` is the only source that reports a
 * single run's spend while it is still spending, so for these policies it is not
 * an optional enrichment — it is the guard's input.
 *
 * The window fractions are not here: those move on every tick already, off a
 * fresh transcript scan, and a run's own turns land in that scan too.
 */
export function needsLiveSpendTelemetry(policy: BudgetPolicy): boolean {
  return (
    policy.enforcement !== "between-cycles" &&
    (policy.maxRunCostUSD !== null || policy.maxRunTokens !== null)
  );
}

/**
 * Telemetry variables for a run, or nothing when the setting is off.
 *
 * `childEnv` strips inherited `OTEL_*`, so these are the only ones that reach
 * the agent — telemetry routing is decided here or not at all. The base URL
 * carries no signal suffix because the CLI appends `/v1/logs` itself.
 *
 * `required` is set for a policy whose spend guards cannot be enforced without
 * it, and overrides the setting. `settings.telemetryForRuns` opts into
 * *reporting* — the dashboard card and the run card — and a run configured to
 * be stopped mid-cycle at a spending limit has separately asked for the one
 * thing that can do the stopping. Refusing such a run instead would be the
 * consistent alternative, but it would refuse a policy that works today; going
 * silently unenforced is the one option ruled out, because a guard that stops
 * guarding when an unrelated toggle is off is the failure `guardCostOf()`
 * exists to prevent for unpriced models. Nothing else changes: the records go
 * to this app's own endpoint, and `/api/usage` still gates its card on the
 * setting.
 *
 * The exporter authenticates with a capability scoped to this one run, never
 * with `UF_AUTH_TOKEN`. It used to carry that one: `childEnv` deletes `UF_*`
 * from the child's environment and this merge put the app's master credential
 * straight back, inside a variable `env` prints, for a Claude Code session with
 * `Bash` — and it opens `POST /api/runs`, `PUT /api/settings`, every other run's
 * diff and the approval route. `ingestTokenFor` mints something that opens one
 * thing instead: writing telemetry for this run. `middleware.ts` therefore
 * exempts the ingest path, and the route authenticates itself — the two go
 * together, exactly as they do for `/api/mcp`.
 *
 * Exported for the test that pins the absence: no value returned here may
 * contain `UF_AUTH_TOKEN`, and there is nothing else in the app that would
 * notice if one did.
 */
export function telemetryEnv(
  runId: string,
  required = false,
): Record<string, string> {
  if (!required && !getSettings().telemetryForRuns) return {};

  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: OTLP_SELF_URL,
    // Well under the default 5s, so a killed iteration loses less of its
    // final batch. It cannot be eliminated: a SIGKILL flushes nothing.
    OTEL_LOGS_EXPORT_INTERVAL: "1000",
    // Stamped onto every record so a captured payload still says which run it
    // claims to be. It is no longer what *decides* that: the ingest route takes
    // the run id off the capability below, so a record naming another run
    // cannot move spend onto it.
    OTEL_RESOURCE_ATTRIBUTES: `uf.run_id=${runId}`,
    // base64url, so no comma or `=` to break this header's own key=value list.
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${ingestTokenFor(runId)}`,
  };
}

/**
 * Answers git's credential request for github.com from `$GH_TOKEN`.
 *
 * A `!`-prefixed helper is a command git runs through a shell, with the
 * operation appended as an argument — hence the `test "$1" = get`, so `store`
 * and `erase` are no-ops rather than errors. The token is read from the
 * environment at call time instead of being baked into the value, so it never
 * appears in `git config --list` output the agent may paste into its own log.
 */
const GITHUB_CREDENTIAL_HELPER =
  `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"; }; f`;

/**
 * GitHub credentials for a work cycle, or nothing when no token is configured.
 *
 * Everything an agent does with GitHub — `gh issue view`, `git push`, opening a
 * pull request — needs a credential the container has no other way to get. The
 * `~/.claude` mount carries Claude's login and nothing else: no `~/.gitconfig`,
 * no `~/.ssh`, no `~/.config/gh`. So without this every one of those commands
 * fails, and it fails *inside* a tool call the run loop never inspects — the
 * cycle ends looking like the agent chose not to push.
 *
 * Three things are set, and each covers a different way that failure arrives:
 *
 *   `GH_TOKEN`/`GITHUB_TOKEN` — what the `gh` CLI reads. Both, because scripts
 *   and actions-derived snippets reach for either.
 *
 *   a credential helper for `https://github.com` — what plain `git` reads.
 *   Registered by *resetting the list first* (an empty value, then ours): a
 *   repository cloned on the host can carry `credential.helper` in its own
 *   config naming a program this image does not have — `osxkeychain` is the
 *   common one — and git consults helpers in configured order.
 *
 *   `url.…insteadOf` — an SSH remote rewritten to HTTPS. This container holds
 *   no key and reaches no agent, so `git@github.com:` can never authenticate
 *   here however the token is set; it is the difference between a repository
 *   cloned over SSH and one cloned over HTTPS, which is exactly the kind of
 *   difference that makes this fail on *some* runs and not others.
 *
 * All of it travels as `GIT_CONFIG_*` rather than being written to a config
 * file: the settings then apply to every git the agent runs, in whatever
 * repository, and disappear with the process instead of outliving the run in a
 * mounted working tree.
 *
 * The token is deliberately absent from `reviewEnv()` in `review.ts` — it
 * strips the whole `UF_` namespace, and a reviewer that cannot write files has
 * nothing to authenticate. Same for `gitEnv()` in `git.ts`: hooks are off there
 * and `core.fsmonitor` is cleared, but a `.gitattributes` driver is still
 * repository-controlled code in a child this app never reads the output of,
 * and almost none of what this app runs git for touches the network — the
 * calls that do (Deliver's push, and `projects.ts`' `ls-remote`, push and
 * fetch, all on a person's press) are each handed the token back for that
 * call alone. That withholding
 * is by namespace rather than by remembering, so a *second* credential shape is
 * covered by it with no change: `UF_GITHUB_TOKENS` leaves those children the
 * same way `UF_GITHUB_TOKEN` does. The two names the token is handed out
 * under, `GH_TOKEN` and `GITHUB_TOKEN`, are the exception and are stripped by
 * name from every builder, so one the server inherited reaches nothing and a
 * child holds a GitHub credential only when this block put it there.
 *
 * *Which* token is decided by `selectGithubToken` in `config.ts`, off the
 * folder the child is working in, and it is decided by the caller rather than
 * here: this function's `credential.https://github.com.helper` answers for
 * github.com as a whole, so how narrow the credential is comes entirely from
 * how narrow the token handed in is. Callers that have a repository pass it;
 * the chat, which roams every mount by design, has none to pass.
 *
 * The block itself is assembled by `agentGitEnv` below, which is where the rule
 * that there may only be one of them per environment is written down. This door
 * is that function with nothing else in the block, which is what every caller of
 * it wants.
 */
export function githubEnv(token: string = GITHUB_TOKEN): Record<string, string> {
  return agentGitEnv(token, null);
}

/**
 * The GitHub half of that block, as pairs.
 *
 * Constant rather than built from the token because none of it carries one: the
 * helper reads `$GH_TOKEN` at call time for the reason above it.
 */
const GITHUB_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["credential.https://github.com.helper", ""],
  ["credential.https://github.com.helper", GITHUB_CREDENTIAL_HELPER],
  ["url.https://github.com/.insteadOf", "git@github.com:"],
  ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
];

/**
 * Pairs, numbered the one way git will read them.
 *
 * Every index below the count must carry both halves, and the count must be
 * exactly the number of pairs — git discards the entire block otherwise, with no
 * warning and no non-zero exit. So the numbering happens once, here, rather than
 * at each contributor.
 */
function gitConfigEnv(
  pairs: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * Everything git-shaped a spawned agent is handed, in a single block.
 *
 * **One block, because git only reads one.** `GIT_CONFIG_COUNT` says how many
 * `GIT_CONFIG_KEY_n`/`VALUE_n` pairs follow, numbered from zero, so two
 * contributors spread into the same environment do not merge: the second
 * overwrites the count and the low indices, and the first's remaining pairs sit
 * past the count where git never looks. The credentials would go silently
 * missing, which is precisely the unauthenticated container `githubEnv` exists
 * to fix. Both contributors therefore hand over *pairs* and this is the only
 * place that numbers them.
 *
 * **`core.excludesFile` is the second contributor**, and what it is for is in
 * `sandboxMountPoints.ts` beside the list it names: while a sandboxed tool call
 * is live the eleven bind targets at the root of the checkout are character
 * devices, and `git add -A` — which every run is told to reach for — dies on the
 * first of them. Handed to the child rather than written down, because the two
 * places a rule like this would ordinarily go are a tracked file this app must
 * not edit and a file the operator's own checkout shares.
 *
 * **What this costs the child is stated rather than absorbed.** A `GIT_CONFIG_*`
 * block is the highest-precedence configuration git has: it beats the
 * repository's `.git/config`, the operator's `~/.gitconfig` and the image's own
 * `--system` settings. A child that runs `git config --global core.excludesFile
 * …` will write the file and then not be read from it, and a child that exports
 * its own `GIT_CONFIG_COUNT` for one command replaces this whole block and wins,
 * which is the escape hatch. Neither is new — a work cycle with a GitHub token
 * has carried a block since `githubEnv`, and this only adds a key to it.
 *
 * **It overrides `core.excludesFile` and deliberately does not carry the
 * operator's own forward.** In the container this app ships there is none to
 * carry: `githubEnv`'s own reason for existing is that the `~/.claude` mount
 * brings no `~/.gitconfig`, there is no `~/.config/git/ignore` either, and the
 * image's git configuration is `--system` and names `user.*` and `safe.directory`
 * and nothing else. The case where an operator may have one is `npm run dev` on
 * a host, and inlining a copy of it would mean re-deriving git's own precedence —
 * system, global, `$XDG_CONFIG_HOME/git/ignore`, and a repository's local config
 * — at every spawn and then holding a snapshot that goes stale while the run
 * lasts. Getting *that* wrong is silent: a name quietly stops being ignored.
 * Getting it wrong the way this does is loud: a file the operator ignores
 * globally turns up as untracked in the checkout they review and in the run's own
 * diff.
 *
 * `excludesFile` is null where there is nothing to hand over — `githubEnv`'s
 * callers, and the excludes file's own failure to be written. No token and no
 * file is an empty environment, exactly as before.
 *
 * `extra` is a third contributor's pairs, put first: the chat's, which pins
 * the git settings a repository's `.git/config` can point at a command
 * (`CHAT_GIT_CONFIG` in `chat.ts`). First because git applies the pairs in
 * order and one of them, an empty `credential.helper`, empties the helper
 * list: after the GitHub pairs it took the GitHub helper away too (measured,
 * git 2.39).
 */
export function agentGitEnv(
  token: string,
  excludesFile: string | null,
  extra: ReadonlyArray<readonly [string, string]> = [],
): Record<string, string> {
  const pairs: Array<readonly [string, string]> = [...extra];
  if (token) pairs.push(...GITHUB_GIT_CONFIG);
  if (excludesFile) pairs.push(["core.excludesFile", excludesFile]);
  if (pairs.length === 0) return {};

  return {
    ...(token
      ? {
          GH_TOKEN: token,
          GITHUB_TOKEN: token,
          // A wrong or expired token should end the command, not the cycle: with
          // a helper installed nothing should prompt, and a git that decides to
          // ask anyway has no stdin to ask on and would sit there until the run's
          // own duration limit stopped it.
          GIT_TERMINAL_PROMPT: "0",
        }
      : {}),
    ...gitConfigEnv(pairs),
  };
}
