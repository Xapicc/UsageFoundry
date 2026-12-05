import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ConfigProblemDTO } from "./apiTypes";
import { CLAUDE_BIN, spawnCommand } from "./config";
import { PINNED_CYCLE_ENV, cycleEnvPins } from "./cycleInvocation";
import { loginExpiry, loginExpiryMessage } from "./loginExpiry";
import { childCredentials } from "./privsep";
import { agentEnvironment } from "./stacks";

/**
 * The fifth kind of child process, and the only one that starts no agent.
 *
 * `docs/agent/architecture.md` names four — the work cycle, the reviewer, the
 * orchestrator chat and git — and says a fifth is a decision. This is that
 * decision, and what makes it one rather than a detail is that it is the first
 * child spawned for its *side effect on disk* instead of for its output: it
 * rewrites the credential every other child authenticates with. It costs
 * nothing, holds no context window, reads no repository and takes no prompt, so
 * `maxConcurrentAssists` does not bound it; what bounds it is that at most one
 * login may be pending per install, below.
 *
 * It exists because the alternative was a shell. Signing the container in meant
 * `docker compose exec -it usagefoundry claude` and `/login` — a terminal, on
 * the host, for the one step that has to happen before any run can work at all,
 * and no way back out again short of editing the mounted directory by hand.
 *
 * Three commands, all of which the pinned CLI already answers non-interactively
 * given pipes rather than a tty:
 *
 *   `claude auth status --json`  a single JSON object, exit 0 either way
 *   `claude auth login`          prints an authorize URL, then reads the code
 *                                the browser hands back from **stdin**
 *   `claude auth logout`         prints one line, exit 0
 *
 * The middle one is why this module holds state. The CLI keeps the PKCE
 * verifier for a login in the memory of the process that printed the URL, so
 * the URL and the code are halves of one live child — a second `claude auth
 * login` would print a second URL whose code the first process cannot redeem.
 * That is the bound: one pending login, and starting another cancels it.
 */

/** What the CLI answered about who, if anyone, is signed in. */
export interface ClaudeAuthStatus {
  loggedIn: boolean;
  /** `claude.ai` for a subscription, `none` when signed out. */
  method: string | null;
  email: string | null;
  organization: string | null;
  /** `subscriptionType` — `team`, `max`, `pro`. */
  plan: string | null;
  /**
   * The environment variable an API key was found in, when one was.
   *
   * Surfaced rather than hidden because it *outranks* the login: with a key set
   * the CLI reports `loggedIn` with no email and no organisation, and that key
   * is what every work cycle bills against. A panel that showed only the
   * subscription would name a credential no run uses.
   */
  apiKeySource: string | null;
  /**
   * When the stored claude.ai sign-in ends, epoch ms, from `loginExpiresAt`.
   *
   * Null is unknown and never an error: the CLI reports the key as null, and
   * measured on 2.1.319 it does so for an API key, an `apiKeyHelper`,
   * `CLAUDE_CODE_OAUTH_TOKEN` and a signed-out container, even with a stored
   * login behind them. Only the credential a cycle would use is dated, which is
   * the one whose lapse stops runs.
   */
  loginExpiresAt: number | null;
}

export type ClaudeAuthResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/**
 * The hosts a printed login URL may point at.
 *
 * Checked because this string is rendered as a link the operator is asked to
 * open and sign in on, and it arrives as parsed text rather than as a value the
 * CLI hands over in a structured field. The CLI is pinned in the image, so the
 * realistic failure this guards is not an attacker but a version that changes
 * what it prints — and a mismatch fails loudly with the offending line rather
 * than presenting some other URL as the place to enter Anthropic credentials.
 */
const LOGIN_URL_DOMAINS = ["claude.com", "claude.ai", "anthropic.com"];

/** Long enough for a slow first run of the CLI, short enough to report. */
const URL_TIMEOUT_MS = 30_000;
/** A login nobody finished. The authorize code expires long before this. */
const PENDING_TIMEOUT_MS = 10 * 60_000;
/** The token exchange is one HTTPS round trip. */
const EXCHANGE_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
/** Enough of the CLI's own words to quote back; a bound so a wedge cannot grow. */
const CAPTURE_LIMIT = 16_384;

