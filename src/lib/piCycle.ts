import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_CONFIG_DIR, MCP_SELF_SERVER, MCP_SELF_URL, PI_BIN, PI_HOME, PROJECTS_DIR, spawnCommand } from "./config";
import type { PiCycleArgs } from "./cycleInvocation";
import type { LocalSignIn } from "./localProvider";
import { MGVAULT_SERVER, piMgvaultExtensionSource, piMgvaultServer } from "./piMgvault";
import { piTaskExtensionSource } from "./piTask";
import { piBashTimeoutExtensionSource } from "./piBashTimeout";
import { childCredentials, chownForChild } from "./privsep";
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

/** What every tool of this app's MCP server is named by in a Pi cycle (Pi's mcp.md: `mcp__<server>__<tool>`). */
export const PI_BOARD_TOOL_PREFIX = `mcp__${MCP_SELF_SERVER}__`;

/** Every local run's session directory, across cycles and restarts; the agent uid's. */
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
 * The longest reply a cycle asks for against a window of this size, which is
 * also what compaction keeps free (`piSettingsJson`).
 *
 * One figure for both, because Pi sends the first as `max_completion_tokens` on
 * every request (measured 2026-11-28) and compacts only once less than the
 * second is free. Left at Pi's default reserve of 16,384 under a 32,768 cap, a
 * prompt in the last 16,384 tokens before compaction asks for more than the
 * window has left, which a server that checks the sum refuses. A quarter of the
 * window at most, so the smallest window sign-in accepts compacts where it did.
 */
export function piMaxOutputTokens(contextTokens: number): number {
  return Math.min(PI_MAX_OUTPUT_TOKENS, Math.floor(contextTokens / 4));
}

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
  const contextWindow = signIn.contextTokens ?? PI_DEFAULT_CONTEXT_TOKENS;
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
            contextWindow,
            maxTokens: piMaxOutputTokens(contextWindow),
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
 * - `compaction.reserveTokens`: what the model is declared to answer with at
 *   most, `piMaxOutputTokens`' reason.
 */
export function piSettingsJson(contextTokens: number | null): object {
  return {
    httpIdleTimeoutMs: PI_IDLE_TIMEOUT_MS,
    cacheWarming: "off",
    defaultProjectTrust: "never",
    quietStartup: true,
    compaction: { reserveTokens: piMaxOutputTokens(contextTokens ?? PI_DEFAULT_CONTEXT_TOKENS) },
  };
}

/**
 * `mcp.json` for one cycle: this app's server, with the run's capability as a
 * literal header and `direct` exposure, and mgvault's when its plugin is on.
 *
 * `direct` because Pi's default (`codemode`) declares none of the tools to the
 * model, so the board would be connected and never called — the silent shape
 * the taskboard tests exist to catch. It also keeps the declaration in the
 * first request, which on a local server is what keeps the prompt-cache prefix
 * stable (`writeMcpConfig`'s `alwaysLoad` reason). The token is a literal for
 * `piModelsJson`'s reason: `${VAR}` would put it in every shell command's
 * environment, which is why `writeMcpHeaders` refused the environment for Codex.
 */
export function piMcpJson(token: string | null, mgvaultUrl: string | null = null): object {
  return {
    mcpServers: {
      ...(token === null
        ? {}
        : {
            [MCP_SELF_SERVER]: {
              url: MCP_SELF_URL,
              headers: { Authorization: `Bearer ${token}` },
              exposure: "direct",
            },
          }),
      ...(mgvaultUrl === null ? {} : { [MGVAULT_SERVER]: piMgvaultServer(mgvaultUrl) }),
    },
  };
}

/** One of the operator's rule files, as `piOperatorRules` read it. */
export interface PiRuleFile {
  name: string;
  text: string;
}

/**
 * A rule file's body without its frontmatter, and the `paths:` globs that
 * frontmatter scopes it to, or null for a rule that always applies.
 *
 * Claude Code loads a rule with `paths:` only once a matching file is in play;
 * appended whole, three of this operator's five rules (14 KB of 24 KB) rode
 * every local cycle whatever the repository held. Three spellings are read: a
 * block list, an inline `[a, b]`, and a scalar. A `paths:` this cannot read
 * leaves the rule unscoped, because a rule loaded where it was not needed costs
 * tokens and one skipped where it was needed is a rule broken.
 */
export function piRuleScope(text: string): { body: string; paths: string[] | null } {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return { body: text, paths: null };
  const body = text.slice(frontmatter[0].length);
  const lines = frontmatter[1].split(/\r?\n/);
  const at = lines.findIndex((line) => /^paths\s*:/.test(line));
  if (at === -1) return { body, paths: null };
  const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");
  const inline = lines[at].replace(/^paths\s*:/, "").trim();
  const paths: string[] = [];
  if (inline) {
    // Split on the commas between entries, never on one inside `{ts,tsx}`.
    let depth = 0;
    let entry = "";
    for (const char of inline.replace(/^\[([\s\S]*)\]$/, "$1")) {
      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;
      if (char === "," && depth === 0) {
        paths.push(unquote(entry));
        entry = "";
      } else {
        entry += char;
      }
    }
    paths.push(unquote(entry));
  } else {
    for (const line of lines.slice(at + 1)) {
      const item = /^\s+-\s+(.*)$/.exec(line);
      if (!item) break;
      paths.push(unquote(item[1]));
    }
  }
  const globs = paths.filter(Boolean);
  return { body, paths: globs.length > 0 ? globs : null };
}

/**
 * A rule's `paths:` glob as an expression over a repository-relative path:
 * `**` crosses directories, `*` and `?` stay inside one, `{a,b}` alternates.
 */
