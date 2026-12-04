import fs from "node:fs";
import path from "node:path";
import { SERVER_PATH, agentPath } from "./config";

/**
 * What the stack applier did, read back.
 *
 * `scripts/apply-stacks.mjs` installs the stacks an operator declared under
 * `./stacks` and writes one receipt per stack into the named volume. This
 * module is the only thing that reads them. It is deliberately a *reader*: it
 * installs nothing, removes nothing and repairs nothing, because the applier
 * runs in the one window of the container's life with no agent process alive
 * and this runs in a request.
 *
 * ## Why a receipt is validated rather than trusted
 *
 * A receipt is written by a script and read by TypeScript, which is a boundary,
 * and `CLAUDE.md`'s rule is to validate at boundaries and trust internal calls.
 * The branch that earns the validation is the truncated receipt a container
 * killed mid-write leaves behind: it must read `unreadable` and never a partial
 * `ok`, because a partial `ok` is the read-back reporting an install that did
 * not happen. The applier writes to a temporary file and renames, so this
 * should not be reachable from the current build — and an older build's
 * receipt, a failed rename and a volume restored from underneath the container
 * all still are.
 *
 * ## Why there is no `stacks` table
 *
 * The receipts *are* the state and they are per boot. A table would be a second
 * record of what is installed that could disagree with the directory, and the
 * one question a monitor asks — what did **this** boot find wrong — is answered
 * by a set that is rewritten on every boot and by nothing that outlives one.
 */

/**
 * The read-only bind of the host's `./stacks`, where declarations are read from.
 *
 * A copy of `DECLARATIONS_DIR` in `scripts/apply-stacks.mjs`, which is where it
 * is used — the runtime image ships `scripts/` without `src/`, so neither can
 * import the other at build time (`checkStackDraft` loads the applier at
 * runtime, from a path, and only for its parser). `deployment.test.ts` holds
 * the two to the entrypoint's own value, because a copy drifts silently and
 * what it costs here is a page telling an operator to edit a directory that is
 * not there.
 *
 * Nothing in this app reads a file under it. It is carried only so the detail
 * page can say where a stack came from.
 */
export const STACKS_DECLARATIONS_DIR = "/etc/uf-stacks";

/** The named volume. Nothing in the image is ever written under here. */
export const STACKS_ROOT = "/var/lib/uf-stacks";

/** Every linked binary, one flat directory, root-owned and on the agents' `PATH`. */
export const STACKS_BIN_DIR = `${STACKS_ROOT}/bin`;

/** One receipt per stack, rewritten on every boot. */
export const STACKS_RECEIPTS_DIR = `${STACKS_ROOT}/receipts`;

/** The tools' own caches, agent-owned, kept across a reinstall. */
export const STACKS_STATE_DIR = `${STACKS_ROOT}/state`;

/**
 * The environment every `ok` stack exports, for the agents and never for root.
 *
 * A file because the applier is a child of the entrypoint and cannot write into
 * its parent's environment. `agentEnvironment` below reads it and every
 * environment built for a dropped child starts from that; this process's own
 * `process.env` never carries it.
 */
export const STACKS_ENV_FILE = `${STACKS_ROOT}/env.json`;

/** What the applier recorded for one stack. */
export interface StackReceipt {
  name: string;
  /** `sha256` over the bytes of `stack.json`, which is what a reinstall turns on. */
  digest: string;
  status: "ok" | "failed" | "conflicted";
  /** ISO 8601, or `null` on a receipt that did not carry one. */
  appliedAt: string | null;
  summary: string;
  /** The binaries linked into `bin/`, and the only paths the applier may remove. */
  bin: { name: string; path: string }[];
  /** The commands a work cycle may not run. Empty means every command of every binary. */
  deny: string[];
  /** What this stack exports, already expanded. */
  env: Record<string, string>;
  /** The state directories created under `state/<name>`. */
  state: string[];
  /**
   * The Pi extensions the install left, each resolved inside `pkg/<name>`, and
   * the tool names it registers. What Settings › Pi extensions lists and a local
   * work cycle may load (`piExtensions.ts`); empty on every receipt but `ok`.
   */
  piExtensions: PiExtensionEntry[];
  steps: { kind: string; status: "ok" | "failed"; detail: string }[];
  /**
   * On failure, the last 4 KB of the step's stderr and the original byte count.
   *
   * Carried verbatim and never parsed, and the byte count is beside it because
   * a truncated message that does not say it is truncated is
   * `status.ts:41-46`'s *"plausible number that is quietly a third of the real
   * one"*. On an `ok` receipt this is either `null` or a note about something
   * the applier declined to do, such as an environment key another stack had
   * already exported.
   */
  error: { text: string; bytes: number } | null;
}

