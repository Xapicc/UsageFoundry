import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_CONFIG_DIR, MCP_SELF_SERVER, MCP_SELF_URL, PI_BIN, PI_HOME, spawnCommand } from "./config";
import type { PiCycleArgs } from "./cycleInvocation";
import type { LocalSignIn } from "./localProvider";
import { chownForChild } from "./privsep";
import type { ManagedConfinement } from "./sandbox";

/**
 * Everything a local work cycle needs that is Pi's rather than this app's: the
 * config directory a cycle is spawned with, the sandbox the whole process runs
 * in, its environment and where its sessions are kept.
 *
 * Pi is the harness every local run is spawned as. It reads none of the policy
 * Claude Code takes on its argv — no permission modes, no managed sandbox, no
 * `--settings` precedence, no hooks — so each guarantee a local Claude cycle got
 * from the CLI is rebuilt here around the process instead
 * (`docs/agent/local-provider/pi-harness.md`). Pure where it can be, because
 * every way of getting a confinement wrong is silent: a mount that is not there
 * reads exactly like a mount that is.
 */

/**
 * The provider id the cycle's `models.json` names and `--provider` selects.
 *
 * Not one of Pi's built-in providers, which is the point: `--model` alone is a
 * fuzzy match that "prefers the one with credentials" (Pi's cli.md), so an id
 * that also matched an Anthropic model could send the cycle to Anthropic on a
 * key in the environment. With `--provider` pinned to an id only this file
 * writes, the lookup has one place to land.
 */
export const PI_PROVIDER_ID = "uf-local";

/** Every local session, across cycles and restarts; the agent uid's. */
export const PI_SESSIONS_DIR = path.join(PI_HOME, "sessions");

/** The parent of every cycle's own config directory; root's, and not listable. */
export const PI_CYCLES_DIR = path.join(PI_HOME, "cycles");

/**
 * How long a cycle waits for the local server's first byte.
 *
 * Pi's own default is 300 s, and a local prefill of a long conversation was
 * measured at 89–191 s on an M5 Ultra and longer on smaller machines — the
 * reason a local Claude cycle was given 900 s. A timeout shorter than the
 * prefill is a cycle that retries the same prefill until it gives up.
 */
export const PI_IDLE_TIMEOUT_MS = 900_000;

/**
 * The window a cycle compacts against when the sign-in names none.
 *
 * Pi's own default, stated rather than inherited so the decision is visible:
 * it compacts earlier than a server with a larger window needs, which costs a
 * summary, where assuming more than the server has costs the request.
 */
export const PI_DEFAULT_CONTEXT_TOKENS = 128_000;

/** The longest single reply a cycle asks for, as Splash's own Pi launcher does. */
export const PI_MAX_OUTPUT_TOKENS = 32_768;

/**
 * `models.json` for one cycle: the sign-in's server as the only provider, and
 * the frozen model as its only model.
 *
 * `openai-completions` rather than `anthropic-messages`: it is the dialect
 * Splash's own Pi launcher writes and the one measured end to end here (the
 * 2026-11-28 benchmark), where Pi's Anthropic path sends prompt-cache and
 * eager-streaming fields a local server was not measured to accept.
 *
 * `reasoning: true` and the identity `thinkingLevelMap` are what make the
 * effort setting reach the server at all: without them Pi clamps `--thinking`
 * to the model's declared capability and sends nothing, and it maps `xhigh` to
 * itself only for models it recognises as Claude. The server decides what a
 * level it does not support becomes (Splash renders `high` as `xhigh` for a
 * template that has no `high`).
 *
 * The key is a literal and never Pi's `!command` or `${VAR}` form: a command
 * would run in the cycle's process, and a variable would put the credential in
 * the environment every shell command inherits.
 */
export function piModelsJson(
  signIn: Pick<LocalSignIn, "baseUrl" | "token" | "contextTokens">,
  model: string,
  placeholderToken: string,
): object {
  return {
    providers: {
      [PI_PROVIDER_ID]: {
        baseUrl: `${signIn.baseUrl}/v1`,
        api: "openai-completions",
        apiKey: signIn.token ?? placeholderToken,
        models: [
          {
            id: model,
            reasoning: true,
            thinkingLevelMap: {
              off: "none",
              minimal: "minimal",
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "xhigh",
              max: "max",
            },
            input: ["text"],
            contextWindow: signIn.contextTokens ?? PI_DEFAULT_CONTEXT_TOKENS,
            maxTokens: PI_MAX_OUTPUT_TOKENS,
            // Zero, so Pi's own arithmetic reports nothing; what a local cycle
            // cost is unknown rather than free (`providerReportsSpend`).
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: { supportsMidConvoSystemMessages: true },
          },
        ],
      },
    },
  };
}