interface PendingLogin {
  /** What a code must name to be written to this child. See `submitCode`. */
  id: string;
  child: ChildProcess;
  url: string;
  startedAt: number;
  /** Everything the child has said, for the error message if it fails. */
  output: () => string;
  /** Resolves once the child exits, whatever the code. */
  exited: Promise<{ code: number | null; output: string }>;
  timer: NodeJS.Timeout;
}

/**
 * On `globalThis` like every other long-lived handle here: a module-level `let`
 * silently resets on each request in dev, which would strand the child holding
 * the verifier and leave the pasted code with nothing to redeem it.
 */
const store = globalThis as typeof globalThis & {
  __ufClaudeLogin?: PendingLogin | null;
  __ufClaudeAuthRead?: Promise<ClaudeAuthResult<ClaudeAuthStatus>> | null;
  __ufClaudeLoginEndsAt?: { endsAt: number | null; triedAt: number } | null;
};

/** `loggedIn` from the last status read that answered; see `signedOutRunRefusal`. */
const signInHeld = globalThis as typeof globalThis & {
  __ufClaudeLoggedInHeld?: boolean | null;
};

/**
 * The child of a login still waiting to print its link, which has no
 * `PendingLogin` to live in yet. A key of its own rather than a looser shape
 * for `__ufClaudeLogin`, which a hot reload would hand back unchanged.
 */
const startSlot = globalThis as typeof globalThis & {
  __ufClaudeLoginStarting?: ChildProcess | null;
};

/**
 * Terminal escapes, removed before anything is read out of CLI output.
 *
 * `FORCE_COLOR=0` and a pipe get us plain text today, but the URL is also
 * printed as an OSC 8 hyperlink when the CLI thinks it has a terminal, which
 * puts the same URL in the stream twice — once inside the escape, once as the
 * visible label. Dropping the escape and its payload leaves exactly one copy;
 * leaving both in would have `extractLoginUrl` return the first, which is
 * terminated by a control character rather than by whitespace.
 */
function stripEscapes(raw: string): string {
  return (
    raw
      // OSC: ESC ] … terminated by BEL or by ST (ESC \\). Its payload is the
      // href, so it goes with the wrapper and the visible label survives.
      .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, "")
      // CSI: ESC [ … final byte. Colour, cursor moves, a spinner redrawing.
      .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
  );
}

/**
 * The authorize URL out of `claude auth login`'s first lines, or `null`.
 *
 * Pure, and tested, because every way of getting it wrong is silent in the same
 * direction: a Sign in button that opens nothing, or — worse — opens somewhere
 * else. The host check is why `null` is returned rather than the first `https:`
 * match; the caller reports the raw output when this is `null`.
 */
