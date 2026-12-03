import fs from "node:fs";
import path from "node:path";

import { type AuthBootSignal, MIN_TOKEN_LENGTH, authBootSignal } from "./authGuard";
import {
  ALLOW_NO_AUTH,
  AUTH_TOKEN,
  BLANK_MEANINGFUL_ENV_VARS,
  CLAUDE_HOME,
  DATA_DIR,
  PROJECTS_DIR,
  STRICT_ENV_VARS,
  WORKSPACE_MOUNTS,
  parseTrustedProxyHops,
} from "./config";

/**
 * What a boot makes of the configuration it was handed.
 *
 * `config.ts` made no filesystem call at all and treated an explicitly blank
 * variable as identical to an unset one, so every way of pointing this app at
 * the wrong place presented the same way: a container that starts, answers
 * `/login`, and shows an empty dashboard — which is also what a quiet week
 * looks like. The expensive one is `DATA_DIR=`, which reads as a request for
 * the default, puts the SQLite file inside the image's writable layer, and
 * loses every run, setting and workflow on the next `docker compose up --build`.
 *
 * **Which check refuses and which warns is the decision this module makes, and
 * it is not one rule applied evenly.**
 *
 * `DATA_DIR` **refuses**: it is the one value that decides where this app's
 * only copy of anything lives. A boot that carries on writing to a directory
 * the operator did not name is a boot that is manufacturing the data loss, and
 * every minute it serves adds rows to the wrong file. Refusing costs a restart;
 * continuing costs the history. It is also the check that can be made without
 * ambiguity — a directory this process cannot create a file in is not a matter
 * of degree.
 *
 * A **mount** and `CLAUDE_HOME` only **warn**, and the asymmetry is deliberate.
 * A workspace is optional by design: compose mounts four slots unconditionally
 * and three of them usually point at the same host directory, a bind source can
 * be temporarily unavailable (an unmounted disk, a network share still coming
 * up), and `CLAUDE_HOME/projects` legitimately does not exist until the machine
 * has run Claude Code once. Refusing there would take the dashboard, the run
 * history, the merge queue and every other page away from an operator whose
 * install is *degraded* rather than broken — and it would do it for a folder
 * picker that would merely have been empty. So they are reported: loudly on
 * stdout at boot, and on the dashboard, which is where somebody is actually
 * looking. An explicitly blank variable other than `DATA_DIR` warns for the
 * same reason: it is almost always a mistake, and it is never the mistake that
 * destroys anything.
 */

export type ConfigSeverity = "refuse" | "warn";

export interface ConfigProblem {
  severity: ConfigSeverity;
  /** The variable a reader has to edit. Not a path — the thing they can change. */
  variable: string;
  /** One sentence: what was expected, and what was seen. */
  message: string;
}

/** What a probe found at one path. */
export type PathProbe =
  | { kind: "dir" }
  | { kind: "file" }
  | { kind: "missing" }
  /** Present, and could not be read — a permission or an I/O fault. */
  | { kind: "error"; code: string };

export interface DataDirProbe {
  path: string;
  /** The variable was set to the empty string rather than left unset. */
  blank: boolean;
  at: PathProbe;
  /**
   * The outcome of an actual write, or null where nothing was attempted
   * because the path is not a directory.
   */
  write: { ok: true } | { ok: false; code: string } | null;
  /** The uid this process runs as, or null on a platform without them. */
  uid: number | null;
}

export interface MountProbe {
  id: string;
  label: string;
  path: string;
  at: PathProbe;
}

/**
 * Everything the pure check is allowed to know. A stubbed one is what the test
 * hands it, which is the whole reason the filesystem calls are in
 * `inspectConfig` rather than in here.
 */
export interface ConfigView {
  dataDir: DataDirProbe;
  mounts: MountProbe[];
  claudeHome: { path: string; at: PathProbe; projects: PathProbe };
  /** Variables explicitly set to "" where blank is not a meaningful value. */
  blankVars: string[];
  /** `UF_TRUSTED_PROXY_HOPS` as written, "" where unset. */
  trustedProxyHops: string;
  /**
   * `authBootSignal`'s verdict on `UF_AUTH_TOKEN`, and never the token: a view
   * that cannot hold the token or its length is a check that cannot print
   * either.
   */
  auth: AuthBootSignal["kind"];
  /**
   * Which of `IGNORED_GITHUB_ENV` carry a value in this server's environment,
   * as names only, for the same reason as `auth`: a view without the value is
   * a check that cannot print it.
   */
  ignoredGithubVars: string[];
}