/**
 * `settings.json` for one cycle.
 *
 * - `httpIdleTimeoutMs`: `PI_IDLE_TIMEOUT_MS`.
 * - `cacheWarming: "off"`: Pi's default sends idle requests to keep a prompt
 *   cache warm, which on a local server takes the one slot
 *   `maxConcurrentLocalRuns` gives a run for work nobody asked for.
 * - `defaultProjectTrust: "never"`: belt to `--no-approve`'s braces. A
 *   checkout's `.pi/` can carry extensions, which run inside the Pi process,
 *   and settings that move the endpoint; neither is the operator's.
 */
export function piSettingsJson(): object {
  return {
    httpIdleTimeoutMs: PI_IDLE_TIMEOUT_MS,
    cacheWarming: "off",
    defaultProjectTrust: "never",
    quietStartup: true,
  };
}

/**
 * `mcp.json` for one cycle: this app's server, with the run's capability as a
 * literal header and `direct` exposure.
 *
 * `direct` because Pi's default (`codemode`) declares none of the tools to the
 * model, so the board would be connected and never called — the silent shape
 * the taskboard tests exist to catch. It also keeps the declaration in the
 * first request, which on a local server is what keeps the prompt-cache prefix
 * stable (`writeMcpConfig`'s `alwaysLoad` reason). The token is a literal for
 * `piModelsJson`'s reason: `${VAR}` would put it in every shell command's
 * environment, which is why `writeMcpHeaders` refused the environment for Codex.
 */
export function piMcpJson(token: string): object {
  return {
    mcpServers: {
      [MCP_SELF_SERVER]: {
        url: MCP_SELF_URL,
        headers: { Authorization: `Bearer ${token}` },
        exposure: "direct",
      },
    },
  };
}

/**
 * The operator's own instructions as one text: their `CLAUDE.md`, then each
 * rule file in name order under its own heading. Pi has no `rules/` concept,
 * and the rules are not optional: the first rejected local run loaded none of
 * them, and three of its review's four findings were those rules broken
 * (45e27aad). Appended to the system prompt by `piAppendedPrompt`.
 */