export function extractLoginUrl(raw: string): string | null {
  for (const match of stripEscapes(raw).matchAll(/https:\/\/[^\s<>"']+/g)) {
    let url: URL;
    try {
      url = new URL(match[0]);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    const allowed = LOGIN_URL_DOMAINS.some(
      (d) => host === d || host.endsWith(`.${d}`),
    );
    if (allowed) return url.toString();
  }
  return null;
}

/**
 * `claude auth status --json` into the shape the page renders.
 *
 * A result union rather than a boolean, because "signed out" and "the CLI did
 * not answer in a shape we know" are different facts and only one of them is
 * fixed by signing in. Collapsing them would put a Sign in button in front of
 * an operator whose real problem is a missing binary.
 */
export function parseAuthStatus(raw: string): ClaudeAuthResult<ClaudeAuthStatus> {
  const text = stripEscapes(raw).trim();
  // The CLI may print a warning line before the object, so parse from the first
  // brace rather than from the first byte.
  const start = text.indexOf("{");
  if (start === -1) {
    return { ok: false, error: describeOutput(text) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return { ok: false, error: describeOutput(text) };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, error: describeOutput(text) };
  }

  const o = parsed as Record<string, unknown>;
  if (typeof o.loggedIn !== "boolean") {
    return {
      ok: false,
      error: "`claude auth status --json` answered without a loggedIn field",
    };
  }

  return {
    ok: true,
    value: {
      loggedIn: o.loggedIn,
      method: str(o.authMethod),
      email: str(o.email),
      organization: str(o.orgName),
      plan: str(o.subscriptionType),
      apiKeySource: str(o.apiKeySource),
      loginExpiresAt: instant(o.loginExpiresAt),
    },
  };
}

/**
 * An ISO timestamp as epoch ms, or null for anything else.
 *
 * Deliberately not a parse failure when it is malformed: the date is an
 * addition to a status the panel needs whole, and a CLI that changes this one
 * field's shape must not turn "signed in" into "unreadable".
 */
function instant(v: unknown): number | null {
  if (typeof v !== "string" || v === "") return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** What went wrong, in the CLI's own words where it left any. */
function describeOutput(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return line
    ? `\`${CLAUDE_BIN} auth\` answered: ${line.slice(0, 300)}`
    : `\`${CLAUDE_BIN} auth\` answered nothing`;
}

/**
 * The pasted authorize code, or why it was refused.
 *
 * The code reaches the child on **stdin**, never in argv, so this is not
 * guarding a command line — the CLI reads one line, and a value carrying a
 * newline would answer this prompt with its first half and whatever comes next
 * with the second. Whitespace around a paste is the normal case and is trimmed;
 * whitespace inside it means the paste picked up surrounding text.
 */
export function normalizeCode(input: unknown): ClaudeAuthResult<string> {
  if (typeof input !== "string") {
    return { ok: false, error: "No code was sent." };
  }
  const code = input.trim();
  if (code === "") return { ok: false, error: "Paste the code from the browser." };
  if (/\s/.test(code)) {
    return {
      ok: false,
      error: "That looks like more than the code — paste only the code itself.",
    };
  }
  if (code.length > 512) {
    return { ok: false, error: "That is too long to be an authorize code." };
  }
  return { ok: true, value: code };
}

/**
 * Environment for an auth child — the same denylist the three agent spawn sites
 * use, deliberately including its omissions.
 *
 * `ANTHROPIC_API_KEY` is **not** stripped, and that is the point rather than an
 * oversight: `childEnv` passes it to every work cycle, so a status read that
 * hid it would report the subscription login while runs billed a key. The panel
 * has to answer for the credential runs actually get. `OPENAI_API_KEY`,
 * `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` are on the list for the opposite
 * reason: no child this app spawns bills against any of them (a Codex cycle
 * reads `$CODEX_HOME/auth.json`), so there is nothing for a panel to answer for.
 *
 * A copy rather than an import of `childEnvironment.ts`'s: a new spawn site takes
 * a copy rather than a shared module, as
 * `docs/agent/security/child-uid-and-credentials.md` asks, because a denylist
 * that moves has to be read at every site that spawns and an import is what stops
 * it being read. The reason this one used to give — that an auth route had no
 * business importing the run loop for its environment — stopped holding when the
 * strip moved out of `orchestrator.ts`.
 *
 * It turns the CLI's peer messaging off as well, for the reason over
 * `childEnv`. `claude auth` was not measured opening an inbox, and the rule is
 * "every env that spawns `claude`" rather than "every one that was measured",
 * so the next pin cannot open one here without a check noticing. Exported for
 * the test that pins that, and nothing else.
 */
export function authEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...agentEnvironment(), FORCE_COLOR: "0" };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("UF_") ||
      key.startsWith("OTEL_") ||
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
  return { ...env, CLAUDE_CODE_HARBOR_KITE: "0" };
}

/**
 * Spawn options shared by all three commands, over the one `env` the caller
 * also reads its settings flags off.
 *
 * `childCredentials()` is load-bearing here in a way it is not at the other
 * spawn sites, where it is a containment measure. The CLI writes
 * `.credentials.json` at mode 0600 owned by whoever wrote it, and every work
 * cycle runs as `UF_AGENT_UID` — so a login performed with the server's own
 * authority produces a root-owned credential that the server can read, the
 * panel reports as signed in, and no agent can open. The failure would be a
 * fleet of runs ending on `Not logged in` under a page saying the opposite.
 */
function spawnOptions(env: NodeJS.ProcessEnv): SpawnOptions {
  return {
    env,
    ...childCredentials(),
    stdio: ["pipe", "pipe", "pipe"],
  };
}

type AuthSubcommand = "login" | "status" | "logout";

/**
 * The settings flags an auth child leads with, ahead of `auth`.
 *
 * `$CLAUDE_CONFIG_DIR/settings.json` is writable by every work cycle unless
 * `UF_LOCK_CLAUDE_HOME` is on, and its `env` is applied to an auth child as it
 * is to a cycle. Measured on 2.1.310 against loopback listeners that answered
 * every CONNECT with a 403: a planted `HTTPS_PROXY` took `auth login`'s token
 * exchange (`platform.claude.com`, where the authorization code and the PKCE
 * verifier go), `auth logout`'s three connections and `auth status`'s one. Both
 * flags beat the file for all three subcommands. Placed after the subcommand
 * either one exits 1 with `unknown option`, so they lead the argv.
 *
 * Login and logout drop every settings source: they have no use for one, and
 * naming no source closes them by construction rather than by a list that
 * must stay complete. A planted `CLAUDE_CODE_CUSTOM_OAUTH_URL` is refused as
 * not an approved endpoint and breaks the sign-in before it prints a link,
 * which pins would not have stopped.
 *
 * Status takes the pins instead, because it answers for the credential runs
 * actually get and a work cycle loads the user scope: with a user-scope
 * `ANTHROPIC_API_KEY`, `--setting-sources ""` reported the claude.ai login
 * while `--settings` reported `api_key`, as a cycle would bill. The pins are
 * read off the `env` the child is spawned with, never a second call, because
 * `agentEnvironment`'s cached stack exports can refresh between two.
 *
 * And an empty `apiKeyHelper` beside the pins, because a work cycle no longer
 * runs one and a status read that honoured a user-file helper answered for a
 * credential no cycle gets: on 2.1.310, with only a helper in that file, the
 * pins-only `--settings` reported `loggedIn: true` as `api_key_helper` without
 * running it. The sign-in's own proof below reads the same status.
 * `null` does not stop a helper and a command such as `true` sends an empty
 * `Bearer`, so it is `""`, in the one `--settings`, because the CLI keeps only
 * the last.
 *
 * Both cost the operator a gateway or proxy configured only in the user
 * settings file, as they do for cycles: `cycle-settings-env.md`.
 */
function authArgv(
  subcommand: AuthSubcommand,
  env: Readonly<Record<string, string | undefined>>,
  rest: readonly string[] = [],
): string[] {
  const settings =
    subcommand === "status"
      ? ["--settings", JSON.stringify({ env: cycleEnvPins(env), apiKeyHelper: "" })]
      : ["--setting-sources", ""];
  return [...settings, "auth", subcommand, ...rest];
}

/** Run one auth command to completion. Never throws; a failure is a value. */
function runAuth(
  subcommand: Exclude<AuthSubcommand, "login">,
  rest: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; output: string; spawnError: string | null }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const env = authEnv();
      const cli = spawnCommand(CLAUDE_BIN, authArgv(subcommand, env, rest));
      child = spawn(cli.command, cli.args, spawnOptions(env));
    } catch (err) {
      resolve({
        code: null,
        output: "",
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let output = "";
    const take = (chunk: Buffer) => {
      if (output.length < CAPTURE_LIMIT) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    // Nothing to say to these two, and an open stdin leaves a command that
    // decides to prompt waiting for a line that will never come.
    child.stdin?.end();

    let settled = false;
    const done = (r: {
      code: number | null;
      output: string;
      spawnError: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({
        code: null,
        output,
        spawnError: `\`${CLAUDE_BIN} ${["auth", subcommand, ...rest].join(" ")}\` did not answer within ${Math.round(timeoutMs / 1000)}s`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) =>
      done({ code: null, output, spawnError: err.message }),
    );
    child.on("close", (code) => done({ code, output, spawnError: null }));
  });
}

/**
 * Who the container's Claude Code is signed in as.
 *
 * Callers arriving while a read is already running share it, the way
 * `currentSnapshot()` shares a transcript scan. This is a spawn on a route with
 * no rate limit in front of it, and the answer cannot differ between two reads
 * a few milliseconds apart — without the share, a page opened in five tabs is
 * five processes for one fact.
 *
 * That premise holds only while nothing changes the credential, which is why
 * the sign-in and sign-out below never join: see `readFreshAuthStatus`.
 */
export function readAuthStatus(): Promise<ClaudeAuthResult<ClaudeAuthStatus>> {
  return store.__ufClaudeAuthRead ?? readFreshAuthStatus();
}

/**
 * A status read spawned now, for a caller that has just changed the credential.
 *
 * Joining instead answered for the credential as it was whenever a poll had
 * started before the change — a second tab, a script, this page's own reload —
 * so a sign-out was answered "still signed in" after the CLI had deleted the
 * file. It takes the shared slot as well, so a reader arriving afterwards joins
 * this read rather than the one from before the change.
 */
function readFreshAuthStatus(): Promise<ClaudeAuthResult<ClaudeAuthStatus>> {
  const read: Promise<ClaudeAuthResult<ClaudeAuthStatus>> = statusOnce().finally(
    () => {
      if (store.__ufClaudeAuthRead === read) store.__ufClaudeAuthRead = null;
    },
  );
  store.__ufClaudeAuthRead = read;
  return read;
}

async function statusOnce(): Promise<ClaudeAuthResult<ClaudeAuthStatus>> {
  const res = await runAuth("status", ["--json"], COMMAND_TIMEOUT_MS);
  if (res.spawnError) {
    return {
      ok: false,
      error: `Could not run \`${CLAUDE_BIN}\`: ${res.spawnError}`,
    };
  }
  const parsed = parseAuthStatus(res.output);
  // Every status read feeds the dashboard's copy of the date, so a read the
  // Settings panel or a sign-in just made is not followed by a second spawn.
  if (parsed.ok) {
    store.__ufClaudeLoginEndsAt = {
      endsAt: parsed.value.loginExpiresAt,
      triedAt: Date.now(),
    };
    signInHeld.__ufClaudeLoggedInHeld = parsed.value.loggedIn;
  }
  return parsed;
}

/**
 * The provider switches a work cycle is pinned to. With one of them set the
 * cycle signs in to that provider, and what `auth status` says about such an
 * install has not been measured, so the door below refuses nothing there
 * rather than every run on an install whose cycles would have worked.
 */
const PROVIDER_SWITCHES = PINNED_CYCLE_ENV.filter((name) => name.startsWith("CLAUDE_CODE_USE_"));

/**
 * Why `POST /api/runs` refuses a Claude run, when the container's Claude Code
 * is signed out — or null.
 *
 * Without it a signed-out install admitted the run, wrote the operator's
 * prompt, and ended the first cycle on `Not logged in`, which on a first run is
 * the whole experience. The status read is the one cycles bill against
 * (`authArgv`), so `loggedIn: false` here is a cycle refused there.
 *
 * Asked of the held answer first, because the read is a CLI start and a
 * connection to Anthropic, and the form's every press should not wait on one:
 * the dashboard's poll and the Settings row keep that answer current. Only a
 * held "signed out" is checked again, fresh, before refusing, since the
 * operator may have signed in from a terminal since. Nothing held, a read that
 * fails, or a provider switch set all admit: each is a state this cannot
 * vouch for, and refusing on a guess would stop runs that would have worked.
 */
export async function signedOutRunRefusal(): Promise<string | null> {
  if (signInHeld.__ufClaudeLoggedInHeld !== false) return null;
  const env = authEnv();
  if (PROVIDER_SWITCHES.some((name) => (env[name] ?? "") !== "")) return null;
  const status = await readAuthStatus();
  if (!status.ok || status.value.loggedIn) return null;
  return (
    "Claude Code in this container is signed out, so this run's first work " +
    "cycle would end on `Not logged in`. Sign in under Settings → Claude " +
    "account, then start it again."
  );
}

/** A sign-in's end moves in days, so a day-scale answer is as good as a fresh one. */
const LOGIN_ENDS_AT_TTL_MS = 10 * 60_000;

/**
 * The stored sign-in's end as last read, for a caller that must not wait for a
 * spawn — the dashboard's poll, which is the page's heartbeat.
 *
 * Stale-while-revalidate: it answers from what is held and starts a read when
 * that is older than the TTL or absent, so the first poll after a boot shows
 * nothing and a later one shows the date. `triedAt` is stamped when the read
 * *starts*, so a CLI that cannot answer is asked once per TTL rather than once
 * per poll. The floating read cannot reject: `runAuth` never throws and a
 * failure comes back as a value.
 */
function heldLoginEndsAt(now: number): number | null {
  const held = store.__ufClaudeLoginEndsAt ?? null;
  if (held === null || now - held.triedAt >= LOGIN_ENDS_AT_TTL_MS) {
    store.__ufClaudeLoginEndsAt = { endsAt: held?.endsAt ?? null, triedAt: now };
    void readAuthStatus();
  }
  return held?.endsAt ?? null;
}

/**
 * The dashboard notice for a sign-in that is ending or has ended, in the shape
 * the dashboard already renders `configProblems` in — the one install-wide
 * banner — and empty while the date is unknown or comfortably far.
 *
 * `variable` is the Settings row's own label, the thing to go and look at.
 */
export function loginExpiryProblems(now: number): ConfigProblemDTO[] {
  const expiry = loginExpiry(heldLoginEndsAt(now), now);
  const message = expiry && loginExpiryMessage(expiry);
  return message ? [{ severity: "warn", variable: "Claude account", message }] : [];
}

/** Is a login waiting for its code right now? */
export function pendingLogin(): {
  url: string;
  startedAt: number;
  loginId: string;
} | null {
  const p = store.__ufClaudeLogin;
  return p ? { url: p.url, startedAt: p.startedAt, loginId: p.id } : null;
}

/**
 * Drop the pending login, killing the child that holds its verifier — or the
 * child of one still starting, which is the same login a few seconds early.
 *
 * Called on cancel, on timeout, and at the start of every new login. Safe to
 * call when there is none.
 */
export function cancelLogin(): void {
  const starting = startSlot.__ufClaudeLoginStarting;
  if (starting) {
    startSlot.__ufClaudeLoginStarting = null;
    starting.kill("SIGKILL");
  }
  const p = store.__ufClaudeLogin;
  if (!p) return;
  store.__ufClaudeLogin = null;
  clearTimeout(p.timer);
  p.child.kill("SIGKILL");
}

/**
 * A start either minted a link or did not, and the second case splits the way
 * the route's status has to.
 *
 * `superseded` is a newer start, a cancel or a sign-out taking the start over
 * while it waited for its link: two presses overlapping, not a CLI failing, so
 * the route answers it with a 409 rather than a CLI failure's 502. Its
 * docblock says why the two must not share a status.
 */
export type StartOutcome =
  | { ok: true; value: { url: string; loginId: string } }
  | { ok: false; error: string; superseded: boolean };

/**
 * Start a login and return the URL to open, and the id a code from it must
 * name.
 *
 * The child stays alive afterwards, holding the verifier, until `submitCode`
 * feeds it a line or something cancels it.
 */
export async function beginLogin(): Promise<StartOutcome> {
  // Any earlier attempt is dead to us the moment a second URL exists: only one
  // of the two verifiers can redeem a code, and the operator is about to be
  // shown the newer one.
  cancelLogin();

  let child: ChildProcess;
  try {
    const env = authEnv();
    const cli = spawnCommand(CLAUDE_BIN, authArgv("login", env));
    child = spawn(cli.command, cli.args, spawnOptions(env));
  } catch (err) {
    return {
      ok: false,
      error: `Could not run \`${CLAUDE_BIN}\`: ${err instanceof Error ? err.message : String(err)}`,
      superseded: false,
    };
  }
  // Claimed before the wait for the link, not after it. Two starts that both
  // waited first both found nothing to cancel, and the second stored over the
  // first without killing it: a child nothing could reach, holding stdin open,
  // whose timer later cancelled whichever login was pending by then.
  startSlot.__ufClaudeLoginStarting = child;

  let output = "";
  const take = (chunk: Buffer) => {
    if (output.length < CAPTURE_LIMIT) output += chunk.toString("utf8");
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);

  const exited = new Promise<{ code: number | null; output: string }>(
    (resolve) => {
      child.on("close", (code) => resolve({ code, output }));
      child.on("error", (err) => {
        output += `\n${err.message}`;
        resolve({ code: null, output });
      });
    },
  );

  const url = await waitForUrl(child, () => output, exited);
  if (startSlot.__ufClaudeLoginStarting !== child) {
    // A newer start, a cancel or a sign-out took the slot during the wait, and
    // killed this child as it did. A link it printed has no verifier behind it
    // any more, so it is not handed out.
    return {
      ok: false,
      error: "This sign-in was replaced by a newer one, or cancelled, before its link arrived.",
      superseded: true,
    };
  }
  startSlot.__ufClaudeLoginStarting = null;
  if (!url.ok) {
    child.kill("SIGKILL");
    return { ok: false, error: url.error, superseded: false };
  }

  // Expires only the login it was armed for. One that called `cancelLogin`
  // blind cancelled whatever was pending when it fired.
  const timer = setTimeout(() => {
    if (store.__ufClaudeLogin === pending) cancelLogin();
  }, PENDING_TIMEOUT_MS);
  timer.unref?.();

  const pending: PendingLogin = {
    id: randomUUID(),
    child,
    url: url.value,
    startedAt: Date.now(),
    output: () => output,
    exited,
    timer,
  };
  store.__ufClaudeLogin = pending;

  // A child that leaves on its own — a network error, a crash, the CLI giving
  // up — took the verifier with it, and its link must stop being offered. After
  // the store is set and guarded on it, as `codexAuth.ts` does, so a cancelled
  // child's exit cannot end the login that replaced it.
  void exited.then(() => {
    if (store.__ufClaudeLogin !== pending) return;
    store.__ufClaudeLogin = null;
    clearTimeout(timer);
  });

  return { ok: true, value: { url: url.value, loginId: pending.id } };
}

/** Poll the captured output until the URL appears, the child dies, or we give up. */
function waitForUrl(
  child: ChildProcess,
  output: () => string,
  exited: Promise<{ code: number | null; output: string }>,
): Promise<ClaudeAuthResult<string>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: ClaudeAuthResult<string>) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(r);
    };

    const look = () => {
      const url = extractLoginUrl(output());
      if (url) finish({ ok: true, value: url });
    };

    // Polled rather than driven off `data`, because the listener that
    // accumulates `output` is already attached and a second one would have to
    // agree with it about ordering. The URL is the second line the CLI prints.
    const poll = setInterval(look, 100);
    poll.unref?.();

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `\`${CLAUDE_BIN} auth login\` printed no sign-in link within ${Math.round(URL_TIMEOUT_MS / 1000)}s. ${describeOutput(stripEscapes(output()))}`,
      });
    }, URL_TIMEOUT_MS);
    timer.unref?.();

    void exited.then(() => {
      // One last look: a child that printed the URL and exited immediately is
      // not the shape we expect, but the URL would still be there.
      look();
      finish({
        ok: false,
        error: `\`${CLAUDE_BIN} auth login\` exited before printing a sign-in link. ${describeOutput(stripEscapes(output()))}`,
      });
    });

    look();
  });
}