/** One Pi extension a receipt records. */
export interface PiExtensionEntry {
  /** Absolute, as the applier resolved it. */
  path: string;
  tools: string[];
}

/**
 * A tool name a receipt may carry for an extension. A copy of
 * `PI_TOOL_NAME_PATTERN` and `PI_RESERVED_TOOL_NAMES` in
 * `scripts/apply-stacks.mjs`, held here too because each name becomes an entry
 * of a local cycle's `--tools`, where a `*` or a comma would grant tools nobody
 * named and an `mcp__` prefix would change which MCP tools are declared.
 */
export const PI_EXTENSION_TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PI_RESERVED_TOOL_NAMES = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "powershell",
  "codemode",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

export function isPiExtensionToolName(name: string): boolean {
  return PI_EXTENSION_TOOL_PATTERN.test(name) && !PI_RESERVED_TOOL_NAMES.has(name) && !name.startsWith("mcp__");
}

/** A receipt file that could not be turned into a receipt. */
export interface UnreadableReceipt {
  name: string;
  reason: string;
}

const STATUSES = new Set(["ok", "failed", "conflicted"]);

/**
 * Turn one receipt file's text into a receipt, or say why it is not one.
 *
 * Returns `null` for anything it will not vouch for. Every field the app acts
 * on is checked: a receipt with no `status`, an unknown `status` or a `bin`
 * entry that is not a path is a receipt this app would otherwise draw as an
 * installed tool, and a half-written file parses as far as its truncation and
 * no further.
 */
export function parseReceipt(text: string): StackReceipt | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  if (typeof record.name !== "string" || record.name.length === 0) return null;
  if (typeof record.status !== "string" || !STATUSES.has(record.status)) return null;
  if (typeof record.digest !== "string") return null;

  const bin: { name: string; path: string }[] = [];
  if (record.bin !== undefined) {
    if (!Array.isArray(record.bin)) return null;
    for (const entry of record.bin) {
      if (entry === null || typeof entry !== "object") return null;
      const { name, path: binPath } = entry as Record<string, unknown>;
      // A link whose path is missing is the one field a page would draw as a
      // resolved binary, so a receipt carrying half of one is refused whole.
      if (typeof name !== "string" || typeof binPath !== "string") return null;
      bin.push({ name, path: binPath });
    }
  }

  const piExtensions = piExtensionEntries(record.piExtensions);
  if (piExtensions === null) return null;

  return {
    name: record.name,
    digest: record.digest,
    status: record.status as StackReceipt["status"],
    appliedAt: typeof record.appliedAt === "string" ? record.appliedAt : null,
    summary: typeof record.summary === "string" ? record.summary : "",
    bin,
    deny: stringList(record.deny),
    env: stringMap(record.env),
    state: stringList(record.state),
    piExtensions,
    steps: steps(record.steps),
    error: errorOf(record.error),
  };
}

/**
 * A receipt's `piExtensions`, or null when any entry is not one. Refused whole
 * on `bin`'s grounds: an entry is code every local cycle may load, so half of
 * one is not drawn as an extension and is not passed to Pi. Absent is none, which
 * is every receipt an applier from before the field wrote.
 */