export function piInstructions(
  claudeMd: string | null,
  rules: readonly { name: string; text: string }[],
): string {
  const parts: string[] = [];
  if (claudeMd?.trim()) parts.push(claudeMd.trim());
  for (const rule of [...rules].sort((a, b) => a.name.localeCompare(b.name))) {
    if (rule.text.trim()) parts.push(`<!-- rules/${rule.name} -->\n${rule.text.trim()}`);
  }
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/**
 * The Bash patterns a cycle's gate refuses, as regular-expression sources, from
 * the `--disallowedTools` rules a Claude cycle is handed.
 *
 * Only `Bash(…)` rules translate: `Bash(pkill:*)` is a command that starts
 * with `pkill`, `Bash(git push)` the exact command. Each is matched at the
 * start of the command or after a separator (`;`, `&&`, `||`, `|`, a newline,
 * a subshell's `(`), past any `NAME=value` assignments and an `env`, which is
 * as far as a string match goes. **It is weaker than the rule parser Claude Code
 * applies**, and `sh -c 'pk''ill …'` walks past it — the Codex situation, which
 * is why `SELF_HOSTING_NOTICE` rides every cycle. Rules naming any other tool
 * are dropped here: the vault's `Edit` deny is a read-only bind in the sandbox
 * instead, which binds the file tools too.
 */
export function piGatePatterns(rules: readonly string[]): string[] {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = String.raw`(?:^|[;&|(\n]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?`;
  const out: string[] = [];
  for (const rule of rules) {
    const m = /^Bash\((.*)\)$/.exec(rule.trim());
    if (!m) continue;
    const body = m[1].trim();
    if (!body) continue;
    const prefix = body.endsWith(":*") ? body.slice(0, -2) : null;
    out.push(
      prefix !== null
        ? `${lead}${escape(prefix)}(?:\\s|$)`
        : `${lead}${escape(body)}\\s*(?:$|[;&|)\\n])`,
    );
  }
  return [...new Set(out)];
}

/**
 * The gate extension's source, with its patterns inlined.
 *
 * Written into the cycle's own directory rather than shipped as a file that
 * reads a config beside it, so the code Pi loads and the rules it applies are
 * one root-owned file that no cycle can edit. `terminate` is left off: a
 * refused command is an answer the model should read and route around, as a
 * Claude cycle's denied call is.
 */
export function piGateExtensionSource(patterns: readonly string[]): string {
  return [
    "// Generated by UsageFoundry for one work cycle. Do not edit.",
    `const PATTERNS = ${JSON.stringify(patterns)}.map((source) => new RegExp(source, "m"));`,
    "export default function (pi) {",
    '  pi.on("tool_call", async (event) => {',
    '    if (event.toolName !== "bash") return undefined;',
    '    const command = String(event.input?.command ?? "");',
    "    if (!PATTERNS.some((pattern) => pattern.test(command))) return undefined;",
    "    return {",
    "      block: true,",
    '      reason: "UsageFoundry refuses this command for every work cycle. The appended system prompt says why and what to use instead.",',
    "    };",
    "  });",
    "}",
    "",
  ].join("\n");
}

/** One path a cycle may not read, and whether it is a directory to cover. */
export interface PiDeniedPath {
  path: string;
  directory: boolean;
}

/** What the bubblewrap around a cycle is built from. */
export interface PiSandboxPolicy {
  /** Paths covered so the cycle cannot read them: the read boundary and the install's own denials. */
  denyRead: readonly PiDeniedPath[];
  /** Files a cycle must not read even where the rest of their directory is readable — a credential. */
  hideFiles: readonly string[];
  /** Directories the cycle writes. Empty for a cycle that writes nothing but its own session. */
  writable: readonly string[];
  /** Paths given back read-only inside a denied one: the cycle's own repository, the vault. */
  allowRead: readonly string[];
  /**
   * Paths bound read-only on top of everything else: a vault the run may read
   * and not write, and the managed policy's `denyWrite`.
   */
  readOnly: readonly string[];
  /** The cycle's own config directory and the session store, which Pi writes whatever the mode. */
  piDirs: readonly string[];
}

/**
 * The bubblewrap argv that confines one cycle's **whole** Pi process, up to and
 * including the `--` that the Pi command follows.
 *
 * The whole process and not each shell command, which is the difference from a
 * Claude cycle that matters: Pi's `read`, `write` and `edit` run inside its own
 * process (Pi's security.md), so a sandbox around `bash` alone would leave the
 * file tools writing anywhere the agent uid can. Measured 2026-11-28 in this
 * image under the compose seccomp profile: inside this shape the `write` tool
 * got EROFS outside the checkout and wrote inside it, a sibling's file under a
 * covered directory was not there to `read`, and the local server answered.
 *
 * The order is the one Claude Code's own sandbox applies and that
 * `cycleReadBoundary` is written against: everything read-only, the denials
 * covered, the write set bound back over them, then what is read back
 * read-only, and finally each covering tmpfs made read-only. A `-try` bind skips a path that does not exist, as the CLI's does.
 * The network is left shared: the cycle has to reach the local server and this
 * app's MCP endpoint, and an install that restricts egress is refused before
 * this is built (`piSandboxRefusal`). No PID namespace: a fresh `/proc` in a
 * new one is refused by the compose profile (measured), which is also why
 * `PROCESS_KILLERS` is carried as a gate.
 */
export function piSandboxArgs(policy: PiSandboxPolicy): string[] {
  const within = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const writable = [...new Set([...policy.writable, ...policy.piDirs])];
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  for (const denied of policy.denyRead) {
    args.push(...(denied.directory ? ["--tmpfs", denied.path] : ["--ro-bind-try", "/dev/null", denied.path]));
  }
  for (const file of policy.hideFiles) args.push("--ro-bind-try", "/dev/null", file);
  for (const dir of writable) args.push("--bind-try", dir, dir);
  // Read back only what the write set has not already brought back: a
  // read-only bind on top of a writable one would take the write away.
  for (const dir of policy.allowRead) {
    if (!writable.some((w) => within(dir, w))) args.push("--ro-bind-try", dir, dir);
  }
  for (const dir of policy.readOnly) args.push("--ro-bind-try", dir, dir);
  // Last, once everything bound inside it is in place: a covering tmpfs is
  // writable, so without this a write into a denied tree "succeeds" into memory
  // and vanishes. Measured end to end on 2026-11-28 — an isolated cycle's
  // `touch` of its main checkout reported success and nothing reached the disk,
  // and the agent said the folder was writable. Read-only, the same write fails
  // with EROFS, which the model reads and the log records. A covered path a
  // writable bind sits over is left alone, as remounting it would remount that.
  for (const denied of policy.denyRead) {
    if (denied.directory && !writable.some((w) => within(denied.path, w))) args.push("--remount-ro", denied.path);
  }
  args.push("--new-session", "--die-with-parent", "--");
  return args;
}

/**
 * The sandbox policy for one cycle, out of what the run loop already computed
 * for a Claude cycle's `Bash`: the per-run write set, the read boundary over
 * every other workspace slot, the vault, and the install's managed policy.
 *
 * Two differences from what a Claude cycle is handed, each a narrowing:
 *
 * - **The operator's `~/.claude` is taken out of the write set.** Claude Code
 *   writes its transcripts there; Pi writes nothing there, and the directory
 *   holds the subscription credential and the operator's own settings.
 * - **`plan` and `default` write nothing but Pi's own two directories**, so
 *   the checkout is read-only to the process as well as to the tool list
 *   (`PI_TOOLS`).
 *
 * A denied path that does not exist is dropped rather than covered: bubblewrap
 * cannot put a tmpfs on a path the read-only root has no directory for, and
 * there is nothing there to hide. `isDirectory` answers null for one.
 */
export function piSandboxPolicy(o: {
  writableRoots: readonly string[];
  readBoundary: { denyRead: readonly string[]; allowRead: readonly string[] } | null;
  vault: { vaultPath: string; writable?: boolean } | null;
  readsOnly: boolean;
  managed: Pick<ManagedConfinement, "denyRead" | "denyWrite" | "credentialFiles">;
  piDirs: readonly string[];
  claudeConfigDir: string;
  isDirectory: (p: string) => boolean | null;
}): PiSandboxPolicy {
  const within = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const denyRead: PiDeniedPath[] = [];
  for (const p of [...(o.readBoundary?.denyRead ?? []), ...o.managed.denyRead]) {
    const directory = o.isDirectory(p);
    if (directory !== null) denyRead.push({ path: p, directory });
  }
  return {
    denyRead,
    hideFiles: [...o.managed.credentialFiles],
    writable: o.readsOnly ? [] : o.writableRoots.filter((w) => !within(w, o.claudeConfigDir)),
    allowRead: [...(o.readBoundary?.allowRead ?? [])],
    readOnly: [...(o.vault && !o.vault.writable ? [o.vault.vaultPath] : []), ...o.managed.denyWrite],
    piDirs: [...o.piDirs],
  };
}

/**
 * Everything `buildPiArgs` needs beyond the shared options, for a cycle whose
 * directory `preparePiCycleDir` has just written. Reads the disk twice: each
 * denied path's kind, and `PI_BIN`'s interpreter (`spawnCommand`'s rule that
 * nothing is looked up on the agents' `PATH`).
 */
export function piCycleArgs(o: {
  piDir: PiCycleDir;
  sessionFile: string | null;
  writableRoots: readonly string[];
  readBoundary: { denyRead: readonly string[]; allowRead: readonly string[] } | null;
  vault: { vaultPath: string; writable?: boolean } | null;
  readsOnly: boolean;
  managed: ManagedConfinement;
}): PiCycleArgs {
  const launcher = spawnCommand(PI_BIN, []);
  const isDirectory = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return null;
    }
  };
  return {
    sandbox: piSandboxArgs(
      piSandboxPolicy({
        ...o,
        piDirs: [o.piDir.dir, PI_SESSIONS_DIR],
        claudeConfigDir: CLAUDE_CONFIG_DIR,
        isDirectory,
      }),
    ),
    launcher: [launcher.command, ...launcher.args],
    agentDir: o.piDir.dir,
    sessionDir: PI_SESSIONS_DIR,
    sessionFile: o.sessionFile,
    appendFile: o.piDir.appendFile,
    gateFile: o.piDir.gateFile,
    mcp: o.piDir.mcp,
  };
}