/**
 * A sign-in or sign-out that changed the credential, and the fresh read after it.
 *
 * Two facts, kept apart because they are owed to different readers. Whether
 * the credential changed is the CLI's own exit, and it decides the durable
 * audit row: deciding it from the read instead let a status child killed after
 * `auth logout` had already deleted the file suppress the one row an operator
 * needs after a fleet went quiet. What it changed *to* is `status`, which is
 * what the page shows and which may itself have failed — "changed, but could
 * not confirm" is a different answer from "did not change".
 */
export type ChangeOutcome =
  | { ok: true; status: ClaudeAuthResult<ClaudeAuthStatus> }
  | { ok: false; error: string };

/**
 * A submitted code either finished the sign-in or did not, and the second case
 * splits in a way the page has to see. A finished one is `ChangeOutcome`'s.
 *
 * `stillPending` is the difference between "paste it again" and "start again",
 * and it is not cosmetic: the CLI validates the code's shape locally *before*
 * spending it, and on a short or truncated paste it says so and **keeps
 * waiting on the same prompt**. That child still holds the only verifier that
 * can redeem a code from the link already open in the operator's browser, so
 * killing it over a typo would cost them the whole round trip.
 */
export type SubmitOutcome =
  | { ok: true; status: ClaudeAuthResult<ClaudeAuthStatus> }
  | { ok: false; error: string; stillPending: boolean };