function piExtensionEntries(value: unknown): PiExtensionEntry[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: PiExtensionEntry[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { path: extensionPath, tools } = entry as Record<string, unknown>;
    if (typeof extensionPath !== "string" || !path.isAbsolute(extensionPath)) return null;
    if (!Array.isArray(tools)) return null;
    if (!tools.every((tool): tool is string => typeof tool === "string" && isPiExtensionToolName(tool))) return null;
    out.push({ path: extensionPath, tools });
  }
  return out;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function stringMap(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function steps(value: unknown): StackReceipt["steps"] {
  if (!Array.isArray(value)) return [];
  const out: StackReceipt["steps"] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const { kind, status, detail } = entry as Record<string, unknown>;
    if (typeof kind !== "string") continue;
    out.push({
      kind,
      status: status === "ok" ? "ok" : "failed",
      detail: typeof detail === "string" ? detail : "",
    });
  }
  return out;
}

function errorOf(value: unknown): StackReceipt["error"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { text, bytes } = value as Record<string, unknown>;
  if (typeof text !== "string") return null;
  return { text, bytes: typeof bytes === "number" && Number.isFinite(bytes) ? bytes : text.length };
}

/**
 * Every receipt in the volume, plus the ones that are there and unreadable.
 *
 * The two are separated rather than both becoming an absence, on
 * `PluginsReportDTO`'s grounds: a list that silently omits a stack cannot
 * explain why what an operator is looking for is not in it. A missing directory
 * is an install with no stacks and is not a fault; a directory that cannot be
 * read is one, and that is what `problem` carries.
 */
export function readReceipts(dir = STACKS_RECEIPTS_DIR): {
  receipts: StackReceipt[];
  unreadable: UnreadableReceipt[];
  problem: string | null;
} {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { receipts: [], unreadable: [], problem: null };
    return {
      receipts: [],
      unreadable: [],
      problem: `The stack receipts in ${dir} could not be read (${code ?? "unknown error"}).`,
    };
  }

  const receipts: StackReceipt[] = [];
  const unreadable: UnreadableReceipt[] = [];
  for (const file of names.filter((name) => name.endsWith(".json")).sort()) {
    const stackName = file.slice(0, -".json".length);
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      unreadable.push({ name: stackName, reason: `the receipt could not be read (${code ?? "unknown error"})` });
      continue;
    }
    const receipt = parseReceipt(text);
    if (receipt === null) {
      unreadable.push({
        name: stackName,
        reason:
          "the receipt is not one this app can read — a container killed part-way through a boot " +
          "leaves one of these, and the next restart rewrites it",
      });
      continue;
    }
    receipts.push(receipt);
  }
  return { receipts, unreadable, problem: null };
}

/**
 * What the stacks export, read off the applier's file.
 *
 * Returns an empty object for an install with no stacks and for one whose file
 * cannot be read, because there is nothing the server could do differently
 * either way: the applier has already written a receipt saying what happened,
 * and that is the surface an operator reads. What this must never do is throw,
 * since it is first read inside `register()` and a rejected `register()` leaves
 * Next listening anyway — and after that inside every child spawn.
 */
