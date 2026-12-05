import { spawn, type ChildProcess } from "node:child_process";

import { matchFolderKey, type WorkspaceMount } from "./config";
import { childCredentials } from "./privsep";
import { agentEnvironment } from "./stacks";
import { parseVerifyCommand, type VerifyCommand } from "./verifyCommand";

/**
 * The check an operator can put in front of Land.
 *
 * ## The gap this closes
 *
 * `docs/agent/isolation-and-landing.md` describes every condition Land already
 * enforces about the *checkout* — clean, on target, nobody working in it — and
 * none about the *work*. Without this an operator cannot say "do not land this
 * unless the tests pass": nothing in `landRun` asks, and the one setting that
 * read as though it did — `resolveAllowedTools`, called `resolveVerifyTools`
 * until that reading was the whole of why it was renamed — has a single reader
 * that is the conflict-resolution assist and ships as `[]`.
 *
 * That asymmetry is the point. This app will spend an afternoon of an
 * operator's allowance producing a branch unattended, then let it into their
 * checkout on a button that has checked the tree and nothing else.
 *
 * ## Off unless asked for, and a refusal rather than a warning
 *
 * `landVerifyCommand` is `""` by default and an empty command is not a check
 * that passes — it is no check, and Land behaves exactly as it does today.
 * When it is set, a non-zero exit REFUSES the land. A gate that warned would be
 * advice, and the invariant an operator wants here is the one they cannot
 * forget to read.
 *
 * ## Never a shell
 *
 * `docs/agent/security.md` states it for spawn argv and it holds here: the
 * command is split into argv and any shell metacharacter is refused at parse
 * time rather than escaped. An operator who wants `a && b` is asking for a
 * shell, and the honest answer is to say so and point at a script, not to
 * interpolate their string into `sh -c` where a repository name with a
 * backtick in it becomes execution.
 */

/**
 * The parser, and it lives in `verifyCommand.ts` rather than here.
 *
 * Re-exported so this file stays the one place to read about the gate, while
 * the Settings field that writes the value can import the rule without
 * dragging `node:child_process` into a client bundle.
 */
export { parseVerifyCommand, type VerifyCommand } from "./verifyCommand";

/**
 * The check for one repository: its own entry if the operator wrote one, the
 * install-wide command otherwise.
 *
 * Pure, and taking every input as an argument, because the failure it prevents
 * is one nothing downstream can see: a repository handed another's command, or
 * the install-wide one when it had its own, lands as "checked" under a gate
 * that checked the wrong thing — or, for the vault, nothing at all.
 *
 * A blank entry is skipped before the match rather than after it, so it is not
 * an entry: it neither switches the gate off for that folder (the narrowest
 * thing an operator can write must not be the widest thing it does) nor shadows
 * a non-blank key on a parent folder. The route never stores one, so this only
 * matters for a value written some other way. The install-wide command is
 * returned untouched, for callers that already trim and parse it as they did
 * before this existed.
 */
export function verifyCommandFor(
  repoRoot: string,
  installWide: string,
  byRepo: Record<string, string>,
  mounts: WorkspaceMount[],
): { command: string; key: string | null } {
  const keys = Object.keys(byRepo).filter((k) => (byRepo[k] ?? "").trim() !== "");
  const key = matchFolderKey(repoRoot, keys, mounts);
  return key === null
    ? { command: installWide, key: null }
    : { command: byRepo[key].trim(), key };
}