/** How long a locally-rejected code's message is given to arrive. */
const REJECTION_GRACE_MS = 1_500;

/**
 * Hand the pasted code to the waiting child and report what it made of it.
 *
 * The child owns the exchange — it holds the verifier, it writes the credential
 * — so success here is its exit code and nothing this module computes.
 *
 * `loginId` is the start's, and a code naming any other is refused before a
 * child reads a byte. A newer start replaces the child and the verifier, so a
 * code from the replaced link — another tab, a reload, a second client — was
 * written to the newer child, which spent its one exchange failing on it: both
 * sign-ins dead, and the error about the one the operator was not using.
 */
export async function submitCode(
  input: unknown,
  loginId: unknown,
): Promise<SubmitOutcome> {
  const code = normalizeCode(input);
  if (!code.ok) return { ok: false, error: code.error, stillPending: true };

  const pending = store.__ufClaudeLogin;
  if (!pending) {
    return {
      ok: false,
      error: "That sign-in has expired or was cancelled. Start it again.",
      stillPending: false,
    };
  }

  if (loginId !== pending.id) {
    return {
      ok: false,
      error: "That code is from a sign-in link a newer one replaced. Open the link shown now and paste its code.",
      stillPending: true,
    };
  }

  if (!pending.child.stdin || pending.child.stdin.destroyed) {
    cancelLogin();
    return {
      ok: false,
      error: "The sign-in process is no longer listening. Start it again.",
      stillPending: false,
    };
  }

  const mark = pending.output().length;
  pending.child.stdin.write(`${code.value}\n`);

  const raced = new AbortController();
  const outcome = await Promise.race([
    pending.exited.then((e) => ({ kind: "exit" as const, ...e })),
    // Only resolves while the child is still on the prompt, so an exit always
    // wins this race even when the CLI prints a parting line before it goes.
    waitForRejection(pending, mark, raced.signal).then(() => ({
      kind: "rejected" as const,
    })),
    after(EXCHANGE_TIMEOUT_MS).then(() => ({ kind: "timeout" as const })),
  ]);
  raced.abort();

  if (outcome.kind === "rejected") {
    return {
      ok: false,
      error: describeOutput(stripEscapes(pending.output().slice(mark))),
      stillPending: true,
    };
  }

  // Everything below is terminal for this child, so the pending login goes —
  // unless a newer start has already replaced it, whose child this must not
  // strand.
  if (store.__ufClaudeLogin === pending) store.__ufClaudeLogin = null;
  clearTimeout(pending.timer);

  if (outcome.kind === "timeout") {
    pending.child.kill("SIGKILL");
    return {
      ok: false,
      error: "The sign-in did not complete in time. Start it again.",
      stillPending: false,
    };
  }
  if (outcome.code !== 0) {
    // The CLI says why — "Login failed: Request failed with status code 400" —
    // and its sentence is better than any this module could reconstruct. Sliced
    // at the mark like the rejection path, so what is quoted is what it said
    // about *this* code rather than the sign-in link printed a minute earlier.
    return {
      ok: false,
      error: describeOutput(stripEscapes(outcome.output.slice(mark))),
      stillPending: false,
    };
  }

  // The exit code says the exchange worked; the status read is what proves the
  // credential landed somewhere the next child can read. One that answers and
  // still says signed out is refused, as Codex's key store refuses one; one
  // that cannot answer leaves the change standing, unconfirmed.
  const status = await readFreshAuthStatus();
  if (status.ok && !status.value.loggedIn) {
    return {
      ok: false,
      error: `\`${CLAUDE_BIN} auth login\` exited 0, but \`${CLAUDE_BIN} auth status\` still answers signed out.`,
      stillPending: false,
    };
  }
  return { ok: true, status };
}