/**
 * The two names every child's environment strip drops. `agentGitEnv` hands a
 * child a GitHub credential under them, from `UF_GITHUB_TOKEN` or
 * `UF_GITHUB_TOKENS`, after the strip, so a value the server was started with
 * under either name reaches no child.
 */
const IGNORED_GITHUB_ENV = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

/**
 * Which of the ignored GitHub names the environment gives a value, trimmed, so
 * a stray space is not a credential. Takes the map rather than reading
 * `process.env`, as `explicitlyBlank` does, so the test can hand it one without
 * going through `inspectConfig`, which makes the data directory.
 */
export function ignoredGithubVars(env: Record<string, string | undefined>): string[] {
  return IGNORED_GITHUB_ENV.filter((n) => (env[n] ?? "").trim() !== "");
}

/**
 * Which of `names` the environment sets to the empty string.
 *
 * Takes the map and the names rather than reading `process.env` and
 * `STRICT_ENV_VARS`, so the one case that matters can be asserted directly: the
 * variables where blank is a documented answer are not in `names` and can never
 * appear here however they are set.
 */
export function explicitlyBlank(
  env: Record<string, string | undefined>,
  names: readonly string[],
): string[] {
  return names.filter((n) => env[n] === "");
}

/**
 * What an operator changes to point the app at another `~/.claude`.
 *
 * Not `CLAUDE_HOME` alone, which is what these warnings used to say: compose
 * pins it to `/home/node/.claude`, so a container operator was sent to a line
 * they cannot change. What is mounted there is `${UF_CLAUDE_DIR:-$HOME}/.claude`,
 * and the directory compose wants is the one *holding* `.claude`, so naming
 * `.claude` itself mounts an empty `.claude/.claude`.
 */
const CLAUDE_DIR_KNOBS =
  `Under docker compose this path is fixed; what is mounted at it is ` +
  `UF_CLAUDE_DIR/.claude when .env sets UF_CLAUDE_DIR (the directory holding ` +
  `.claude, not .claude itself), else the .claude in the home of whoever ran ` +
  `compose. Change that and run docker compose up -d. Outside a container, ` +
  `set CLAUDE_HOME.`;

function describe(at: PathProbe): string {
  switch (at.kind) {
    case "dir":
      return "a directory";
    case "file":
      return "a file, not a directory";
    case "missing":
      return "nothing — the path does not exist";
    case "error":
      return `unreadable (${at.code})`;
  }
}