/**
 * Why a cycle cannot be confined, or null when it can.
 *
 * Pi has no permission layer: under `acceptEdits` a Claude cycle's Bash ran
 * only because the sandbox would contain it, and its file tools were held to
 * the working directories by the CLI. Pi enforces neither, so without the
 * install's managed sandbox a local cycle would be strictly wider than the
 * Claude cycle it replaced, and `CODEX_PERMISSIONS`' rule is that a provider
 * never widens a mode. Refused rather than degraded, for that reason.
 *
 * Egress is the one half of the managed policy bubblewrap cannot carry: the
 * CLI enforces an allowlist through a proxy of its own. An install that names
 * one gets a refusal rather than a cycle with the whole network.
 */
export function piSandboxRefusal(o: {
  confinement: "none" | "empty" | "on" | "unknown";
  restrictsEgress: boolean;
  writableRoots: readonly string[] | null;
}): string | null {
  if (o.confinement !== "on") {
    return "Local runs are spawned in Pi, which has no permission layer of its own, so they need the install's managed sandbox (UF_SANDBOX=1). Without it a local cycle could run any command and write anywhere the agent uid can.";
  }
  if (o.restrictsEgress) {
    return "This install limits which domains sandboxed commands may reach (UF_SANDBOX_ALLOWED_DOMAINS), and a local cycle's sandbox cannot enforce that. Clear the list or use a Claude run.";
  }
  if (o.writableRoots === null) {
    return "This cycle has no per-run write set (see the line above), so there is nothing to confine a local cycle to.";
  }
  return null;
}