export type VerifyOutcome = {
  ran: boolean;
  passed: boolean;
  /** What to show the operator. Empty when there is nothing to say. */
  reason: string;
  /**
   * How a command that ran and did not pass ended, as a clause after "the
   * verify command" — "exited 1", "was killed by SIGTERM" — and `""` for a
   * pass or a command that never ran. `reason` is Land's sentence about it; a
   * review block words its own from this and `tail`, because Land's says the
   * branch "was not landed", which a review block is not the one to decide.
   */
  ending: string;
  /** The last of its output, trimmed, and `""` when there was none. */
  tail: string;
  /**
   * The commit the command ran against, set only on a pass that
   * `verifyHeldSlot` proved the branch still named afterwards. The exit that
   * asked acts on this SHA rather than reading the branch again: the read is a
   * new one, and a commit that reached the branch in between is one no check saw.
   */
  commit?: string;
  /**
   * Set when the command was ended because the caller's signal fired, which is
   * not a verdict on the branch: a caller that was stopped reads it to say so
   * rather than to report a check that failed.
   */
  aborted?: true;
};

/**
 * What Land should do with a finished check.
 *
 * Separated from running it so the decision is testable without a subprocess,
 * which is the half that decides whether somebody's work merges.
 */
export function landVerdict(o: {
  configured: boolean;
  parse: VerifyCommand;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut: boolean;
  timeoutMs?: number;
  /** The caller's signal ended the command; never a pass, whatever the exit said. */
  aborted?: boolean;
  tail: string;
}): VerifyOutcome {
  if (!o.configured) return { ran: false, passed: true, reason: "", ending: "", tail: "" };
  if (!o.parse.ok) {
    // A command that cannot be parsed is NOT a pass. The operator asked for a
    // gate; handing them an open door because their string was malformed is the
    // failure this whole module exists to prevent, and it would be silent.
    return {
      ran: false,
      passed: false,
      reason: `The verify command is not runnable: ${o.parse.reason}.`,
      ending: "",
      tail: "",
    };
  }
  const tail = o.tail.trim();
  if (o.aborted) {
    return {
      ran: true,
      passed: false,
      reason:
        "The verify command was ended before it finished because what asked for it was " +
        "called off, so nothing here knows whether this branch is good.",
      ending: "was ended before it finished because what asked for it was called off",
      tail,
      aborted: true,
    };
  }
  if (o.timedOut) {
    const after = spokenDuration(o.timeoutMs ?? VERIFY_TIMEOUT_MS);
    return {
      ran: true,
      passed: false,
      reason:
        `The verify command did not finish in time and was killed after ${after}, ` +
        "so nothing here knows whether this branch is good. Land refused rather than guessed.",
      ending: `did not finish in time and was killed after ${after}`,
      tail,
    };
  }
  if (o.exitCode === 0) return { ran: true, passed: true, reason: "", ending: "", tail };
  // A signal death has no exit code, and "exited -1" named a number the
  // command never returned.
  const ending = o.signal ? `was killed by ${o.signal}` : `exited ${o.exitCode ?? -1}`;
  return {
    ran: true,
    passed: false,
    reason:
      `The verify command ${ending}, so this branch was not ` +
      `landed.` + (tail ? ` Its last output was: ${tail}` : ""),
    ending,
    tail,
  };
}