/**
 * Resolve once the CLI has answered a submitted code *without* exiting — its
 * "Invalid code" path.
 *
 * The grace period is what keeps this from firing on a success that prints a
 * parting line: the child is re-checked after it, and a process that has left
 * is left to the `exited` branch of the race by never resolving here.
 *
 * Never resolving is also why it takes `raced`: the poll clears itself only on
 * new output, so a child killed while quiet — a cancel, a newer start, a
 * sign-out, the exchange timeout — left it firing every 100 ms for the life of
 * the process, holding the dead login's child and output with it.
 */
function waitForRejection(
  pending: PendingLogin,
  mark: number,
  raced: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    let settle: NodeJS.Timeout | undefined;
    const poll = setInterval(() => {
      if (pending.output().length <= mark) return;
      clearInterval(poll);
      settle = setTimeout(() => {
        const gone =
          pending.child.exitCode !== null || pending.child.signalCode !== null;
        if (!gone) resolve();
      }, REJECTION_GRACE_MS);
      settle.unref?.();
    }, 100);
    poll.unref?.();
    raced.addEventListener(
      "abort",
      () => {
        clearInterval(poll);
        clearTimeout(settle);
      },
      { once: true },
    );
  });
}

function after(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Sign the container's Claude Code out.
 *
 * Destructive to work in flight and deliberately not guarded here: this module
 * cannot see runs, and a sign-out that refused while any run existed would be
 * unreachable exactly when a leaked credential most needs revoking. The page
 * confirms instead.
 */
export async function signOut(): Promise<ChangeOutcome> {
  cancelLogin();
  const res = await runAuth("logout", [], COMMAND_TIMEOUT_MS);
  if (res.spawnError) {
    return {
      ok: false,
      error: `Could not run \`${CLAUDE_BIN}\`: ${res.spawnError}`,
    };
  }
  if (res.code !== 0) {
    return { ok: false, error: describeOutput(stripEscapes(res.output)) };
  }
  return { ok: true, status: await readFreshAuthStatus() };
}