/**
 * Removed from a Pi cycle's environment.
 *
 * Every Anthropic credential Pi's built-in provider reads (Pi's providers.md),
 * not only the ones Claude Code reads: `--provider` already keeps the cycle on
 * `PI_PROVIDER_ID`, and a credential with no reader left is one the agent can
 * still print. And every telemetry variable, which would hand the run's ingest
 * capability to the agent — `cycleTelemetryEnv` is never called for a Pi
 * cycle, and this is the second half of that.
 */
const PI_STRIPPED_PREFIXES = ["OTEL_", "ANTHROPIC_", "CLAUDE_CODE_", "PI_CODING_AGENT"] as const;

/**
 * A work cycle's environment, turned from `childEnv`'s into a Pi cycle's.
 *
 * `denied` is the managed policy's `credentials.envVars`, which Claude Code's
 * sandbox keeps from each command and nothing keeps from a Pi cycle but this.
 */
export function piCycleEnv(base: NodeJS.ProcessEnv, denied: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (PI_STRIPPED_PREFIXES.some((prefix) => key.startsWith(prefix)) || denied.includes(key)) delete env[key];
  }
  // Version checks and model-catalogue refreshes to pi.dev. A run the operator
  // pointed at their own machine has no business there.
  env.PI_OFFLINE = "1";
  return env;
}

/**
 * The session file a run's session id names in the store, or null.
 *
 * Pi stores a session as `<timestamp>_<id>.jsonl` (measured: flat under
 * `--session-dir`, not grouped by directory), and `--session` is handed the
 * **file**, never the id: an id is matched as a prefix, and a file that is gone
 * must read as gone here rather than as a fresh session `--session-id` would
 * create. An id this app did not get from Pi's session header is refused rather
 * than matched.
 */
export function piSessionFileIn(dir: string, sessionId: string, entries: readonly string[]): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(sessionId)) return null;
  const suffix = `_${sessionId}.jsonl`;
  const match = entries.filter((name) => name.endsWith(suffix)).sort().at(-1);
  return match ? path.join(dir, match) : null;
}

/** `piSessionFileIn` against the store as it is now. */
export function piSessionFile(sessionId: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(PI_SESSIONS_DIR);
  } catch {
    return null;
  }
  return piSessionFileIn(PI_SESSIONS_DIR, sessionId, entries);
}

/** The operator's `CLAUDE.md` and `rules/*.md`, read for `piInstructions`. */
function readOperatorInstructions(source: string = CLAUDE_CONFIG_DIR): string {
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(source, "rules")).filter((n) => n.endsWith(".md"));
  } catch {
    names = [];
  }
  const rules = names
    .map((name) => ({ name, text: read(path.join(source, "rules", name)) }))
    .filter((r): r is { name: string; text: string } => r.text !== null);
  return piInstructions(read(path.join(source, "CLAUDE.md")), rules);
}

/**
 * Make the store's two directories, owned as each has to be.
 *
 * Throws rather than degrading, `ensureLocalConfigDir`'s rule: a session store
 * the child cannot write is a cycle that dies at its first write, which the
 * loop would read as a cycle that said nothing.
 */
function ensurePiStore(): void {
  fs.mkdirSync(PI_HOME, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PI_SESSIONS_DIR, { recursive: true, mode: 0o700 });
  chownForChild(PI_SESSIONS_DIR);
  fs.mkdirSync(PI_CYCLES_DIR, { recursive: true, mode: 0o711 });
  fs.chmodSync(PI_CYCLES_DIR, 0o711);
}