function spokenDuration(ms: number): string {
  const [n, unit] =
    ms >= 60_000 ? [Math.round(ms / 60_000), "minute"] : [Math.round(ms / 1000), "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/**
 * Environment for the verify child.
 *
 * The same strip every other child this app spawns gets, and every exclusion's
 * reasoning is the block above `CONTEXT_SHAPING_ENV` in `childEnvironment.ts`,
 * which the copies of this list cite in turn. It is a copy and not an import:
 * `docs/agent/security.md` is explicit that a new spawn site takes a copy
 * rather than a shared module, because a denylist that moves has to be read at
 * every site that spawns and an import is what stops it being read — and here
 * the import would also put the whole run loop behind the Land button, the
 * same objection `authEnv` records and the same one that split
 * `verifyCommand.ts` out of this file.
 *
 * Until this existed the spawn below passed **no `env` at all**, so the child
 * inherited `process.env` whole. Two consequences, and only the first is a
 * security one:
 *
 * - `UF_AUTH_TOKEN` opens `POST /api/runs`, `PUT /api/settings` and every other
 *   run's diff; `ANTHROPIC_ADMIN_KEY` and `DATA_DIR` are the same shape one
 *   notch down. The command is the operator's, written in Settings, but *what
 *   it runs* is not: the default shape of a verify command is `npm test`, and
 *   the script behind that name lives in the `package.json` of the tree Land is
 *   about to merge — a tree an agent wrote. That is the argument the docblock
 *   over `runVerify` already makes for the uid, and this is the half it did not
 *   carry through.
 * - `__NEXT_PRIVATE_STANDALONE_CONFIG` breaks `npm run build` as a verify
 *   command in every Next repository: this server is a Next standalone server,
 *   so the variable is set on it in production and carries *this* app's
 *   resolved config, and an inheriting child gets `loadConfig()` returning that
 *   JSON verbatim instead of reading its own `next.config.ts`. The build dies
 *   on the `generateBuildId` a JSON round trip could not carry, and
 *   `landVerdict` reports that as a failing check — so the operator is told
 *   their branch is bad by an error that names none of this.
 *
 * `PATH` is deliberately not on the list, here as everywhere: the command is
 * resolved on it, and a gate that could not find `npm` would refuse every land.
 * It is the agents' `PATH`, from `agentEnvironment`, so a toolchain a stack
 * installed is one the check can run.
 *
 * `FORCE_COLOR: "0"` for a reason the other copies do not have: a failing
 * check's last output is carried into `landVerdict`'s refusal and rendered as
 * text, so a test runner that decided it was talking to a terminal would spell
 * that sentence with escape sequences in it.
 */
export function verifyEnv(): NodeJS.ProcessEnv {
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
  return env;
}

/** How long a check may take before Land stops waiting on it. */
export const VERIFY_TIMEOUT_MS = 15 * 60_000;

/** How much of a failing check's output the refusal carries. */
export const VERIFY_TAIL_BYTES = 2000;

/** How long `close` is given to deliver the last output after the exit. */
const VERIFY_DRAIN_MS = 2_000;

/**
 * `signalTree`'s rule, copied rather than imported because this file must not
 * import the run loop (see `verifyEnv`): the group when there is one, the
 * process alone when the group is already gone.
 */
function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      /* not a group leader, or already reaped — fall through */
    }
  }
  try {
    child.kill(sig);
  } catch {
    /* already gone */
  }
}

/**
 * Every verify command this process is running, and nothing else.
 *
 * `killAllAgents` is the reader, as the final sweep of `shutdownRuns`, and the
 * only one. A land in flight at the signal is waited on and never signalled,
 * so its check is left to finish inside the grace; this is what reaches it once
 * the grace is spent. Before it existed nothing did, and on a host whose server
 * was stopped with `kill <pid>` the check outlived the process, unbounded,
 * since its timer lived in the process that had exited.
 *
 * Here rather than beside `trackAssistChild` for `signalGroup`'s reason, and
 * `orchestrator.ts` importing this file costs nothing. Its own `globalThis` key
 * for CLAUDE.md's reason about key shapes.
 */
const verifyProcs = ((globalThis as unknown as { __ufVerifyProcs?: Set<ChildProcess> })
  .__ufVerifyProcs ??= new Set<ChildProcess>());

export function runningVerifyChildren(): ChildProcess[] {
  return [...verifyProcs];
}