/** The whole decision, pure: which configurations are refused, and why. */
export function checkConfig(view: ConfigView): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const { dataDir } = view;
  const who = dataDir.uid === null ? "this process" : `uid ${dataDir.uid}`;

  // Refused ahead of the path checks below, because the path it would report on
  // is one this app invented: the operator named nothing, so naming the default
  // back at them would read as though it were their own value being rejected.
  if (dataDir.blank) {
    problems.push({
      severity: "refuse",
      variable: "DATA_DIR",
      message:
        `DATA_DIR is set to the empty string, which is read as unset — so the ` +
        `database would be created at ${dataDir.path}, derived from this ` +
        `process's working directory rather than from anything you configured. ` +
        `In the shipped image that is inside the container's writable layer, ` +
        `and every run, setting, workflow and schedule in it is destroyed by ` +
        `the next \`docker compose up --build\`. Expected an absolute path to a ` +
        `persistent directory (the image uses /data); unset the variable if you ` +
        `meant to take the default.`,
    });
  } else if (dataDir.at.kind !== "dir") {
    problems.push({
      severity: "refuse",
      variable: "DATA_DIR",
      message:
        `DATA_DIR (${dataDir.path}) could not be used: expected a directory ` +
        `this process can create, found ${describe(dataDir.at)}. The SQLite ` +
        `database and the server lock both live there.`,
    });
  } else if (dataDir.write && !dataDir.write.ok) {
    // Not `UF_UID`, which this used to send the operator to: since the uid split
    // that names only the agents, and nothing an operator sets decides who owns
    // the database volume.
    problems.push({
      severity: "refuse",
      variable: "DATA_DIR",
      message:
        `DATA_DIR (${dataDir.path}) is not writable by ${who}: a test write ` +
        `failed with ${dataDir.write.code}. Expected a directory this process ` +
        `can create files in. UF_UID does not decide this. In the image the ` +
        `server runs as root and the entrypoint takes /data back at every ` +
        `boot, so a failure there is the volume itself: read-only, full, or ` +
        `on storage that maps root to another user. Outside the image, give ` +
        `DATA_DIR a directory this user owns.`,
    });
  }

  for (const mount of view.mounts) {
    if (mount.at.kind === "dir") continue;
    problems.push({
      severity: "warn",
      variable: "WORKSPACE_ROOTS",
      message:
        `Workspace "${mount.label}" points at ${mount.path}, where there is ` +
        `${describe(mount.at)}. Its folder picker will be empty and no run can ` +
        `start in it. Docker creates a missing bind source rather than ` +
        `refusing, so a typo in UF_WORKSPACE_N looks exactly like this.`,
    });
  }

  const home = view.claudeHome;
  if (home.at.kind !== "dir") {
    problems.push({
      severity: "warn",
      variable: "CLAUDE_HOME",
      message:
        `CLAUDE_HOME (${home.path}): expected the Claude Code state directory ` +
        `— the one holding projects/ and .credentials.json — found ` +
        `${describe(home.at)}. Every usage figure on the dashboard reads zero ` +
        `until it names one. ${CLAUDE_DIR_KNOBS}`,
    });
  } else if (home.projects.kind !== "dir") {
    problems.push({
      severity: "warn",
      variable: "CLAUDE_HOME",
      message:
        `CLAUDE_HOME (${home.path}) has no projects/ directory, so there are ` +
        `no transcripts to read and every usage figure reads zero. That is ` +
        `correct on a machine that has never run Claude Code, and the wrong ` +
        `directory mounted otherwise. ${CLAUDE_DIR_KNOBS}`,
    });
  }

  if (parseTrustedProxyHops(view.trustedProxyHops) === null) {
    problems.push({
      severity: "warn",
      variable: "UF_TRUSTED_PROXY_HOPS",
      message:
        `UF_TRUSTED_PROXY_HOPS is ${JSON.stringify(view.trustedProxyHops)}, ` +
        `which is not a whole number, so it is read as 0: no forwarding ` +
        `header is read, sign-in has no per-source lockout and only the ` +
        `install-wide budget applies, and the request log records no address. ` +
        `Expected the number of reverse proxies in front of this server that ` +
        `append to x-forwarded-for — blank or 0 with nothing in front, 1 ` +
        `behind a single nginx or Caddy.`,
    });
  }

  // Only the short arm: auth off has its own banner on every page, and a
  // refused boot exits before this runs. Here rather than as a second `AppShell`
  // prop beside that banner, because the layout renders `/login` too and a prop
  // is serialised into the page whether or not it is drawn — which would tell
  // anyone who can reach the port that the token is worth guessing. This list
  // reaches only `/api/usage`, behind the gate.
  if (view.auth === "short") {
    problems.push({
      severity: "warn",
      variable: "UF_AUTH_TOKEN",
      message:
        `UF_AUTH_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters, and ` +
        `sign-in and bearer guesses are rate-limited rather than refused, so ` +
        `a short token is one a guesser can reach. Changing it signs every ` +
        `browser out; at your next restart, replace it with the output of ` +
        `openssl rand -hex 32`,
    });
  }

  // A warning rather than a refusal, like every check but `DATA_DIR`: nothing is
  // lost, a credential is merely not used. It exists because the failure is
  // otherwise silent where the operator is not looking — an operator who had
  // `GH_TOKEN` exported (most likely `npm run dev` on a host, since stock
  // compose forwards neither name) used to get a working `gh` and `git push` in
  // work cycles by accident, and now sees it stop only inside a tool call.
  for (const name of view.ignoredGithubVars) {
    problems.push({
      severity: "warn",
      variable: name,
      message:
        `${name} is set in this server's environment and is ignored: every ` +
        `child this app spawns has it removed, so no work cycle, chat turn or ` +
        `review gets a GitHub credential from it. Set UF_GITHUB_TOKEN ` +
        `(install-wide) or UF_GITHUB_TOKENS (per repository) instead, and ` +
        `unset ${name}.`,
    });
  }

  for (const name of view.blankVars) {
    // DATA_DIR already refused above; saying it twice would bury the refusal.
    if (name === "DATA_DIR") continue;
    problems.push({
      severity: "warn",
      variable: name,
      message:
        `${name} is set to the empty string, which is read as unset and takes ` +
        `the default. Blank is a documented answer — "off", or "take the ` +
        `default" — only for ${BLANK_MEANINGFUL_ENV_VARS.join(", ")}; for ` +
        `anything else it is a value nobody chose.`,
    });
  }

  return problems;
}