/**
 * The operator's instructions and the cycle's notices, as the one text
 * `--append-system-prompt` hands Pi.
 *
 * **Never the config directory's `AGENTS.md`, though Pi reads one there**,
 * because Pi names a context file by its path in the system prompt
 * (`<project_instructions path="…/AGENTS.md">`) and that directory has a new
 * random name every cycle. Pi keeps a resumed session's first system prompt
 * and, when a cycle's differs, appends the new one as a system message in the
 * middle of the conversation. Measured 2026-11-28 against Splash: a session
 * resumed from a second directory carried a second 20,216-character system
 * message naming the new path, and its first request was 11,498 tokens where
 * the same resume with the rules appended was 8,454 — about 2,900 tokens of
 * the operator's rules again, kept in the session, so every cycle of a run
 * added another copy. The shared prefix stayed cached either way. An appended
 * prompt reaches the request as its text alone, which is the same every cycle,
 * so nothing is added. Instructions first, as context a Claude cycle loaded
 * before its notices.
 */
export function piAppendedPrompt(instructions: string, notices: string): string {
  return [instructions.trim(), notices.trim()].filter(Boolean).join("\n\n");
}

/** One cycle's own config directory, made and filled by `preparePiCycleDir`. */
export interface PiCycleDir {
  dir: string;
  /** The appended system prompt, or null when there is none to append. */
  appendFile: string | null;
  /** The gate extension, or null when no pattern applies. */
  gateFile: string | null;
  /** Whether `mcp.json` names this app's server. */
  mcp: boolean;
}

/**
 * Make one cycle's config directory and write everything Pi reads from it.
 * Nothing in it may reach the system prompt by its path — see
 * `piAppendedPrompt` — because the path is new every cycle.
 *
 * **A fresh, unguessable directory per cycle, owned by root and sticky**, the
 * `prepareCodexCycleHome` arrangement for the same reason. Pi will not run
 * from a directory it cannot write — it takes a lock beside `settings.json` and
 * opens `auth.json` (measured: EACCES on both, exit 1) — and a directory the
 * agent uid can write is one a cycle could plant an extension, a
 * `shellCommandPrefix` or a redirected `models.json` in for the next. Sticky
 * and root's, the agent can add its own files and cannot replace or remove
 * root's (measured: Pi ran, and left its `auth.json` and `models-store.json`
 * beside root's untouched files). Per cycle and removed by
 * `releasePiCycleDir`, because `mcp.json` holds the run's capability.
 */
export function preparePiCycleDir(o: {
  signIn: Pick<LocalSignIn, "baseUrl" | "token" | "contextTokens">;
  model: string;
  placeholderToken: string;
  mcpToken: string | null;
  appendedPrompt: string;
  gatePatterns: readonly string[];
}): PiCycleDir {
  ensurePiStore();
  const dir = path.join(PI_CYCLES_DIR, randomBytes(12).toString("hex"));
  fs.mkdirSync(dir, { mode: 0o755 });
  const put = (name: string, text: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, { mode: 0o644, flag: "wx" });
    return file;
  };
  put("models.json", JSON.stringify(piModelsJson(o.signIn, o.model, o.placeholderToken), null, 2));
  put("settings.json", JSON.stringify(piSettingsJson(), null, 2));
  if (o.mcpToken !== null) put("mcp.json", JSON.stringify(piMcpJson(o.mcpToken), null, 2));
  const appended = piAppendedPrompt(readOperatorInstructions(), o.appendedPrompt);
  const appendFile = appended ? put("append-system-prompt.md", appended) : null;
  const gateFile = o.gatePatterns.length > 0 ? put("uf-gate.js", piGateExtensionSource(o.gatePatterns)) : null;
  // Opened to the agent only once every root-owned file is in place, so there
  // is no moment at which a cycle could have created one of those names first.
  fs.chmodSync(dir, 0o1777);
  return { dir, appendFile, gateFile, mcp: o.mcpToken !== null };
}

/**
 * Remove a cycle's config directory. The child is gone by the time this runs,
 * and `mcp.json` is a live capability a sibling sharing this uid could read.
 * Failures are reported rather than thrown, for `releaseCodexCycleHome`'s
 * reason: the cycle is over, and the run's capability is revoked by the loop
 * whether or not this file went.
 */
export function releasePiCycleDir(dir: string): string | null {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return null;
  } catch (err) {
    return `its config directory ${dir} could not be removed: ${(err as Error).message}`;
  }
}