export function piRuleGlob(glob: string): RegExp {
  const pattern = glob.replace(/^\.?\//, "");
  let source = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      const dir = pattern[i + 2] === "/";
      source += dir ? "(?:.*/)?" : ".*";
      i += dir ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      depth += 1;
      source += "(?:";
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      source += ")";
    } else if (char === "," && depth > 0) {
      source += "|";
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * The path-scoped rules none of this repository's files match, by name: what a
 * run's cycles leave out of the appended prompt.
 *
 * **Decided once per run and kept on its row** (`runs.pi_skipped_rules`),
 * `fileCostNotice`'s reason: the appended prompt is the head of the cached
 * prefix, and Pi answers a resumed session whose prompt changed by appending
 * the new one mid-conversation. Decided per cycle, the first `.py` file a run
 * wrote would move the prompt under it. A rule file added after the run began
 * is not in the list and so is loaded, as it was before the list existed.
 */
export function piSkippedRules(rules: readonly PiRuleFile[], files: readonly string[]): string[] {
  const skipped: string[] = [];
  for (const rule of rules) {
    const { paths } = piRuleScope(rule.text);
    if (paths === null) continue;
    const globs = paths.map(piRuleGlob);
    if (!files.some((file) => globs.some((glob) => glob.test(file)))) skipped.push(rule.name);
  }
  return skipped.sort();
}

/**
 * Fenced code, then an inline code span, then an HTML comment: one pass, so
 * whichever starts first in the text wins and a comment inside code is never
 * reached as a comment. A fence left open runs to the end of the text, as
 * Markdown reads it.
 */
const CODE_OR_COMMENT =
  /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|(?![\s\S]))|(?![\s\S]))|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\2(?!`)|<!--[\s\S]*?-->/gm;

/** A rule body without its HTML comments, keeping the ones a rule shows as code. */
function stripHtmlComments(body: string): string {
  return body.replace(CODE_OR_COMMENT, (match) => (match.startsWith("<!--") ? "" : match));
}

/**
 * The operator's own instructions as one text: their `CLAUDE.md`, then each
 * rule file in name order under its own heading, without its frontmatter and
 * without the ones `skipped` names. Pi has no `rules/` concept, and the rules
 * are not optional: the first rejected local run loaded none of them, and
 * three of its review's four findings were those rules broken (45e27aad).
 * Appended to the system prompt by `piAppendedPrompt`.
 */
export function piInstructions(
  claudeMd: string | null,
  rules: readonly PiRuleFile[],
  skipped: readonly string[] = [],
): string {
  const parts: string[] = [];
  if (claudeMd?.trim()) parts.push(claudeMd.trim());
  for (const rule of [...rules].sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipped.includes(rule.name)) continue;
    // HTML comments are the installer's provenance ("Copied into …"), about 520
    // tokens a cycle that no instruction rides on. Stripped before the marker
    // below is added, which is itself a comment. Not inside code: a rule that
    // documents an HTML comment would otherwise lose the example silently.
    const body = stripHtmlComments(piRuleScope(rule.text).body).trim();
    if (body) parts.push(`<!-- rules/${rule.name} -->\n${body}`);
  }
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/** One `Bash(…)` rule as the gate reads it: the words a command starts with, or is. */
export interface PiGateRule {
  words: string[];
  /** `Bash(pkill:*)`: any command that starts with the words. Otherwise the exact command. */
  prefix: boolean;
  /** What the refusal says instead of pointing at the appended system prompt, for a rule it says nothing about. */
  reason?: string;
}

/**
 * The `Bash(…)` rules a cycle's gate refuses, out of the `--disallowedTools`
 * rules a Claude cycle is handed: `Bash(pkill:*)` is a command that starts
 * with `pkill`, `Bash(git push)` the exact command.
 *
 * Rules naming any other tool are dropped here: the vault's `Edit` deny is a
 * read-only bind in the sandbox instead, which binds the file tools too.
 */
export function piGateRules(rules: readonly string[], reasons: Readonly<Record<string, string>> = {}): PiGateRule[] {
  const out = new Map<string, PiGateRule>();
  for (const rule of rules) {
    const m = /^Bash\((.*)\)$/.exec(rule.trim());
    if (!m) continue;
    const body = m[1].trim();
    const prefix = body.endsWith(":*");
    const words = (prefix ? body.slice(0, -2) : body).trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    const reason = Object.hasOwn(reasons, rule.trim()) ? reasons[rule.trim()] : undefined;
    out.set(JSON.stringify([words, prefix]), reason === undefined ? { words, prefix } : { words, prefix, reason });
  }
  return [...out.values()];
}

/**
 * `refusedBy(command, rules)`, as the JavaScript the gate extension carries.
 *
 * Source rather than a function, so what a cycle loads is one root-owned file
 * with no import, and what `piCycle.test.ts` evaluates is that same text.
 *
 * It reads the command the way a shell would start it rather than matching the
 * string: quotes and backslashes are removed before a word is compared, each
 * `;`, `&`, `|`, newline, subshell and command substitution starts a command,
 * a quoted here-document's body and a redirection's target are not commands,
 * and a leading `NAME=value`, shell keyword or path is looked past, as are
 * git's own options ahead of its subcommand (`git -C <dir> worktree prune`,
 * the spelling these models use for a checkout not their own). A wrapper
 * (`sudo`, `env`, `timeout`, `xargs` …) takes options this does not model, so
 * the command it runs is looked for at every word after it, and `sh -c` and
 * `eval` are read through. The string match it replaces refused a commit
 * message that said `; pkill` and passed `timeout 5 pkill`, `/usr/bin/pkill`
 * and `if …; then pkill` (measured 2026-11-28).
 *
 * **Still weaker than a boundary**: `K=pkill; $K`, an interpreter's own
 * `os.kill` and a script written to disk all walk past it, which is why
 * `SELF_HOSTING_NOTICE` rides every cycle.
 */
export const PI_GATE_MATCHER_SOURCE = String.raw`function refusedBy(command, rules) {
  const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "time", "command", "builtin", "exec"]);
  const WRAPPERS = new Set(["sudo", "doas", "env", "nohup", "setsid", "nice", "ionice", "stdbuf", "timeout", "xargs", "watch"]);
  const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
  const base = (word) => word.slice(word.lastIndexOf("/") + 1);
  const split = (text) => {
    const commands = [];
    const heredocs = [];
    let words = [];
    let word = null;
    const endWord = () => {
      if (word !== null) words.push(word);
      word = null;
    };
    const endCommand = () => {
      endWord();
      if (words.length > 0) commands.push(words);
      words = [];
    };
    const closing = (from) => {
      let depth = 1;
      for (let j = from; j < text.length; j += 1) {
        if (text[j] === "(") depth += 1;
        else if (text[j] === ")" && (depth -= 1) === 0) return j;
      }
      return text.length;
    };
    const until = (char, from) => {
      const end = text.indexOf(char, from);
      return end === -1 ? text.length : end;
    };
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") {
        if (text[i + 1] !== "\n") word = (word ?? "") + (text[i + 1] ?? "");
        i += 2;
      } else if (c === "'") {
        const end = until("'", i + 1);
        word = (word ?? "") + text.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        word = word ?? "";
        i += 1;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < text.length) {
            word += text[i + 1];
            i += 2;
          } else if (text[i] === "$" && text[i + 1] === "(") {
            const end = closing(i + 2);
            commands.push(...split(text.slice(i + 2, end)));
            i = end + 1;
          } else if (text[i] === "\x60") {
            const end = until("\x60", i + 1);
            commands.push(...split(text.slice(i + 1, end)));
            i = end + 1;
          } else {
            word += text[i];
            i += 1;
          }
        }
        i += 1;
      } else if (c === "#" && word === null) {
        i = until("\n", i);
      } else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
        endWord();
        i += 2;
        const strip = text[i] === "-";
        if (strip) i += 1;
        while (text[i] === " " || text[i] === "\t") i += 1;
        let tag = "";
        while (i < text.length && !/[\s;&|()<>]/.test(text[i])) {
          if (text[i] !== "'" && text[i] !== '"' && text[i] !== "\\") tag += text[i];
          i += 1;
        }
        if (tag) heredocs.push({ tag, strip });
      } else if (c === "<" || c === ">") {
        if (word !== null && /^[0-9]*$/.test(word)) word = null;
        else endWord();
        while (text[i] === "<" || text[i] === ">") i += 1;
        if (text[i] === "|") i += 1;
        if (text[i] === "&") {
          i += 1;
          while (i < text.length && /[0-9-]/.test(text[i])) i += 1;
        }
        while (text[i] === " " || text[i] === "\t") i += 1;
        while (i < text.length && !/[\s;&|()<>]/.test(text[i])) {
          i = text[i] === "'" || text[i] === '"' ? until(text[i], i + 1) + 1 : i + 1;
        }
      } else if (c === "\n") {
        endCommand();
        i += 1;
        while (heredocs.length > 0 && i < text.length) {
          const { tag, strip } = heredocs.shift();
          while (i < text.length) {
            const end = until("\n", i);
            const line = text.slice(i, end);
            i = end + 1;
            if ((strip ? line.replace(/^\t+/, "") : line) === tag) break;
          }
        }
      } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "\x60") {
        endCommand();
        i += 1;
      } else if (c === " " || c === "\t" || c === "\r") {
        endWord();
        i += 1;
      } else {
        word = (word ?? "") + c;
        i += 1;
      }
    }
    endCommand();
    return commands;
  };
  const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
  const gitCommand = (words) => {
    if (base(words[0]) !== "git") return words;
    let k = 1;
    while (k < words.length && words[k].startsWith("-")) k += GIT_VALUED.has(words[k]) ? 2 : 1;
    return [words[0], ...words.slice(k)];
  };
  const matches = (all) => {
    const words = gitCommand(all);
    return rules.some(
      (rule) =>
        words.length >= rule.words.length &&
        (rule.prefix || words.length === rule.words.length) &&
        rule.words.every((want, k) => (k === 0 ? base(words[0]) : words[k]) === want),
    );
  };
  const direct = (words) => {
    if (words.length === 0) return false;
    if (matches(words)) return true;
    const name = base(words[0]);
    if (SHELLS.has(name)) {
      const flag = words.findIndex((w, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
      return flag !== -1 && words[flag + 1] !== undefined && refused(words[flag + 1]);
    }
    return name === "eval" && refused(words.slice(1).join(" "));
  };
  const refused = (text) =>
    split(text).some((all) => {
      let words = all;
      for (;;) {
        while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
        if (words.length > 0 && KEYWORDS.has(words[0])) words = words.slice(1);
        else break;
      }
      if (direct(words)) return true;
      return words.length > 0 && WRAPPERS.has(base(words[0])) && words.some((_, k) => k > 0 && direct(words.slice(k)));
    });
  return refused(String(command));
}`;

/**
 * Where a cycle's command output is kept, and the source of the rewrite that
 * keeps it, inlined into the gate extension beside `PI_GATE_MATCHER_SOURCE`.
 *
 * Measured 2026-11-29 over fifteen local sessions on this install: `bash`
 * took 2,360 s and every other tool about 7 s, almost all of it full test
 * suites (65-120 s each), and 13 of the 57 runs over five seconds (846 s)
 * re-ran a suite nothing had been edited since, only to filter its output
 * another way (`npm test 2>&1 | tail -30`, then `| grep "^not ok"`). Neither
 * the virtiofs mount nor the sandbox cost those suites anything measurable,
 * so the time to win is the second run.
 *
 * `keptOutputCommand` puts a `tee` after the first pipeline stage of a
 * command whose first stage already merges its stderr (`2>&1 |`), the shape
 * every one of those runs had, so the full output lands in a file while the
 * filter after it sees what it saw before. `-p` keeps `tee` writing the file
 * when a `head` downstream stops reading; the cost is that the first stage
 * now runs to its end where a closed pipe used to cut it short. Anything the
 * scan cannot read with certainty — a here-document, a backquote, a comment —
 * is left as written: a wrong insertion changes what a command does, a missed
 * one only costs the old re-run.
 */
export const PI_KEEP_OUTPUT_SOURCE = String.raw`function keptOutputCommand(command, logPath) {
  if (typeof command !== "string" || command.includes("<<") || command.includes("\x60") || /(^|\s)#/.test(command)) return null;
  let quote = null;
  let depth = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") { if (c === "'") quote = null; continue; }
    if (c === "\\") { i++; continue; }
    if (quote === '"') { if (c === '"') quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "(") { depth++; continue; }
    if (c === ")") { depth = Math.max(0, depth - 1); continue; }
    if (c !== "|" || depth > 0) continue;
    if (command[i + 1] === "|" || command[i + 1] === "&") return null;
    const head = command.slice(0, i).trimEnd();
    if (!head.endsWith("2>&1")) return null;
    return { head, command: head + " | tee -p '" + logPath.replace(/'/g, "'\\''") + "' " + command.slice(i) };
  }
  return null;
}`;

/**
 * What a failed `edit` is answered with besides Pi's own error: the lines of
 * the file that `oldText` was most likely meant to be. A model that gets only
 * "Could not find" re-reads the file to see what differs, which costs a turn;
 * most of these are an indentation or a one-character slip. Nothing is applied
 * from it, because an edit that fails whole is what makes a failed call safe.
 *
 * A window of `oldText`'s length is scored by how alike its lines are once
 * whitespace is collapsed (shared start and end over the longer line), not by
 * equality, so a one-line typo still finds its line. Below half, no hint: a
 * wrong one points the model at a block it was not editing. When the whole
 * window scores low, `oldText`'s first non-blank line anchors it instead.
 */
export const PI_EDIT_HINT_SOURCE = String.raw`function editHint(oldText, fileText, label) {
  const squash = (s) => s.replace(/\r/g, "").trim().replace(/\s+/g, " ");
  const alike = (a, b) => {
    if (a === b) return 1;
    const limit = Math.min(a.length, b.length);
    let start = 0;
    while (start < limit && a[start] === b[start]) start++;
    let end = 0;
    while (end < limit - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    return (start + end) / Math.max(a.length, b.length);
  };
  const wanted = String(oldText).split("\n");
  while (wanted.length && !wanted[wanted.length - 1].trim()) wanted.pop();
  while (wanted.length && !wanted[0].trim()) wanted.shift();
  const actual = String(fileText).split("\n");
  if (!wanted.length || wanted.length > actual.length) return null;
  const wantedSquashed = wanted.map(squash);
  const actualSquashed = actual.map(squash);
  let best = -1;
  let bestStart = 0;
  for (let s = 0; s + wanted.length <= actual.length; s++) {
    let sum = 0;
    for (let i = 0; i < wanted.length; i++) sum += alike(wantedSquashed[i], actualSquashed[s + i]);
    if (sum / wanted.length > best) { best = sum / wanted.length; bestStart = s; }
  }
  if (best < 0.5) {
    const anchor = wantedSquashed.findIndex((line) => line !== "");
    let anchorBest = 0;
    for (let n = 0; n < actual.length; n++) {
      const score = alike(wantedSquashed[anchor], actualSquashed[n]);
      const s = n - anchor;
      if (score > anchorBest && s >= 0 && s + wanted.length <= actual.length) { anchorBest = score; bestStart = s; }
    }
    if (anchorBest < 0.5) return null;
  }
  const shown = [];
  let size = 0;
  for (let i = 0; i < wanted.length && shown.length < 12; i++) {
    const line = (bestStart + i + 1) + ": " + actual[bestStart + i].replace(/\r$/, "");
    if (size + line.length > 1500) break;
    size += line.length + 1;
    shown.push(line);
  }
  let out = "Closest match in " + label + " lines " + (bestStart + 1) + "-" + (bestStart + wanted.length) + " (actual file text):\n" + shown.join("\n");
  const differs = wanted.findIndex((line, i) => line !== actual[bestStart + i]);
  if (differs >= 0) {
    out += "\nFirst difference, line " + (bestStart + differs + 1) + ":\n  oldText: " + JSON.stringify(wanted[differs]) + "\n  file:    " + JSON.stringify(actual[bestStart + differs]);
  }
  return out;
}`;

/** Below this a kept output is deleted unmentioned: re-running a command that quick costs less than reading about it. */
export const PI_KEEP_OUTPUT_MIN_MS = 3_000;

/**
 * The gate extension's source, with its rules inlined.
 *
 * Written into the cycle's own directory rather than shipped as a file that
 * reads a config beside it, so the code Pi loads and the rules it applies are
 * one root-owned file that no cycle can edit. `terminate` is left off: a
 * refused command is an answer the model should read and route around, as a
 * Claude cycle's denied call is.
 *
 * With `boardToolPrefix` it also reads the first request Pi builds and says on
 * stderr, which the run's log carries, when no tool of that name is declared.
 * A board Pi could not connect to is otherwise silent: measured 2026-11-28
 * against an endpoint nothing listened on, Pi declared its seven built-ins,
 * wrote nothing and exited 0, with `TASKBOARD_NOTICE` still telling the model
 * to call tools it was never offered.
 */
export function piGateExtensionSource(rules: readonly PiGateRule[], boardToolPrefix: string | null): string {
  return [
    "// Generated by UsageFoundry for one work cycle. Do not edit.",
    `const RULES = ${JSON.stringify(rules)};`,
    `const BOARD_TOOL_PREFIX = ${JSON.stringify(boardToolPrefix)};`,
    PI_GATE_MATCHER_SOURCE,
    PI_KEEP_OUTPUT_SOURCE,
    PI_EDIT_HINT_SOURCE,
    `const KEEP_MIN_MS = ${PI_KEEP_OUTPUT_MIN_MS};`,
    "export default function (pi) {",
    '  const { existsSync, readFileSync, unlinkSync } = process.getBuiltinModule("node:fs");',
    '  const { randomBytes } = process.getBuiltinModule("node:crypto");',
    "  const kept = new Map();",
    '  const keepPrefix = (process.env.TMPDIR || "/tmp").replace(/\\/+$/, "") + "/uf-output-" + randomBytes(6).toString("hex") + "-";',
    "  let keptCount = 0;",
    '  pi.on("tool_call", async (event) => {',
    '    if (event.toolName !== "bash") return undefined;',
    '    if (refusedBy(event.input?.command ?? "", RULES)) {',
    // Asked rule by rule only once the whole list refused, so a rule with a
    // reason of its own says it, and every other keeps the sentence it had.
    '      const own = RULES.find((rule) => rule.reason && refusedBy(event.input?.command ?? "", [rule]));',
    "      return {",
    "        block: true,",
    '        reason: "UsageFoundry refuses this command for every work cycle. " + (own ? own.reason : "The appended system prompt says why and what to use instead."),',
    "      };",
    "    }",
    '    const logPath = keepPrefix + ++keptCount + ".log";',
    "    const rewritten = keptOutputCommand(event.input?.command, logPath);",
    "    if (rewritten) {",
    "      event.input.command = rewritten.command;",
    "      kept.set(event.toolCallId, { logPath, head: rewritten.head, started: Date.now() });",
    "    }",
    "    return undefined;",
    "  });",
    '  pi.on("tool_result", (event) => {',
    "    const entry = kept.get(event.toolCallId);",
    "    if (!entry) return undefined;",
    "    kept.delete(event.toolCallId);",
    "    try {",
    "      if (!existsSync(entry.logPath)) return undefined;",
    "      if (Date.now() - entry.started < KEEP_MIN_MS) { unlinkSync(entry.logPath); return undefined; }",
    '      const lines = readFileSync(entry.logPath, "utf8").split("\\n").length - 1;',
    '      const head = entry.head.length > 160 ? entry.head.slice(0, 157) + "..." : entry.head;',
    '      const note = "[UsageFoundry kept the full output of `" + head + "` (" + lines + " lines) in " + entry.logPath + ". To look at that output again, grep or read the file instead of running the command again; run it again only once you have changed something it depends on.]";',
    '      return { content: [...(event.content ?? []), { type: "text", text: note }] };',
    "    } catch (error) {",
    '      console.error("UsageFoundry: could not report the kept output in " + entry.logPath + ": " + (error?.message ?? error));',
    "      return undefined;",
    "    }",
    "  });",
    // A second handler, so the kept-output one above stays as it was.
    '  pi.on("tool_result", (event) => {',
    '    if (event.toolName !== "edit" || !event.isError) return undefined;',
    "    try {",
    '      const message = (event.content ?? []).map((part) => (part?.type === "text" ? part.text : "")).join("\\n");',
    "      const found = /Could not find (?:edits\\[(\\d+)\\]|the exact text)/.exec(message);",
    "      if (!found) return undefined;",
    // Pi says "the exact text" when the call held one edit, and 1.7.0 sends even
    // that one as `edits[0]`: every one of 767 edit calls on this install did,
    // so reading only a top-level `oldText` there answered none of 53 failures.
    "      const oldText = event.input?.edits?.[found[1] === undefined ? 0 : Number(found[1])]?.oldText ?? (found[1] === undefined ? event.input?.oldText : undefined);",
    "      const target = event.input?.path ?? event.input?.file_path;",
    '      if (typeof oldText !== "string" || typeof target !== "string") return undefined;',
    '      const { statSync } = process.getBuiltinModule("node:fs");',
    '      const { resolve } = process.getBuiltinModule("node:path");',
    "      const full = resolve(process.cwd(), target);",
    "      if (statSync(full).size > 1048576) return undefined;",
    '      const hint = editHint(oldText, readFileSync(full, "utf8"), target);',
    "      if (!hint) return undefined;",
    '      return { content: [...(event.content ?? []), { type: "text", text: hint }] };',
    "    } catch (error) {",
    '      console.error("UsageFoundry: could not look for the closest match of a failed edit: " + (error?.message ?? error));',
    "      return undefined;",
    "    }",
    "  });",
    "  let firstRequestSeen = false;",
    '  pi.on("before_provider_request", (event) => {',
    "    if (firstRequestSeen || BOARD_TOOL_PREFIX === null) return undefined;",
    "    firstRequestSeen = true;",
    "    const tools = Array.isArray(event.payload?.tools) ? event.payload.tools : [];",
    '    const declared = tools.some((tool) => String(tool?.function?.name ?? tool?.name ?? "").startsWith(BOARD_TOOL_PREFIX));',
    "    if (!declared) {",
    '      console.error("UsageFoundry: this work cycle\'s first request declares no taskboard tool (" + BOARD_TOOL_PREFIX + "*), so the model cannot call the board this cycle. Pi did not connect to this app\'s MCP endpoint, or its tool list no longer names the board\'s tools.");',
    "    }",
    "    return undefined;",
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
  /**
   * Paths covered before the write set is bound: the read boundary over every
   * other workspace slot, and Pi's shared stores. The cycle's own directories
   * are inside them and are bound back.
   */
  denyRead: readonly PiDeniedPath[];
  /**
   * The install's own `denyRead` and the operator's transcripts, covered after
   * every bind made for the cycle, so nothing bound for it gives one back.
   */
  denyAlways: readonly PiDeniedPath[];
  /** Files a cycle must not read even where the rest of their directory is readable — a credential. Hidden last, like `denyAlways`. */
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
 * The order is the one `cycleReadBoundary` is written against: everything
 * read-only, the boundary's denials covered, the write set bound back over
 * them, then what is read back read-only — and only then the install's own
 * denials and credential files, and finally each covering tmpfs made
 * read-only. **The install's denials come after every bind**, because a bind
 * re-exposes whatever it covers: applied first, a credential file under `/tmp`
 * or in the checkout came back with the write set, a `denyRead` directory
 * inside the checkout came back with it, and a path in both `denyRead` and
 * `denyWrite` came back read-only (each measured 2026-11-28 against bubblewrap
 * 0.8.0; the stock policy names none of the three). A `-try` bind skips a path
 * that does not exist, as the CLI's does.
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
  const cover = (denied: PiDeniedPath) =>
    denied.directory ? ["--tmpfs", denied.path] : ["--ro-bind-try", "/dev/null", denied.path];
  const writable = [...new Set([...policy.writable, ...policy.piDirs])];
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  for (const denied of policy.denyRead) args.push(...cover(denied));
  for (const dir of writable) args.push("--bind-try", dir, dir);
  // Read back only what the write set has not already brought back: a
  // read-only bind on top of a writable one would take the write away.
  for (const dir of policy.allowRead) {
    if (!writable.some((w) => within(dir, w))) args.push("--ro-bind-try", dir, dir);
  }
  for (const dir of policy.readOnly) args.push("--ro-bind-try", dir, dir);
  for (const denied of policy.denyAlways) args.push(...cover(denied));
  for (const file of policy.hideFiles) args.push("--ro-bind-try", "/dev/null", file);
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
  // Nothing is bound over one of these, so each is its own mount to remount.
  for (const denied of policy.denyAlways) {
    if (denied.directory) args.push("--remount-ro", denied.path);
  }
  args.push("--new-session", "--die-with-parent", "--");
  return args;
}

/**
 * The sandbox policy for one cycle, out of what the run loop already computed
 * for a Claude cycle's `Bash`: the per-run write set, the read boundary over
 * every other workspace slot, the vault, and the install's managed policy.
 *
 * Four differences from what a Claude cycle is handed, each a narrowing:
 *
 * - **Pi's shared stores are covered, and only this cycle's own directories in
 *   them bound back.** Every local run's sessions and every live cycle's
 *   config directory sit under `piStores`; left readable, a cycle could read
 *   another run's conversation, and another cycle's `mcp.json` and
 *   `models.json` are 0644 under a directory name that is on Pi's argv.
 * - **The operator's `~/.claude` is taken out of the write set.** Claude Code
 *   writes its transcripts there; Pi writes nothing there, and the directory
 *   holds the subscription credential and the operator's own settings.
 * - **The operator's transcripts are covered** (`transcriptDirs`), with the
 *   install's denials after every bind. They are every conversation the operator
 *   has had, in every project, and a cycle has no use for one. Left readable, a
 *   run whose prompt said they were denied to it read all of them (2026-11-30).
 * - **`plan` and `default` write nothing but Pi's own two directories**, so
 *   the checkout is read-only to the process as well as to the tool list
 *   (`PI_TOOLS`).
 *
 * A denied path that does not exist is dropped rather than covered: bubblewrap
 * cannot put a tmpfs on a path the read-only root has no directory for, and
 * there is nothing there to hide. `isDirectory` answers null for one. **A
 * credential file is held to the same rule**, and it was not: on an install
 * with no Claude sign-in the managed policy still names `.credentials.json`,
 * bubblewrap could not make a mount point for it on the read-only root, and
 * every local cycle died before Pi started ("Can't create file at …: Read-only
 * file system", through the app, 2026-11-28). One that is a directory is
 * covered like a denied directory, since `/dev/null` cannot be bound over it.
 */
export function piSandboxPolicy(o: {
  writableRoots: readonly string[];
  readBoundary: { denyRead: readonly string[]; allowRead: readonly string[] } | null;
  vault: { vaultPath: string; writable?: boolean } | null;
  readsOnly: boolean;
  managed: Pick<ManagedConfinement, "denyRead" | "denyWrite" | "credentialFiles">;
  piDirs: readonly string[];
  piStores: readonly string[];
  claudeConfigDir: string;
  transcriptDirs: readonly string[];
  isDirectory: (p: string) => boolean | null;
}): PiSandboxPolicy {
  const within = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const existing = (paths: readonly string[]): PiDeniedPath[] =>
    paths.flatMap((p) => {
      const directory = o.isDirectory(p);
      return directory === null ? [] : [{ path: p, directory }];
    });
  const credentials = existing(o.managed.credentialFiles);
  return {
    denyRead: existing([...(o.readBoundary?.denyRead ?? []), ...o.piStores]),
    denyAlways: [...existing([...o.managed.denyRead, ...o.transcriptDirs]), ...credentials.filter((c) => c.directory)],
    hideFiles: credentials.filter((c) => !c.directory).map((c) => c.path),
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
  /** `piExtensionsForCycle`'s `load`: read on the way to the argv, never from the cycle's directory. */
  extensions: readonly { path: string; tools: readonly string[] }[];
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
        piDirs: [o.piDir.dir, o.piDir.sessionDir],
        piStores: [PI_CYCLES_DIR, PI_SESSIONS_DIR],
        claudeConfigDir: CLAUDE_CONFIG_DIR,
        // The meters read one and the CLI writes the other; they are one
        // directory unless the two variables differ.
        transcriptDirs: [...new Set([PROJECTS_DIR, path.join(CLAUDE_CONFIG_DIR, "projects")])],
        isDirectory,
      }),
    ),
    launcher: [launcher.command, ...launcher.args],
    agentDir: o.piDir.dir,
    sessionDir: o.piDir.sessionDir,
    sessionFile: o.sessionFile,
    appendFile: o.piDir.appendFile,
    gateFile: o.piDir.gateFile,
    taskFile: o.piDir.taskFile,
    bashTimeoutFile: o.piDir.bashTimeoutFile,
    mcp: o.piDir.mcp,
    mgvaultFile: o.piDir.mgvaultFile,
    extensions: o.extensions,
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
  // The image sets NODE_ENV=production, which makes a plain `npm ci` skip
  // devDependencies, so a worktree got no tsc or vitest (sessions 28fe57af,
  // 6ebe9414). NODE_ENV itself stays, so tests see what the verify command sees.
  env.npm_config_include = "dev";
  return env;
}

/**
 * The variable that marks every process of one Pi cycle, and what
 * `killPiCycleLeftovers` finds them by afterwards.
 *
 * **A kill of the cycle does not reach the commands it started**, and no
 * signal this app can send fixes that (measured 2026-11-28, Pi 1.7.0 in
 * bubblewrap 0.8.0 under the compose profile): `--new-session` puts Pi
 * outside the group `signalTree` signals, so only bubblewrap dies,
 * `--die-with-parent` then SIGKILLs Pi before any handler runs, and Pi starts
 * each `bash` detached — a `sleep` was alive after the whole
 * SIGINT/SIGTERM/SIGKILL ladder. Without `--new-session`, and with SIGTERM
 * sent first, it was alive still. A PID namespace does take everything with
 * it, but the only `/proc` this container lets it have is the outer one, on
 * which `ps` and `pgrep` fail ("fatal library error, lookup self").
 *
 * So the environment carries a mark instead, which every descendant inherits
 * whatever session or group it moved to, and what still carries it once the
 * cycle's Pi is gone is killed. A process that scrubs its own environment is
 * not found; nothing a cycle starts by accident does that. Not a capability:
 * it names nothing but the cycle.
 */
export const PI_CYCLE_MARK_ENV = "UF_PI_CYCLE";

/** A fresh mark for one cycle. */
export function piCycleMark(): string {
  return randomBytes(12).toString("hex");
}

/**
 * The sweep, as the script a child of the agents' uid runs: every process
 * whose `environ` holds the marked entry is sent SIGKILL, and the pids are
 * printed as JSON.
 *
 * **A child, because the server cannot read what it needs.** `environ` is
 * readable to the process's own uid or to `CAP_SYS_PTRACE`, and this
 * container's root holds neither over an agent's process (measured 2026-11-28:
 * root read 0 bytes of a sandboxed command's `environ`, the agents' uid read
 * the mark and could signal it). Source rather than a function for
 * `PI_GATE_MATCHER_SOURCE`'s reason: `node -e` runs this text, and the test
 * runs the same text. The entry is matched whole between NULs, so a mark only
 * mentioned in another variable's value, or one that merely starts the same,
 * is not this cycle's.
 */
export const PI_CYCLE_SWEEP_SOURCE = String.raw`const fs = require("node:fs");
const [procDir, entry] = process.argv.slice(1);
const killed = [];
let names = [];
try {
  names = fs.readdirSync(procDir);
} catch (err) {
  // No procfs is no Linux, and so no bubblewrap and no Pi cycle to sweep after.
  if (err.code !== "ENOENT") throw err;
}
for (const name of names) {
  if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
  let environ;
  try {
    environ = fs.readFileSync(procDir + "/" + name + "/environ", "latin1");
  } catch {
    // Exited since the listing, or not this uid's: neither is this cycle's to signal.
    continue;
  }
  if (!environ.split("\0").includes(entry)) continue;
  try {
    process.kill(Number(name), "SIGKILL");
    killed.push(Number(name));
  } catch {
    // Exited between the read and the signal.
  }
}
process.stdout.write(JSON.stringify(killed));`;

/**
 * SIGKILL whatever a finished cycle left running, and say which.
 *
 * Called once the cycle's own process has exited, so what carries the mark by
 * then is what nothing else will stop: a test runner, a build or a server
 * still writing in a checkout the run is about to resume into or hand on.
 * Never rejects — the caller is settling a cycle and has nothing to do with a
 * throw — and a sweep that could not run is `problem`, for the run's log.
 */
export function killPiCycleLeftovers(
  mark: string,
  procDir = "/proc",
): Promise<{ killed: number[]; problem: string | null }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["-e", PI_CYCLE_SWEEP_SOURCE, procDir, `${PI_CYCLE_MARK_ENV}=${mark}`],
      // Nothing of the server's environment: the child must not carry a mark of
      // its own, and needs none of the rest.
      { ...childCredentials(), env: { NODE_ENV: process.env.NODE_ENV }, timeout: 15_000 },
      (err, stdout) => {
        if (err) {
          resolve({ killed: [], problem: err.message });
          return;
        }
        const killed: unknown = JSON.parse(stdout);
        resolve({ killed: Array.isArray(killed) ? killed.filter((pid): pid is number => typeof pid === "number") : [], problem: null });
      },
    );
  });
}

/**
 * One run's own directory in the session store.
 *
 * Per run, because the store was one directory every cycle wrote: a cycle could
 * read any other local run's conversation there, and `piSessionFileIn` takes
 * the last file that ends in the id, so a file a cycle named
 * `9999_<another run's session id>.jsonl` was the session that run resumed next
 * (measured on the function, 2026-11-28). A cycle's sandbox binds this
 * directory and covers the rest of the store (`piSandboxPolicy`). A session
 * written to the flat store before this is not looked for, and its run starts
 * over from the task as one whose session is gone does.
 */
export function piRunSessionsDir(runId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(runId)) {
    throw new Error(
      `A run id has to name one directory in Pi's session store, and this one cannot: ${JSON.stringify(runId)}`,
    );
  }
  return path.join(PI_SESSIONS_DIR, runId);
}

/**
 * The session file a run's session id names in a directory, or null.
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

/** `piSessionFileIn` against the run's own directory as it is now. */
export function piSessionFile(runId: string, sessionId: string): string | null {
  const dir = piRunSessionsDir(runId);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    // A run that has not had a cycle yet has no directory, and so no session.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return piSessionFileIn(dir, sessionId, entries);
}

/** The working directory a session's header line records, or null when it names none. */
export function piSessionHeaderCwd(headerLine: string): string | null {
  let header: unknown;
  try {
    header = JSON.parse(headerLine);
  } catch {
    return null;
  }
  const cwd = (header as { cwd?: unknown } | null)?.cwd;
  return typeof cwd === "string" && cwd ? cwd : null;
}

/** Where a run's session stands for a cycle about to resume it. */
export type PiSessionStanding =
  | { kind: "resumable"; file: string }
  | { kind: "missing" }
  /** Recorded in `cwd`, which is not the directory this cycle runs in. */
  | { kind: "elsewhere"; cwd: string };

/**
 * Whether a cycle spawned in `workDir` can resume the run's session.
 *
 * **Pi resumes a session in the directory its header records, not the one it
 * was spawned in.** Measured 2026-11-28: resumed from another directory, `bash`
 * ran in the recorded one — read-only there, the sandbox having been built for
 * the new one — and with the recorded directory gone Pi exited 1 before any
 * event ("Stored session working directory does not exist"). So a session
 * recorded anywhere else is not resumable, and this says where it was.
 *
 * A header this cannot read, and a `workDir` that does not resolve, are left
 * to Pi and to the spawn: neither is evidence the session is elsewhere, and
 * calling it so would drop a conversation over a problem that is not its own.
 * The file is the agents' to write, so it is opened without following a link
 * and without waiting on one that is not a regular file.
 */
export function piSessionStanding(runId: string, sessionId: string, workDir: string): PiSessionStanding {
  const file = piSessionFile(runId, sessionId);
  if (file === null) return { kind: "missing" };
  let headerLine: string;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) return { kind: "missing" };
    const buffer = Buffer.alloc(65_536);
    const text = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    const end = text.indexOf("\n");
    headerLine = end === -1 ? text : text.slice(0, end);
  } finally {
    fs.closeSync(fd);
  }
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  const cwd = piSessionHeaderCwd(headerLine);
  const here = real(workDir);
  if (cwd === null || here === null || real(cwd) === here) return { kind: "resumable", file };
  return { kind: "elsewhere", cwd };
}

/**
 * The operator's `CLAUDE.md` and `rules/*.md` as they are on disk.
 *
 * A file that is not there is no instruction; one that is there and cannot be
 * read throws. The rules are not optional (`piInstructions`), and a cycle
 * spawned without one it could not read is the run that loaded none of them,
 * with nothing on its log to say so.
 */
export function piOperatorRules(source: string = CLAUDE_CONFIG_DIR): { claudeMd: string | null; rules: PiRuleFile[] } {
  const reading = <T>(target: string, read: () => T): T | null => {
    try {
      return read();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw new Error(
        `The operator's instructions at ${target} could not be read, and a local work cycle is not spawned without them: ${(err as Error).message}`,
      );
    }
  };
  const rulesDir = path.join(source, "rules");
  const names = reading(rulesDir, () => fs.readdirSync(rulesDir).filter((name) => name.endsWith(".md"))) ?? [];
  const rules: PiRuleFile[] = [];
  for (const name of names) {
    const file = path.join(rulesDir, name);
    const text = reading(file, () => fs.readFileSync(file, "utf8"));
    if (text !== null) rules.push({ name, text });
  }
  const claudeMd = path.join(source, "CLAUDE.md");
  return { claudeMd: reading(claudeMd, () => fs.readFileSync(claudeMd, "utf8")), rules };
}

/**
 * Make the store's directories, owned as each has to be, and the run's own
 * session directory in it.
 *
 * Throws rather than degrading, `ensureLocalConfigDir`'s rule: a session store
 * the child cannot write is a cycle that dies at its first write, which the
 * loop would read as a cycle that said nothing.
 */
function ensurePiStore(runId: string): string {
  const sessionDir = piRunSessionsDir(runId);
  fs.mkdirSync(PI_HOME, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PI_SESSIONS_DIR, { recursive: true, mode: 0o700 });
  chownForChild(PI_SESSIONS_DIR);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  chownForChild(sessionDir);
  fs.mkdirSync(PI_CYCLES_DIR, { recursive: true, mode: 0o711 });
  fs.chmodSync(PI_CYCLES_DIR, 0o711);
  return sessionDir;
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
  /** The run's own session directory (`piRunSessionsDir`), made if it was not there. */
  sessionDir: string;
  /** The appended system prompt, or null when there is none to append. */
  appendFile: string | null;
  /** The gate extension, or null when there is neither a rule to refuse nor a board to look for. */
  gateFile: string | null;
  /** The extension that gives the run's prompts back after a compaction (`piTask.ts`), always there. */
  taskFile: string;
  /** The extension that puts a default under every agent Bash call (`piBashTimeout.ts`), always there. */
  bashTimeoutFile: string;
  /** Whether `mcp.json` names this app's server. */
  mcp: boolean;
  /** mgvault's extension, or null when its plugin is off; `mcp.json` names its server exactly when this is set. */
  mgvaultFile: string | null;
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
  runId: string;
  signIn: Pick<LocalSignIn, "baseUrl" | "token" | "contextTokens">;
  model: string;
  placeholderToken: string;
  mcpToken: string | null;
  appendedPrompt: string;
  gateRules: readonly PiGateRule[];
  /** `runs.pi_skipped_rules`: the path-scoped rules this run's repository has no file for. */
  skippedRules: readonly string[];
  /** mgvault's service and whether this cycle resumes a session, or null when it is off. */
  mgvault?: { baseUrl: string; resumed: boolean } | null;
}): PiCycleDir {
  // Read before anything is written: a rule that cannot be read refuses the
  // cycle, and must not leave a directory holding the run's capability behind.
  const operator = piOperatorRules();
  const appended = piAppendedPrompt(piInstructions(operator.claudeMd, operator.rules, o.skippedRules), o.appendedPrompt);
  const sessionDir = ensurePiStore(o.runId);
  const dir = path.join(PI_CYCLES_DIR, randomBytes(12).toString("hex"));
  fs.mkdirSync(dir, { mode: 0o755 });
  const put = (name: string, text: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, { mode: 0o644, flag: "wx" });
    return file;
  };
  try {
    put("models.json", JSON.stringify(piModelsJson(o.signIn, o.model, o.placeholderToken), null, 2));
    put("settings.json", JSON.stringify(piSettingsJson(o.signIn.contextTokens), null, 2));
    const mgvault = o.mgvault ?? null;
    if (o.mcpToken !== null || mgvault !== null) {
      put("mcp.json", JSON.stringify(piMcpJson(o.mcpToken, mgvault?.baseUrl ?? null), null, 2));
    }
    const taskFile = put("uf-task.js", piTaskExtensionSource());
    const bashTimeoutFile = put("uf-bash-timeout.js", piBashTimeoutExtensionSource());
    const mgvaultFile = mgvault === null ? null : put("uf-mgvault.js", piMgvaultExtensionSource(mgvault));
    const appendFile = appended ? put("append-system-prompt.md", appended) : null;
    const gateFile =
      o.gateRules.length > 0 || o.mcpToken !== null
        ? put("uf-gate.js", piGateExtensionSource(o.gateRules, o.mcpToken !== null ? PI_BOARD_TOOL_PREFIX : null))
        : null;
    // Opened to the agent only once every root-owned file is in place, so there
    // is no moment at which a cycle could have created one of those names first.
    fs.chmodSync(dir, 0o1777);
    return { dir, sessionDir, appendFile, gateFile, taskFile, bashTimeoutFile, mcp: o.mcpToken !== null, mgvaultFile };
  } catch (err) {
    // The caller has no directory to release yet, and `mcp.json` may be in it.
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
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