/* ------------------------------------------------------------------ */
/* The filesystem half                                                 */
/* ------------------------------------------------------------------ */

function probePath(p: string): PathProbe {
  try {
    return fs.statSync(p).isDirectory() ? { kind: "dir" } : { kind: "file" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "error", code: code ?? "UNKNOWN" };
  }
}

/**
 * Exported for the test that pins the one thing this could not be written
 * without: `mkdirSync(recursive: true)` reports success for a directory it
 * cannot write to, so the write has to be real.
 */
export function probeDataDir(dir: string, blank: boolean): DataDirProbe {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;

  // Created here rather than only checked, because both `open()` and
  // `claimDataDir()` create it and a first boot on a fresh install has nothing
  // there yet — refusing a directory this app would have made itself would fail
  // every one of them.
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* whatever went wrong is described by the probe below */
  }

  const at = probePath(dir);
  if (at.kind !== "dir") return { path: dir, blank, at, write: null, uid };

  // An actual write, because `mkdirSync(recursive: true)` reports success for a
  // directory that already exists whatever its mode is — measured, and the
  // reason this failure currently surfaces one call later as an EACCES out of
  // `writeLock` rather than as a statement about the configuration.
  const probeFile = path.join(dir, `.uf-write-probe.${process.pid}`);
  try {
    fs.writeFileSync(probeFile, "");
    fs.unlinkSync(probeFile);
    return { path: dir, blank, at, write: { ok: true }, uid };
  } catch (err) {
    return {
      path: dir,
      blank,
      at,
      write: { ok: false, code: (err as NodeJS.ErrnoException).code ?? "UNKNOWN" },
      uid,
    };
  }
}

/** Read the configuration this process booted with off the filesystem. */
export function inspectConfig(): ConfigView {
  return {
    dataDir: probeDataDir(DATA_DIR, process.env.DATA_DIR === ""),
    mounts: WORKSPACE_MOUNTS.map((m) => ({ ...m, at: probePath(m.path) })),
    claudeHome: {
      path: CLAUDE_HOME,
      at: probePath(CLAUDE_HOME),
      projects: probePath(PROJECTS_DIR),
    },
    blankVars: explicitlyBlank(process.env, STRICT_ENV_VARS),
    trustedProxyHops: process.env.UF_TRUSTED_PROXY_HOPS ?? "",
    auth: authBootSignal({ token: AUTH_TOKEN, allowNoAuth: ALLOW_NO_AUTH }).kind,
    ignoredGithubVars: ignoredGithubVars(process.env),
  };
}

/**
 * `globalThis` for the reason every other long-lived singleton here uses it,
 * and cached for one of its own: the probe writes a file, and `/api/usage` is
 * polled every ten seconds.
 */
const cache = globalThis as unknown as { __ufConfigProblems?: ConfigProblem[] };

/**
 * The boot verdict, computed once.
 *
 * Read by `instrumentation.ts`, which decides what to do about a refusal, and
 * by `/api/usage`, which puts the warnings on the dashboard — the half of "not
 * only on stdout" that can be built today. A health endpoint is #96 and will
 * want this same list, less the `UF_AUTH_TOKEN` entry: `/api/health` is exempt
 * from the gate, and that entry tells a guesser the token is short.
 */
export function configProblems(): ConfigProblem[] {
  return (cache.__ufConfigProblems ??= checkConfig(inspectConfig()));
}