export function stackEnvironment(file = STACKS_ENV_FILE): Record<string, string> {
  try {
    return stringMap(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

/**
 * Cached for the life of the process, on `stackGrants`' grounds: the applier
 * wrote the file before this server started and only a restart rewrites it.
 */
const exported = globalThis as unknown as { __ufStackEnv?: { value: Record<string, string> | null } };
exported.__ufStackEnv ??= { value: null };

/**
 * The environment a child dropped to the agent uid starts from: the stacks'
 * exports under `base`, and the agents' `PATH` over both.
 *
 * **Never this process's own.** The server is root, and so is every child it
 * spawns without dropping the uid, so a
 * stack's `PYTHONPATH` or `HTTPS_PROXY` merged into `process.env` was a stack
 * reaching root's interpreters and root's outbound calls, and `PATH` there would
 * be root looking names up where an agent writes. Only the builders for dropped
 * children call this, which keeps both out of root by construction rather than
 * by `refuseEnv` naming every variable that could matter.
 *
 * Under `base` because a variable the operator set in `.env` or compose is
 * their answer and a stack's is a default — the merge never overwrote one, and
 * this keeps that, blank included.
 */
export function agentEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  stackEnv: Record<string, string> = cachedStackEnvironment(),
  pathValue: string = agentPath(),
): NodeJS.ProcessEnv {
  return { ...stackEnv, ...base, PATH: pathValue };
}

/**
 * The `PATH` the chat and block child runs with: the agents', less every
 * directory that is neither on this server's own `PATH` nor the stacks'
 * toolbox.
 *
 * That child holds `UF_CHAT_GID`, the one thing keeping a work cycle out of the
 * chat's capability file, so nothing it runs by name may be a file a work cycle
 * can write. The agents' `PATH` puts `/home/node/pytools/bin` ahead of root's,
 * and that is a persistent volume every work cycle writes: a `git` left there
 * ran the next time a chat turn ran `git`, and a `node` there ran every
 * `#!/usr/bin/env node` hook, under that gid (board task `6f85c72a`).
 * `spawnCommand` closes the same lookup for the executable itself and cannot
 * reach what the child runs after it starts. The toolbox stays because the
 * applier leaves it root-owned and `go-w`, and it is how a stack the operator
 * declared reaches the chat.
 *
 * A filter rather than a list, so a directory added to `UF_AGENT_PATH` later
 * reaches the chat only if root's `PATH` already has it. What it costs is that
 * a `UF_PY_TOOLS` launcher does not resolve in a chat turn, a hook in the
 * operator's own settings included; the same package as a `uv-tool` stack
 * does. Outside the image both `PATH`s are this process's, and nothing is
 * dropped.
 */
export function chatPath(agents: string = agentPath(), server: string = SERVER_PATH): string {
  const rootOwn = new Set(server.split(path.delimiter).filter((dir) => path.isAbsolute(dir)));
  return agents
    .split(path.delimiter)
    .filter((dir) => dir === STACKS_BIN_DIR || rootOwn.has(dir))
    .join(path.delimiter);
}

function cachedStackEnvironment(): Record<string, string> {
  const cache = exported.__ufStackEnv!;
  cache.value ??= stackEnvironment();
  return cache.value;
}

/**
 * What every `ok` stack grants a work cycle, and what it takes back.
 *
 * `--allowedTools` and `--disallowedTools` entries, ready to spread onto an
 * argv. `01a-` §4.2 is the design and `23-revision-per-repo-and-login.md` §9 is
 * the revision that made it a deny-list rather than an allow-list:
 *
 * - **`allow` is derived and needs no author decision.** Every binary a stack
 *   links becomes `Bash(<name>:*)`. An operator who declared a tool meant their
 *   agents to be able to run it, and a stack that installed perfectly and
 *   granted nothing is the quiet failure `01a-` §8 names — measured on
 *   2026-09-12, an ungranted binary at `acceptEdits` is refused with *"This
 *   command requires approval"* and the turn ends `success` having run nothing.
 * - **`deny` is what the author wrote**, one `Bash(<entry>:*)` each. Deny beats
 *   allow and beats the mode, which is the verified half of the pair
 *   (`agents.ts:216-218`), so the result reads the way the operator asked for
 *   it: everything this stack installs, except what you denied.
 *
 * **Only `ok` receipts.** A `failed` or `conflicted` stack linked nothing, so
 * its grant would name a binary that is not there and its denial would bind a
 * command nothing can run.
 *
 * **Nothing is re-validated here, deliberately.** That an entry names one of
 * this stack's own binaries, and that it carries no parenthesis to close the
 * `Bash(...)` it is interpolated into, are refusals `parseStack` makes before a
 * byte is downloaded. A second check here would be a second place that can
 * disagree with the first about what a stack may grant — and the receipts are
 * root-owned in a volume no agent can write, so the only way to get past the
 * first is to be root in the container already.
 *
 * **Two of the five child kinds read this**, per `01c-` §5: the work cycle and
 * the conflict assist. A reviewer runs `plan` and cannot invoke a tool whatever
 * any list says; a chat turn and a workflow orchestrator run
 * `bypassPermissions`, where the allow half is redundant — and where the deny
 * half is deliberately absent, because those children could already run every
 * binary in the image and a stack does not change what they may do.
 */
export interface StackGrants {
  allow: string[];
  deny: string[];
}

/**
 * Cached for the life of the process, which is the exact life of the receipts.
 *
 * The applier runs in `docker-entrypoint.sh` before `exec "$@"`, so every
 * receipt this server will ever see was written before it started and the only
 * thing that rewrites one is a restart — which takes this cache with it. A TTL
 * would be a re-read that can never return anything different.
 */
const grants = (globalThis as unknown as { __ufStackGrants?: { value: StackGrants | null } });
grants.__ufStackGrants ??= { value: null };

export function stackGrants(dir = STACKS_RECEIPTS_DIR): StackGrants {
  const cache = grants.__ufStackGrants!;
  if (cache.value) return cache.value;
  const allow: string[] = [];
  const deny: string[] = [];
  for (const receipt of readReceipts(dir).receipts) {
    if (receipt.status !== "ok") continue;
    for (const entry of receipt.bin) allow.push(`Bash(${entry.name}:*)`);
    for (const entry of receipt.deny) deny.push(`Bash(${entry}:*)`);
  }
  cache.value = { allow, deny };
  return cache.value;
}

/**
 * The one event name every non-`ok` stack is recorded under.
 *
 * One name rather than one per failure kind, on `db.ts:207-211`'s grounds for
 * `SCHEMA_FAULT_EVENT`: they answer a single question — what did **this** boot
 * find wrong — and a reader asks it with a single-name query, with `detail`
 * saying which kind it was.
 */
export const STACK_FAULT_EVENT = "stacks.not_ok";

/** One stack this boot did not install, in the shape an ops row carries. */
export interface StackFault {
  name: string;
  /** `failed`, `conflicted`, or `unreadable` for a receipt that is not one. */
  status: string;
  reason: string;
}

/**
 * Every stack this boot found wrong, for the archive a restart does not erase.
 *
 * A reader, like everything else here — the caller writes the rows. That keeps
 * this module free of `db.ts` and puts the boot-time side effect in the boot
 * hook, beside every other one.
 *
 * **Per stack and never per step.** `ops_events` is capped at 500 rows and the
 * cap was sized for *"boot-frequency writes"* (`db.ts:136-137`); a row per step
 * per boot on an install with a few stacks would evict the rest of the table,
 * which is the trap a repeating fault sets for any capped table. One stack that will not install is one row however many steps it has.
 *
 * The reason is the applier's own text, clipped: a receipt can carry 4 KB of
 * somebody's stderr and this row is an index into the detail page, not a
 * replacement for it.
 */
export function stackFaults(dir = STACKS_RECEIPTS_DIR): StackFault[] {
  const { receipts, unreadable } = readReceipts(dir);
  const faults: StackFault[] = [];
  for (const receipt of receipts) {
    if (receipt.status === "ok") continue;
    faults.push({
      name: receipt.name,
      status: receipt.status,
      reason: firstLine(receipt.error?.text ?? "") || "the receipt records no reason",
    });
  }
  for (const entry of unreadable) {
    faults.push({ name: entry.name, status: "unreadable", reason: entry.reason });
  }
  return faults;
}

/** The applier's own sentence, which it writes ahead of the tool's stderr. */
function firstLine(text: string): string {
  return (text.split("\n", 1)[0] ?? "").slice(0, 300);
}

/**
 * How much the tools' own caches are holding for one stack, in bytes.
 *
 * This is what the detail page has to be able to say before an operator deletes
 * a directory: `state/<name>` goes with the stack, and for a stack whose state
 * is a provider cache that is a re-download, while for one whose state is
 * anything else it is a loss (`01e-` §6).
 *
 * Uncached, and that is a decision rather than an oversight: it is one walk over
 * one directory, on a page an operator opens on purpose and leaves — which is
 * the opposite of the Storage card's walks, whose caching `retention.md`
 * governs because they run on a page that polls.
 *
 * Returns `null` rather than `0` when the directory is not there or cannot be
 * walked. A stack that declared no `state` and one whose cache could not be
 * measured are not the same fact, and a zero would say the operator has nothing
 * to lose when nothing looked.
 */
export function stateBytes(name: string, root = STACKS_STATE_DIR): number | null {
  const dir = path.join(root, name);
  let total = 0;
  const walk = (at: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const child = path.join(at, entry.name);
      // Never followed. A symlink into the run's own checkout would otherwise
      // have this walk measure a repository and call it a cache.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!walk(child)) return false;
        continue;
      }
      try {
        total += fs.statSync(child).size;
      } catch {
        return false;
      }
    }
    return true;
  };
  return walk(dir) ? total : null;
}
