import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * Process-level configuration. Everything here is fixed at boot from the
 * environment; user-editable preferences live in the settings table instead.
 *
 * Fixed at boot is also fixed for **rotation**, and that is the consequence
 * worth carrying into any edit here: nothing can write a running process's
 * environment, so changing any value below — a leaked credential included —
 * takes a container restart whether it is read once into a `const` or read
 * again on every request. `docs/agent/environment.md` enumerates every one of
 * them with what changing it costs, and which of them can be revoked at their
 * issuer without touching this container at all.
 */

const strictNames: string[] = [];

/**
 * Read a variable whose *blank* value is a mistake rather than an answer.
 *
 * The fallback still applies to one — a blank line in an env file and an
 * orchestrator rendering `value: ""` both reach here, and refusing to produce a
 * value at all would leave callers with nothing usable. What changed is that
 * the name is recorded, so `configCheck.ts` can say at boot that the default
 * being used was never asked for. That distinction is the whole of issue #98:
 * `DATA_DIR=` is not a request for `./.data`, it is a typo that puts the
 * database inside the image's writable layer where the next rebuild destroys it.
 */
function env(name: string, fallback: string): string {
  if (!strictNames.includes(name)) strictNames.push(name);
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

/**
 * Read a variable where blank *is* the answer.
 *
 * Two kinds, and the split is worth naming because only one of them was here
 * originally: blank is an **off switch** for the three credentials
 * (`UF_AUTH_TOKEN`, `ANTHROPIC_ADMIN_KEY`, `UF_GITHUB_TOKEN`, and
 * `UF_GITHUB_TOKENS` beside it), and blank is **"take the default"** for the
 * ones that carry a value only an operator tuning something ever sets
 * (`UF_ALLOW_NO_AUTH`, `UF_COOKIE_SECURE`, `UF_TRANSCRIPT_CACHE_MAX_ENTRIES`,
 * `UF_TRUSTED_PROXY_HOPS`)
 * plus `UF_UNMOUNTED_WORKSPACES`, which is not an operator value at all. Either
 * way the operator chose it, so it must never be swept into a validation
 * failure — which is precisely why this check belongs in the app, which knows
 * which is which, rather than in compose, which does not.
 *
 * **The pairing with `docker-compose.yml` is what this has to be read against.**
 * Compose cannot omit an environment key conditionally, so every one of these is
 * rendered `${VAR:-}` (or, for `UF_UNMOUNTED_WORKSPACES`, computed from `:+`
 * expansions that produce nothing) and a stock install has all of them
 * explicitly blank. A variable added to that block and read through `env()` is
 * therefore a warning on the dashboard of *every* correct deployment, naming a
 * variable the operator never wrote — and for `UF_UNMOUNTED_WORKSPACES` one they
 * cannot unset from `.env` at all, because any non-blank value there refuses the
 * boot. That is how three of these got here: the block grew and the list did
 * not. `deployment.test.ts` pins the two against each other so the next one
 * cannot.
 */
function optionalEnv(name: string): string {
  return process.env[name] ?? "";
}

/** Root of the Claude Code state directory (transcripts + credentials). */
export const CLAUDE_HOME = env("CLAUDE_HOME", path.join(os.homedir(), ".claude"));

/** Where transcripts live: one subdirectory per project, *.jsonl inside. */
export const PROJECTS_DIR = path.join(CLAUDE_HOME, "projects");

/**
 * Most parsed transcript turns held in memory at once.
 *
 * `transcripts.ts` keeps the records it parses out of each file so the next scan
 * only has to read the bytes appended since the last one. Nothing bounded that,
 * so the heap grew with every turn ever written under `CLAUDE_HOME` and the
 * process eventually died on V8's own limit — weeks on a busy fleet, months on a
 * laptop, and never on a machine restarted daily, which is why it survived this
 * long. Past this bound the coldest files are dropped *whole*, byte offset
 * included, so the next scan that needs them re-reads them from disk and derives
 * exactly the same records: what the bound costs is CPU, never accuracy.
 *
 * Process-level rather than a setting, because what it bounds is the heap this
 * process was given rather than anything the user is choosing. Roughly 153
 * bytes are retained per *record*, so the default is ~77 MB, and what that is a
 * share *of* is now stated rather than inherited: `docker-compose.yml` ships
 * `--max-old-space-size=${UF_NODE_HEAP_MB:-1024}`, so it is ~7% of that stated
 * ceiling rather than some share of the ~2 GB V8 used to size from the host's
 * RAM. The entry bound has not moved; the ceiling above it and the bytes below
 * it both have, which is why the share is restated here rather than left to be
 * inferred. This is the largest single thing the process retains on purpose.
 *
 * Raise the two together or neither: `UF_TRANSCRIPT_CACHE_MAX_ENTRIES` alone
 * spends heap that `UF_NODE_HEAP_MB` has not been told about. Eviction here is
 * driven by the entry count and never by heap pressure, so a cache sized past
 * the ceiling cannot rescue it — V8 aborts the process instead. A value that is
 * not a positive number falls back to the default, which is the safe direction
 * for a figure only an operator tuning memory ever sets.
 *
 * **Per record and not per turn**, which is the correction rather than a
 * wording preference: `evictToBound` counts turns *and* the composition
 * reading's tool calls against this one number, and this install's corpus
 * carries 135,701 of the second beside 219,991 of the first. The figure here
 * said 330 bytes a turn and ~165 MB until 2026-09-13, when the cache was
 * measured at 230.4 bytes a record on that corpus — a claim wrong in both
 * terms, and in opposite directions, so the product read about right. Interning
 * the repeated strings (`transcripts.ts`) took it to 153.1.
 */
export const TRANSCRIPT_CACHE_MAX_ENTRIES = ((): number => {
  const raw = Number(optionalEnv("UF_TRANSCRIPT_CACHE_MAX_ENTRIES"));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 500_000;
})();

/**
 * Where the Claude CLI keeps its own config and credential files.
 *
 * `CLAUDE_CONFIG_DIR` is the CLI's variable, not ours, and the container sets
 * it. Falling back to `CLAUDE_HOME` rather than to `~/.claude` directly keeps
 * the account we report tied to the same tree whose transcripts we parse — a
 * `CLAUDE_HOME` pointed elsewhere should yield "plan unknown", not the plan of
 * whoever happens to be logged in on this host.
 */
export const CLAUDE_CONFIG_DIR = env("CLAUDE_CONFIG_DIR", CLAUDE_HOME);

/**
 * Where local-model work cycles keep what outlives a cycle: Pi's sessions,
 * and the parent of each cycle's own config directory (`piCycle.ts`).
 *
 * A sibling of `CLAUDE_CONFIG_DIR` rather than anything inside it, for the
 * reason the Claude-local directory before it was: what has to stay apart is
 * the meters' `projects/`, and a directory invented inside the operator's own
 * `~/.claude` is one `sandboxMountPoints.ts` refuses to make.
 *
 * On a stock install it is `/home/node/.pi-local`, which compose mounts as the
 * `usagefoundry-pi-local` volume, so a local run's session survives
 * `docker compose up --build` and can be picked up again. Moving this path
 * without moving that mount puts the sessions back in the writable layer, which
 * is how 5c71e3e2's pick-ups broke for the Claude-local directory.
 */
export const PI_HOME = path.join(path.dirname(CLAUDE_CONFIG_DIR), ".pi-local");

/**
 * The config directory a local-provider work cycle's Claude Code was given
 * instead of `CLAUDE_CONFIG_DIR`, before local cycles moved to Pi. Kept only
 * so the agent-cost route can still read the turns those runs wrote there.
 *
 * A sibling of it rather than anything inside it, because what has to be kept
 * apart is its `projects/`: every meter here scans `PROJECTS_DIR`, and a local
 * model's turns written there are an unpriced model to `guardCostOf`, which
 * charges them the fallback rate against the plan's windows — so a run that
 * spent nothing of the subscription would park the Claude runs that do.
 * Inside `~/.claude` it would also be this app inventing a directory in the
 * operator's own host tree, which `sandboxMountPoints.ts` refuses to do for
 * anything outside a closed list.
 *
 * On a stock install it is `/home/node/.claude-local`, which compose mounts as
 * the `usagefoundry-claude-local` volume, so a local run's session survives
 * `docker compose up --build` and can be picked up again. Moving this path
 * without moving that mount puts the sessions back in the writable layer.
 */
export const LOCAL_CLAUDE_CONFIG_DIR = path.join(
  path.dirname(CLAUDE_CONFIG_DIR),
  ".claude-local",
);

/**
 * Base URL a spawned agent should push its OTLP telemetry to.
 *
 * Loopback by default because the agent runs in this same container — the
 * Dockerfile installs the CLI into the image — so nothing has to be published
 * for this to work. Claude Code appends `/v1/logs` to whatever base it is
 * given, which is why this stops at `/api/otlp`.
 */
export const OTLP_SELF_URL = env(
  "OTLP_SELF_URL",
  `http://127.0.0.1:${env("PORT", "3000")}/api/otlp`,
);

/**
 * Where the orchestrator chat's Claude child reaches this app's MCP tools.
 *
 * Loopback for the same reason `OTLP_SELF_URL` is: the child runs in this
 * container. It points at the full endpoint rather than a base, because unlike
 * the OTLP exporter an MCP client appends nothing.
 *
 * The tools have to run *in this process* rather than in a stdio MCP server of
 * their own. `createRun`'s folder claim — the thing that keeps two agents out of
 * one directory — is a synchronous check-then-insert that is only atomic because
 * one Node event-loop turn runs to completion. A second process doing
 * check-then-insert against the same SQLite file would silently permit exactly
 * the collision it prevents. See the note at the top of `db.ts`.
 */
export const MCP_SELF_URL = env(
  "MCP_SELF_URL",
  `http://127.0.0.1:${env("PORT", "3000")}/api/mcp`,
);

/**
 * The key this app's MCP server sits under in the `--mcp-config` a Claude cycle
 * or chat turn is spawned with, and so the `mcp__<name>__` every one of its
 * tools carries in the CLI. A name rather than a literal because
 * `tokenEconomizer.ts` derives the tool-pruning protection from it: a rename
 * that missed that one would leave these tools prunable with nothing failing.
 */
export const MCP_SELF_SERVER = "uf";

/** One directory tree the UI may browse and run agents against. */
export interface WorkspaceMount {
  /** Stable slug used on the wire and as a form value. */
  id: string;
  /** Human-facing name shown in the mount picker. */
  label: string;
  /** Absolute path as this process sees it. */
  path: string;
}

function slug(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out || "mount";
}

/**
 * Parse `WORKSPACE_ROOTS`: one mount per entry, entries separated by `|` or a
 * newline, each entry either `Label=/abs/path` or a bare `/abs/path` (which
 * labels itself from its basename).
 *
 * An entry written with an explicitly *empty* label — `=/workspace2` — is
 * skipped rather than labelled from its basename. That asymmetry is what lets
 * `docker-compose.yml` hand every mount slot to the app unconditionally and use
 * an unset `UF_WORKSPACE_N_NAME` to switch a slot off, so adding a second
 * directory is an `.env` edit rather than a compose-file edit.
 */
function parseMounts(spec: string): WorkspaceMount[] {
  const seenPath = new Set<string>();
  const seenId = new Set<string>();
  const mounts: WorkspaceMount[] = [];

  for (const raw of spec.split(/[|\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;

    const eq = entry.indexOf("=");
    let label: string;
    let dir: string;
    if (eq === -1) {
      dir = entry;
      label = path.basename(entry) || entry;
    } else {
      label = entry.slice(0, eq).trim();
      dir = entry.slice(eq + 1).trim();
      if (!label) continue; // disabled slot
    }
    if (!dir) continue;

    const abs = path.resolve(dir);
    // Two slots pointing at the same directory would be two names for one
    // tree — confusing in the picker and meaningless for containment.
    if (seenPath.has(abs)) continue;
    seenPath.add(abs);

    let id = slug(label);
    if (seenId.has(id)) {
      let n = 2;
      while (seenId.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    seenId.add(id);
    mounts.push({ id, label, path: abs });
  }

  return mounts;
}

/**
 * How many workspace slots `docker-compose.yml` bind-mounts.
 *
 * The ceiling on mounts is the number of volume lines in that file, not a cap
 * in `parseMounts` — which has none, and must not gain one, because a compose
 * override file is a legitimate way to mount more. Compose cannot add a volume
 * conditionally, which is the same asymmetry the empty-label rule above relies
 * on, so the ceiling cannot be raised from `.env` alone.
 *
 * `deployment.test.ts` pins this against the volume lines themselves.
 */
export const MOUNTED_WORKSPACE_SLOTS = 4;

/**
 * Refuse a boot whose `.env` configures workspace slots compose never mounted.
 *
 * Left alone, a fifth slot is a no-op with no error, no warning and no log
 * line: `UF_WORKSPACE_5_NAME` is interpolated by nothing, so `WORKSPACE_ROOTS`
 * never carries the entry, `/workspace5` is never mounted, and the directory
 * simply never appears in the picker — which reads exactly like a directory
 * that *is* mounted and happens to be empty. That is the same silence
 * `${UF_WORKSPACE:?…}` and `${HOME:?…}` already refuse one file over, and it
 * gets the same treatment.
 *
 * Compose forwards the names it could not honour rather than their values: a
 * host path is not a secret, but nothing here needs it, and the sentence has to
 * name the *variable* the operator wrote so they can find it.
 *
 * A deployment that really does mount more — through a `docker-compose.override.yml`,
 * which is the supported route — says so by clearing this, and that is the one
 * thing an override has to remember. Nothing else about it changes.
 */
export function unmountedWorkspaceRefusal(forwarded: string): string | null {
  const names = forwarded.split(/[\s,|]+/).filter(Boolean);
  if (names.length === 0) return null;

  const list = names.join(", ");
  return (
    `${list} ${names.length === 1 ? "is" : "are"} set in .env, but this deployment mounts ` +
    `${MOUNTED_WORKSPACE_SLOTS} workspace slots and a bind mount cannot be added from .env. ` +
    `Unset ${names.length === 1 ? "it" : "them"}, or mount the directory in a ` +
    `docker-compose.override.yml and set UF_UNMOUNTED_WORKSPACES to an empty string there — ` +
    "see docs/install.md, \"More than four workspaces\"."
  );
}

const unmountedWorkspaces = unmountedWorkspaceRefusal(
  optionalEnv("UF_UNMOUNTED_WORKSPACES"),
);
if (unmountedWorkspaces) throw new Error(unmountedWorkspaces);

function legacyMount(): WorkspaceMount {
  const abs = path.resolve(
    env("WORKSPACE_ROOT", path.join(os.homedir(), "workspace")),
  );
  const label = path.basename(abs) || abs;
  return { id: slug(label), label, path: abs };
}

/**
 * Every directory tree the UI may browse and run agents against.
 *
 * Always non-empty: with `WORKSPACE_ROOTS` unset (or every slot disabled) this
 * degrades to the single `WORKSPACE_ROOT` mount, which is what a bare
 * `npm run dev` and every pre-multi-mount deployment gets.
 */
export const WORKSPACE_MOUNTS: WorkspaceMount[] = (() => {
  const configured = parseMounts(env("WORKSPACE_ROOTS", ""));
  return configured.length > 0 ? configured : [legacyMount()];
})();

/**
 * Every directory `WORKSPACE_ROOTS` names, the switched-off slots included.
 *
 * Not `WORKSPACE_MOUNTS`, and the difference is the point: compose mounts all
 * four slots whatever their names, and an unset `UF_WORKSPACE_N` falls back to
 * `UF_WORKSPACE`, so a slot whose empty label hides it from the picker is still
 * a second path to the first workspace inside the container. What the operator
 * may browse must leave it out; what a work cycle may not read has to name it
 * (`cycleReadBoundary`).
 */
export function workspaceSlotPaths(spec: string, mounts: readonly WorkspaceMount[]): string[] {
  const named = spec
    .split(/[|\n]/)
    .map((entry) => entry.slice(entry.indexOf("=") + 1).trim())
    .filter(Boolean)
    .map((dir) => path.resolve(dir));
  return [...new Set([...mounts.map((m) => m.path), ...named])];
}

export const WORKSPACE_SLOT_PATHS: readonly string[] = workspaceSlotPaths(
  env("WORKSPACE_ROOTS", ""),
  WORKSPACE_MOUNTS,
);

/** The first mount. Kept for callers that predate multiple mounts. */
export const WORKSPACE_ROOT = WORKSPACE_MOUNTS[0].path;

export function mountById(id: string): WorkspaceMount | null {
  return WORKSPACE_MOUNTS.find((m) => m.id === id) ?? null;
}

/** Persistent data directory (SQLite file lives here). */
export const DATA_DIR = env("DATA_DIR", path.join(process.cwd(), ".data"));

export const DB_PATH = path.join(DATA_DIR, "usagefoundry.db");

/**
 * Where `scripts/backup-db.mjs` puts a snapshot — read so a surface can say
 * whether it has ever been used, never so the server writes here.
 *
 * That distinction is the whole reason this is allowed to exist.
 * `docs/agent/environment.md` refuses to ship a scheduler, because a timer that
 * spends nothing still needs somewhere to put a file that grows without bound.
 * The refusal is about *writing*; nothing about it argues against reading the
 * directory the operator's own cron writes into, and until this existed an
 * install backed up nightly and one backed up once in August presented
 * identically on every page and in every alertable condition in `README.md`.
 *
 * **`UF_BACKUP_DIR` is deliberately not read here**, and that is the trap this
 * comment exists for. It is a *host* path — `docker-compose.yml` uses it as the
 * bind **source** and hardcodes `/backups` as the target, and `docs/install.md`
 * describes it as "host directory mounted at /backups". Reading it inside the
 * container would point this at a directory that does not exist there, and
 * forwarding it into the container to make that work would break the mount's
 * one honest meaning. So the container-side answer is the mount target, exactly
 * as every documented invocation of the script passes it
 * (`docker compose exec usagefoundry node scripts/backup-db.mjs /backups`), and
 * off the container it is the `./backups` this repository ships, which is the
 * same directory compose binds by default.
 */
export const BACKUP_DIR = (() => {
  try {
    if (fs.statSync("/backups").isDirectory()) return "/backups";
  } catch {
    /* not in the container */
  }
  return path.join(process.cwd(), "backups");
})();

/** Shared secret for the UI. Empty string disables auth entirely. */
export const AUTH_TOKEN = optionalEnv("UF_AUTH_TOKEN");

/**
 * The operator's explicit acknowledgement that this install runs with no
 * authentication at all.
 *
 * Not a preference and not a feature: with `UF_AUTH_TOKEN` empty every route
 * here is open, so the absence of a token must be something somebody chose
 * rather than something nobody set. `authBootSignal` refuses to start without
 * one of the two, and the value is compared as an exact string there — see the
 * note beside it for why truthiness would be the wrong reading.
 */
export const ALLOW_NO_AUTH = optionalEnv("UF_ALLOW_NO_AUTH");

/**
 * Override for the session cookie's `Secure` flag: `"1"` forces it on, `"0"`
 * off, anything else leaves the request to decide. See `cookieIsSecure` — the
 * two directions exist for different failures, and neither is a preference.
 */
export const COOKIE_SECURE = optionalEnv("UF_COOKIE_SECURE");

/**
 * Blank is 0; null is a value that is not a whole number. One function for
 * `TRUSTED_PROXY_HOPS` below and for the boot warning, so the value warned
 * about is exactly the one read as zero.
 */
export function parseTrustedProxyHops(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/**
 * How many reverse proxies in front of this process append to
 * `x-forwarded-for`, which is how far from that header's right-hand end the
 * client's address sits. `sourceAddress` in `requestLog.ts` is the one reader.
 *
 * Zero by default because compose ships with nothing in front, and there both
 * headers are whatever the client wrote: reading one let anybody who knew the
 * operator's address put it under sign-in's fifteen-minute source lockout. Not
 * a whole number reads as zero too, because that is the direction where a
 * mistake costs the operator a per-source bucket rather than handing a guesser
 * the operator's — and `configCheck.ts` warns about it, because nothing else
 * says why the bucket and the request log's address went away.
 */
export const TRUSTED_PROXY_HOPS =
  parseTrustedProxyHops(optionalEnv("UF_TRUSTED_PROXY_HOPS")) ?? 0;

/** Admin API key (sk-ant-admin01-...). Optional. */
export const ADMIN_API_KEY = optionalEnv("ANTHROPIC_ADMIN_KEY");

/**
 * GitHub credential handed to spawned agents, or empty when unset.
 *
 * Read from `UF_GITHUB_TOKEN` rather than from `GH_TOKEN` directly, and the
 * namespace is the whole point: `gitEnv()` strips `UF_*` from every git child
 * this app runs, and those children execute repository-controlled code —
 * `worktree add` fires `post-checkout`, `merge` fires `pre-merge-commit`. A
 * token named `GH_TOKEN` in the environment of this server would be inherited
 * by all of them — which is why every child-environment strip also drops
 * `GH_TOKEN` and `GITHUB_TOKEN` by name, and one set there reaches no child at
 * all. Named this way it reaches exactly one place, because `githubEnv()` puts
 * it there on purpose.
 *
 * Almost nothing this app itself does with git touches the network: the
 * exceptions are presses — Deliver's push, and the project view's push (an
 * `ls-remote`, then the push) and fetch — and each hands the token to those
 * calls alone through `githubEnv`. It is
 * the agent's `git push`, `gh pr create` and `gh issue view` that otherwise
 * fail without one.
 */
export const GITHUB_TOKEN = optionalEnv("UF_GITHUB_TOKEN");

/**
 * Per-repository GitHub credentials: `folder=token` entries, `|`- or
 * newline-separated.
 *
 * One token for the whole install is one token for the whole fleet. `.env`'s own
 * advice — "a fine-grained token limited to the repositories you run agents
 * against … do not hand it one that reaches your whole account" — yields a
 * one-repository token at one repository and a fifteen-repository token at
 * fifteen, at which point an unattended agent asked to fix a test in one of them
 * holds a credential that can force-push to the other fourteen. Nothing in this
 * app narrowed that, because there was no second credential and no dimension to
 * hang one on.
 *
 * The folder is written absolute as the container sees it
 * (`/workspace/acme/web`) or relative to any mount (`acme/web`), the same
 * vocabulary `isolationCopyGlobsByRepo` takes and for the same reason: it is
 * what the operator is looking at. An entry whose token is **empty** is an
 * answer rather than a typo — it says this repository gets no credential at all,
 * which is otherwise unsayable while an install-wide token exists.
 *
 * Values never leave this map except into a child's environment. Nothing here
 * logs one, and the boot refusal `unmountedWorkspaceRefusal` writes names for
 * the same reason.
 */
function parseGithubTokens(spec: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const raw of spec.split(/[|\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const folder = entry.slice(0, eq).trim().replace(/\/+$/, "");
    if (!folder) continue;
    tokens.set(folder, entry.slice(eq + 1).trim());
  }
  return tokens;
}

export const GITHUB_TOKENS: ReadonlyMap<string, string> = parseGithubTokens(
  optionalEnv("UF_GITHUB_TOKENS"),
);

/**
 * The most specific configured folder key covering `folder`, or null.
 *
 * Shared by the two things that are configured per repository — which GitHub
 * credential a run gets, and which files seed its checkout — because two copies
 * of "does this key name this folder" would be two rules to keep in step, and
 * the one that drifted would be silent in both cases. Compared segment-wise and
 * case-folded, `overlaps`' comparison, because macOS is case-insensitive and
 * these are paths a person typed.
 *
 * A key on a parent directory covers everything under it, so a mount-wide
 * default is expressible and a key on the repository itself still beats it.
 */
export function matchFolderKey(
  folder: string,
  keys: Iterable<string>,
  mounts: WorkspaceMount[],
): string | null {
  const target = path.resolve(folder).split(path.sep).filter(Boolean);
  let best: { key: string; depth: number } | null = null;

  for (const key of keys) {
    const candidates = key.startsWith("/") ? [key] : mounts.map((m) => path.join(m.path, key));
    for (const candidate of candidates) {
      const segments = path.resolve(candidate).split(path.sep).filter(Boolean);
      if (segments.length > target.length) continue;
      if (!segments.every((s, i) => s.toLowerCase() === target[i].toLowerCase())) continue;
      if (!best || segments.length > best.depth) best = { key, depth: segments.length };
    }
  }
  return best?.key ?? null;
}

/** Where the credential a child was handed came from. */
export type GithubTokenScope = "repository" | "install" | "none";

/**
 * Which GitHub credential a child working in `folder` is given.
 *
 * Pure, and taking every input as an argument, because the failure it prevents
 * is not one anything downstream can see: a run handed the wrong token pushes
 * successfully to a repository nobody pointed it at, and the only evidence is a
 * commit in someone else's history.
 *
 * The install-wide token stays the answer for a folder no entry names — that is
 * what keeps an existing deployment's behaviour exactly what it was, and the map
 * empty means every folder takes that path. Narrowing the *whole* install is
 * therefore leaving `UF_GITHUB_TOKEN` blank and naming every repository that
 * should have one, which is the shape `.env.example` now describes.
 *
 * `folder` is null for a child with no repository — the orchestrator chat roams
 * every mount by design — and that takes the install-wide token or nothing.
 */
export function selectGithubToken(
  folder: string | null,
  perRepo: ReadonlyMap<string, string>,
  installToken: string,
  mounts: WorkspaceMount[],
): { token: string; scope: GithubTokenScope; key: string | null } {
  const key = folder === null ? null : matchFolderKey(folder, perRepo.keys(), mounts);
  if (key !== null) {
    const token = perRepo.get(key) ?? "";
    // An entry with no token is "this repository gets none", not "fall through
    // to the install-wide one" — the second reading would make the narrowest
    // thing an operator can write the widest one it does.
    return { token, scope: token ? "repository" : "none", key };
  }
  return installToken
    ? { token: installToken, scope: "install", key: null }
    : { token: "", scope: "none", key: null };
}

/** The credential for a folder, from this process's own configuration. */
export function githubTokenFor(folder: string | null): {
  token: string;
  scope: GithubTokenScope;
  key: string | null;
} {
  return selectGithubToken(folder, GITHUB_TOKENS, GITHUB_TOKEN, WORKSPACE_MOUNTS);
}

/**
 * Where a run ending that needs a person is announced, or empty for nowhere.
 *
 * All four of these are the environment and **never** `settings.json`, and that
 * is a security decision rather than a convenience. `saveSettings` stores only
 * what differs from `DEFAULTS` — it is a product-defaults mechanism, not a
 * secret store — and `/api/settings` is reachable with `UF_AUTH_TOKEN`, so a
 * webhook target held there is repointable by anything holding the master key,
 * which would turn one credential into an exfiltration channel aimed anywhere
 * the container can reach. Here it takes a container restart, which is a
 * decision a person makes at a shell.
 *
 * Blank is the answer for every one of them and blank is what a stock install
 * has, so they are read through `optionalEnv` and listed in
 * `BLANK_MEANINGFUL_ENV_VARS` below. See that list's docblock for what reading
 * one of these through `env()` would cost.
 */
export const WEBHOOK_URL = optionalEnv("UF_WEBHOOK_URL");

/**
 * The model decider: a local service that picks a Claude model for a run the
 * orchestrator chat proposes or an orchestrator block emits, when nothing a
 * person configured names one. Empty is off, and off is the shipped state.
 *
 * Environment-only for `WEBHOOK_URL`'s reason, and with more at stake: every
 * request carries the run's task text, so a target held in `settings.json`
 * would let the master token aim task text anywhere the container can reach.
 * See `modelDecider.ts`.
 */
export const MODEL_DECIDER_URL = optionalEnv("UF_MODEL_DECIDER_URL");

/**
 * The HMAC key for `X-UF-Signature`. Required alongside the URL, not optional
 * beside it: `notify.ts` delivers nothing while this is blank, because the
 * receiver of an unauthenticated webhook URL has no other way to tell this
 * install's POST from anything else that can reach it.
 */
export const WEBHOOK_SECRET = optionalEnv("UF_WEBHOOK_SECRET");

/**
 * How this install is reached from wherever the notification is read.
 *
 * Nothing else in this app needs it — every URL it builds is relative — so it
 * exists for the one field in a notification body that has to be absolute.
 * Blank means the body carries an empty `url` and the operator navigates
 * themselves, which is a worse notification and not a broken one.
 */
export const PUBLIC_URL = optionalEnv("UF_PUBLIC_URL");

/** A name for this install, for an operator who runs more than one. */
export const INSTALL_LABEL = optionalEnv("UF_INSTALL_LABEL");

/**
 * Whether a run that simply *worked* is also worth a notification. `"1"` is on.
 *
 * Off is the shipped state and the reasoning for that is in `notify.ts`: at a
 * fleet's scale a POST per success is how a channel stops being read, which
 * costs the operator the three endings that actually need them. But that is an
 * argument about scale, not about correctness, and an operator running a handful
 * of runs a day may reasonably want the "it is done" signal — so it is a
 * decision the environment makes rather than one this app makes for everybody.
 *
 * A fifth variable on that channel and read the same way as the other four:
 * environment-only, for `WEBHOOK_URL`'s reason. It is not a credential, but a
 * `settings.json` switch that widens what an install POSTs to a third party is
 * still one `/api/settings` can reach with the master key.
 */
export const NOTIFY_ON_SUCCESS = optionalEnv("UF_NOTIFY_ON_SUCCESS");

/**
 * The `PATH` this server started with, and the only one `CLAUDE_BIN` and
 * `CODEX_BIN` are ever looked up on.
 *
 * Not the one their children get. Node looks a bare command up on the `PATH` of
 * the `env` it is handed, and every child that spawns either one is handed
 * `agentPath()`, which puts the stacks' `bin/` and the agent-owned
 * `/home/node/pytools/bin` first. A `claude` a work cycle left in the second
 * was what every later spawn ran, the chat child with `UF_CHAT_GID` included
 * (board task `af2a031b`). In the image this one is root's, which
 * `docker-entrypoint.sh` states literally and which names nothing an agent or a
 * stack can write. That is also why `chatPath` keeps only what is on it, beside
 * the stacks' toolbox, of the agents' `PATH`.
 */
export const SERVER_PATH = process.env.PATH ?? "";

/**
 * Where `execvp` would find `name` on `searchPath`, or null.
 *
 * An empty or relative entry is skipped rather than honoured. `execvp` reads
 * one as the directory the lookup runs in, and resolving it here would let this
 * server's cwd at boot stand in for a child's, which is a worktree an agent
 * writes.
 */
export function findOnPath(name: string, searchPath: string): string | null {
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Absent or not executable here, so the next entry, as `execvp` does.
    }
  }
  return null;
}

/**
 * The absolute path a configured `CLAUDE_BIN` or `CODEX_BIN` is spawned as, or
 * null when it is a bare name found on none of `searchPath`.
 *
 * An absolute value is the operator's and is kept as written, whether or not
 * anything is there yet, as `GIT_BIN` is. A relative one with a separator is
 * resolved against `cwd`, this server's at boot, because spawned as written it
 * would be resolved against each child's.
 */
export function resolveExecutable(configured: string, searchPath: string, cwd: string): string | null {
  if (path.isAbsolute(configured)) return configured;
  if (configured.includes("/")) return path.resolve(cwd, configured);
  return findOnPath(configured, searchPath);
}

/**
 * A name that resolved to nothing is kept as the bare name rather than refusing
 * the boot. Codex is optional, and the tests and `scripts/smoke-pages.mjs` point
 * `CLAUDE_BIN` at stubs. `spawnCommand` refuses to spawn that name, and
 * `unresolvedExecutableWarnings` puts it in the boot log.
 */
function serverExecutable(configured: string): string {
  return resolveExecutable(configured, SERVER_PATH, process.cwd()) ?? configured;
}

/**
 * The Claude Code executable: always an absolute path once it resolves. A bare
 * name is resolved once, at boot, against `SERVER_PATH`.
 */
export const CLAUDE_BIN = serverExecutable(env("CLAUDE_BIN", "claude"));

/**
 * The Codex executable, used for the sign-in panel beside Claude's and for runs
 * whose `provider` is `codex`. It is resolved as `CLAUDE_BIN` is.
 */
export const CODEX_BIN = serverExecutable(env("CODEX_BIN", "codex"));

/**
 * The Pi coding agent, which every local-model work cycle is spawned as. It is
 * resolved as `CLAUDE_BIN` is, and spawned through `BWRAP_BIN` (`piCycle.ts`).
 */
export const PI_BIN = serverExecutable(env("PI_BIN", "pi"));

/**
 * Bubblewrap, which a local cycle's whole Pi process runs inside. The image's
 * own, the same binary Claude Code's sandbox wraps each command in.
 */
export const BWRAP_BIN = serverExecutable(env("BWRAP_BIN", "bwrap"));

function notOnServerPath(variable: string, bin: string): string {
  return (
    `${variable} is \`${bin}\`, which is on none of this server's PATH ` +
    `(${SERVER_PATH || "empty"}), and a name is never handed to a child to look up ` +
    `on the agents' PATH, which an agent can write. Install it on this server's ` +
    `PATH or set ${variable} to its absolute path, then restart.`
  );
}

/** One boot-log line per executable that did not resolve. */
export function unresolvedExecutableWarnings(): string[] {
  return (
    [
      ["CLAUDE_BIN", CLAUDE_BIN],
      ["CODEX_BIN", CODEX_BIN],
      ["PI_BIN", PI_BIN],
      ["BWRAP_BIN", BWRAP_BIN],
    ] as const
  )
    .filter(([, bin]) => !path.isAbsolute(bin))
    .map(([variable, bin]) => notOnServerPath(variable, bin));
}

/**
 * The words after `env` on `file`'s `#!` line, or null when there are none:
 * the file is a binary, names its interpreter by an absolute path, or cannot
 * be read. If it cannot be read, it is spawned as written and the spawn's own
 * error explains why.
 */
function envInterpreter(file: string): string[] | null {
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(256);
      head = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const shebang = /^#!\s*(\S+)(.*)/.exec(head.split("\n")[0]);
  if (!shebang || path.basename(shebang[1]) !== "env") return null;
  const words = shebang[2].trim().split(/\s+/).filter(Boolean);
  const command = words[0] === "-S" ? words.slice(1) : words;
  return command.length > 0 ? command : null;
}

/**
 * The command and argv that start `bin`, which is `CLAUDE_BIN` or `CODEX_BIN`,
 * without looking anything up on the child's `PATH`. Every spawn of either
 * one goes through this.
 *
 * It throws for a name that did not resolve at boot, and each caller already
 * handles a synchronous spawn failure. A script whose first line is
 * `#!/usr/bin/env <name>` repeats the same lookup one step later, inside
 * `env`, against the same `PATH`. The image's `codex` is such a script, so a
 * `node` planted in the pytools directory would run every Codex cycle. Its
 * interpreter is therefore resolved here and spawned with the script as its
 * first argument.
 */
export function spawnCommand(
  bin: string,
  args: readonly string[],
  searchPath: string = SERVER_PATH,
): { command: string; args: string[] } {
  if (!path.isAbsolute(bin)) {
    const variable =
      bin === CODEX_BIN ? "CODEX_BIN" : bin === PI_BIN ? "PI_BIN" : bin === BWRAP_BIN ? "BWRAP_BIN" : "CLAUDE_BIN";
    throw new Error(notOnServerPath(variable, bin));
  }
  const interpreter = envInterpreter(bin);
  if (interpreter === null) return { command: bin, args: [...args] };
  const [name, ...interpreterArgs] = interpreter;
  const command = findOnPath(name, searchPath);
  if (command === null) {
    throw new Error(
      `${bin} starts \`#!/usr/bin/env ${name}\`, and \`${name}\` is on none of this ` +
        `server's PATH (${searchPath || "empty"}). It is not left for \`env\` to find ` +
        `on the agents' PATH, which an agent can write.`,
    );
  }
  return { command, args: [...interpreterArgs, bin, ...args] };
}

/**
 * Codex's own state directory — its config, its credential and its `.rules` —
 * named explicitly rather than left to the child's `HOME`.
 *
 * The sibling of `CLAUDE_HOME` rather than something under `DATA_DIR`, and that
 * is forced rather than chosen. A work cycle is spawned with a **dropped** uid
 * (`privsep.ts`), and the file modes that keep an agent out of `/data` would
 * keep it out of a credential written there too — the exact failure
 * `claudeAuth.ts` records for `~/.claude/.credentials.json`, where a login
 * performed with the server's authority left every cycle reporting "Not logged
 * in". Codex authenticates from `$CODEX_HOME/auth.json` in the same way, so the
 * directory has to be one the agent uid can read, which means the agent's home.
 *
 * It is also the CLI's own variable, and the default is the CLI's own default,
 * so that `codex login status` typed into a shell in this container answers
 * about the same file the Settings panel does. That agreement is the whole point
 * of reading it out of `env()`: an install that points the agents at one
 * `CODEX_HOME` and this app at another gets a page reporting a sign-in no cycle
 * can use. So setting `CODEX_HOME` to give this app a home of its own means the
 * sign-in has to be performed against that same value,
 * `CODEX_HOME=… codex login`, or no cycle has a credential.
 *
 * What that costs is on the record rather than hidden, in two places. This app
 * writes an execpolicy rules file into that directory (`codexRules.ts`), so the
 * denial it installs is visible to an operator's own interactive `codex` too.
 * And it is a named volume on a stock install — `docker-compose.yml` mounts
 * `usagefoundry-codex` at the default path — so a sign-in survives the rebuild.
 * That is a deployment fact rather than a decision this module can make: an
 * install that sets `CODEX_HOME` elsewhere has to mount something there itself,
 * or the credential is back in the container's writable layer; and under a
 * uid split, every Codex cycle is refused unless that path is a mount point or
 * its parent is root's alone (`codexHomeNameUnsafeBecause`).
 */
export const CODEX_HOME = env("CODEX_HOME", path.join(os.homedir(), ".codex"));

/**
 * Path to git, used to give concurrent runs their own checkout.
 *
 * A path and not the name, because this server is root and its `PATH` used to
 * start with directories a stack links into and an agent can write — a `git`
 * first on it was run for every diff and every landing. The image now keeps
 * those on `UF_AGENT_PATH` (`agentPath` below) and off root's `PATH`; the path
 * keeps git from depending on that staying true. `/usr/bin/git` is the image's apt `git`; a host whose git lives
 * elsewhere sets `GIT_BIN`.
 */
export const GIT_BIN = env("GIT_BIN", "/usr/bin/git");

/**
 * The `PATH` every child dropped to the agent uid runs with, which is not this
 * process's own.
 *
 * The image puts the stacks' `bin/` and the agent-owned `UF_PY_TOOLS` launchers
 * ahead of its own directories in `UF_AGENT_PATH` and nowhere else, so that
 * root — this server, the entrypoint before it, the children it spawns as root —
 * never looks a name up in a directory something other than root can write. The
 * agents need both, so every environment built for a dropped child sets `PATH`
 * to this, except the chat and block child's, which holds `UF_CHAT_GID` and
 * gets `chatPath()` instead. Outside the image nothing sets it, and the agents'
 * `PATH` is this process's, as it always was.
 *
 * Not through `env()`: the image sets it and an operator never does, so compose
 * does not forward it and `configCheck` has nothing to say about it. Read per
 * call rather than fixed at boot, like the rest of the environment the child
 * builders copy, so it is whatever `process.env` holds when a child is built.
 */
export function agentPath(): string {
  return process.env.UF_AGENT_PATH || process.env.PATH || "";
}

export const ANTHROPIC_API_BASE = env("ANTHROPIC_API_BASE", "https://api.anthropic.com");

export const USER_AGENT = "UsageFoundry/0.1.0";

/**
 * The Anthropic API key work cycles bill against, or empty when they use the
 * Claude Code sign-in instead.
 *
 * Read here for one consumer, `modelDiscovery.ts`, which asks `/v1/models` with
 * whichever credential runs actually use — so the list it fills is the list of
 * models a run can reach. Every child still gets the key from its own copy of
 * `process.env`, as before; this constant is not how it reaches them, and
 * nothing may hand it to one.
 */
export const ANTHROPIC_API_KEY = optionalEnv("ANTHROPIC_API_KEY");

/**
 * Every variable this process actually read through `env()`, in the order it
 * read them.
 *
 * Collected rather than listed, so a variable added to this file cannot be
 * forgotten here — and it is only the ones a *this* configuration reached:
 * `WORKSPACE_ROOT` is read solely when no mount is configured, and a boot that
 * never consulted it has no business reporting on it.
 */
export const STRICT_ENV_VARS: readonly string[] = strictNames;

/**
 * Every variable where an explicitly blank value is a documented answer rather
 * than a mistake — the exact set `optionalEnv` reads, and the set
 * `configCheck.ts` must never report.
 *
 * Listed rather than collected, unlike `STRICT_ENV_VARS`: this one is a
 * *decision* about each name, and a list built by whichever function happened to
 * be called would make that decision by accident. `deployment.test.ts` is what
 * holds it to `docker-compose.yml`, and `configCheck.test.ts` is what holds it
 * against the strict list — the two must stay disjoint.
 */
export const BLANK_MEANINGFUL_ENV_VARS = [
  // Blank is an "off" switch: no auth, no API-account panel, no GitHub.
  "UF_AUTH_TOKEN",
  "ANTHROPIC_ADMIN_KEY",
  "UF_GITHUB_TOKEN",
  "UF_GITHUB_TOKENS",
  // Blank is "use the Claude Code sign-in", for runs and for model discovery.
  "ANTHROPIC_API_KEY",
  // Blank is "take the default": no acknowledgement, let the request decide the
  // cookie flag, the shipped transcript cache bound, and no trusted proxy.
  "UF_ALLOW_NO_AUTH",
  "UF_COOKIE_SECURE",
  "UF_TRANSCRIPT_CACHE_MAX_ENTRIES",
  "UF_TRUSTED_PROXY_HOPS",
  // Blank is "off" for the whole outbound notification channel, and blank is
  // what every stock install has. The two beside them shape a body that is only
  // ever built when the first two are set.
  "UF_WEBHOOK_URL",
  "UF_WEBHOOK_SECRET",
  "UF_PUBLIC_URL",
  "UF_INSTALL_LABEL",
  // Blank is "only the endings that need a person", which is the shipped
  // filter; "1" widens it to every run that finished cleanly.
  "UF_NOTIFY_ON_SUCCESS",
  // Blank is "off": no model decider, so a proposal or an emitted run that
  // names no model takes the template's, then the operator's default.
  "UF_MODEL_DECIDER_URL",
  // Blank is the *success* case, and it is not an operator value at all:
  // compose computes it from the workspace slots it could not mount, so any
  // non-blank value here refuses the boot. There is no `.env` edit that clears
  // it, which is what made reporting it a warning nobody could act on.
  "UF_UNMOUNTED_WORKSPACES",
] as const;

export const hasAdminKey = () => ADMIN_API_KEY.length > 0;
export const hasGithubToken = () => GITHUB_TOKEN.length > 0 || GITHUB_TOKENS.size > 0;

/**
 * What the Settings header says about GitHub credentials — folders, never
 * values.
 *
 * The one thing an operator cannot see from the outside is *how wide* the
 * credential their agents hold is, and at fifteen repositories that is the whole
 * question. `install: true` with no entries is one token for every repository,
 * which is the state this app shipped with and is worth saying in words.
 */
export function githubTokenSummary(): { install: boolean; repositories: string[] } {
  return { install: GITHUB_TOKEN.length > 0, repositories: [...GITHUB_TOKENS.keys()].sort() };
}
export const authEnabled = () => AUTH_TOKEN.length > 0;