/**
 * Run the configured check in the checkout Land is about to merge into.
 *
 * As the child uid, not the server's: this runs a command an operator wrote
 * against a tree an agent produced, and `docs/agent/security.md`'s reason for
 * separating those uids does not stop applying because the command came from
 * Settings rather than from a model. `verifyEnv` is the same argument applied
 * to what the child can read, which for a long time this spawn did not make.
 *
 * In its own process group, and ended by the group, because `landRun` and
 * `deliverRun` await this holding the folder's `landing` claim. It used to
 * settle on `close` and kill only the direct child at the timeout, and `close`
 * waits for every process holding the pipes — so `npm test` whose runner hung
 * outlived the timeout for as long as the runner did, and a check that passed
 * but left a daemon behind held the land until the daemon exited. Either way
 * the button never answered and nothing could land into that folder until a
 * restart. So it settles on `exit` plus `VERIFY_DRAIN_MS` for the last output,
 * `review.ts`'s `settleOnExit` rule, and the group is killed at the timeout and
 * again at the exit, pass or fail: whatever the check left running would
 * otherwise keep running in the tree Land is about to merge. Not gated on
 * `killProcessGroup`, which is about agents: without a group this timeout
 * cannot end the check at all.
 *
 * `signal` ends it the same way, for a caller that stops wanting the answer
 * while the check runs: a workflow's deliver block, whose Stop used to leave the
 * command running, and the `landing` claim `deliverRun` holds across it, until
 * the command ended on its own or the timeout. A signal already aborted spawns
 * nothing, and one that arrives after the command has exited is ignored, since
 * the check has by then answered.
 */
export function runVerify(
  cwd: string,
  raw: string,
  deps: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<VerifyOutcome> {
  const configured = Boolean((raw ?? "").trim());
  const parse = parseVerifyCommand(raw);
  if (!configured || !parse.ok) {
    return Promise.resolve(
      landVerdict({ configured, parse, exitCode: null, timedOut: false, tail: "" }),
    );
  }
  const [bin, ...args] = parse.argv;
  const timeoutMs = deps.timeoutMs ?? VERIFY_TIMEOUT_MS;
  const { signal: callerSignal } = deps;
  if (callerSignal?.aborted) {
    return Promise.resolve(
      landVerdict({ configured, parse, exitCode: null, timedOut: false, aborted: true, tail: "" }),
    );
  }
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let drain: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      callerSignal?.removeEventListener("abort", onAbort);
      resolve(
        landVerdict({ configured, parse, exitCode, signal, timedOut, timeoutMs, aborted, tail: out }),
      );
    };
    // Armed by the timeout as well as by the exit, so a child that a SIGKILL
    // cannot end — stuck in the kernel on a dead mount — still leaves Land
    // answering on the timeout's word rather than on the child's.
    const drainThenFinish = () => {
      drain ??= setTimeout(finish, VERIFY_DRAIN_MS);
    };
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        cwd,
        env: verifyEnv(),
        ...childCredentials(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({
        ran: false,
        passed: false,
        reason: `The verify command could not start: ${
          err instanceof Error ? err.message : String(err)
        }.`,
        ending: "",
        tail: "",
      });
      return;
    }
    verifyProcs.add(child);
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, "SIGKILL");
      drainThenFinish();
    }, timeoutMs);
    // The same kill and the same drain as the timeout, for its reason: a child
    // a SIGKILL cannot end still lets the caller's claim go on the drain's word.
    function onAbort() {
      if (settled || timedOut) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      aborted = true;
      signalGroup(child, "SIGKILL");
      drainThenFinish();
    }
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    const take = (chunk: string) => {
      out = (out + chunk).slice(-VERIFY_TAIL_BYTES);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    // Settled through the same latch as `close`, and the timer cleared with
    // it. A bare `resolve` here leaves `settled` false and a 15-minute
    // `setTimeout` armed on a child that never started: the promise the caller
    // holds is already answered, so nothing is visibly wrong, but the server's
    // event loop carries a pending timer for a quarter of an hour per failed
    // press. `error` and `close` both fire for an ENOENT, and the latch is
    // what stops the second one re-answering with a different verdict.
    child.on("error", (err) => {
      verifyProcs.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      callerSignal?.removeEventListener("abort", onAbort);
      resolve({
        ran: false,
        passed: false,
        reason: `The verify command could not start: ${err.message}.`,
        ending: "",
        tail: "",
      });
    });
    child.on("exit", (code, sig) => {
      exitCode = code;
      signal = sig;
      verifyProcs.delete(child);
      signalGroup(child, "SIGKILL");
      drainThenFinish();
    });
    child.on("close", finish);
  });
}
