import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import type { BudgetPolicy } from "./budget";
import type { RunProviderDTO } from "./apiTypes";
// Type-only, so it is erased rather than hoisted above the environment setup
// below — the same reason the values come through `require`.
import type { PersistedRunEvent, RunStatus } from "./orchestrator";

/**
 * Most of what `orchestrator.ts` decides that a test can reach: folder
 * collision, queue order and blockers, isolation, the argv and environment a
 * work cycle is spawned with, stream and refusal parsing, picking up and
 * parking. Some blocks write to the throwaway database under `DATA_DIR` below.
 * Each block's grounds are stated in whichever topic file under
 * `docs/agent/testing/` names it — `docs/agent/testing.md`'s row for this file
 * lists them — not here.
 *
 * The folder-collision predicate is still first, and is why the file exists:
 * every way it can be wrong ends with two agents writing the same working tree.
 * The mounts have to be configured before the module is loaded, because
 * `WORKSPACE_MOUNTS` is fixed at import time.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-conflict-")));
const ws = path.join(tmp, "ws");
fs.mkdirSync(path.join(ws, "RepoOne", "sub"), { recursive: true });
fs.mkdirSync(path.join(ws, "Other"), { recursive: true });
fs.mkdirSync(path.join(ws, ".uf-worktrees", "repoone-1"), { recursive: true });
fs.mkdirSync(path.join(ws, "nested", "Deep"), { recursive: true });

// A second mount reaching the same tree. Compose aliases via bind mount, which
// realpath does not collapse; a symlink is the closest local stand-in, and the
// inode check that catches the bind mount catches this too.
const alias = path.join(tmp, "alias");
fs.symlinkSync(ws, alias);

// A mount *inside* another mount, plus a third mount aliasing that nested one.
// This is the case where an alias has to inherit a path prefix rather than
// starting from its own root.
const nestedAlias = path.join(tmp, "nested-alias");
fs.symlinkSync(path.join(ws, "nested"), nestedAlias);

process.env.WORKSPACE_ROOTS = `Main=${ws}|Alias=${alias}|Nested=${ws}/nested|NestedAlias=${nestedAlias}`;
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// Pinned rather than left to fall back to CLAUDE_HOME: the sweeper cases below
// reach `currentSnapshot()`, which reads `planUsage()`, which sends an HTTP
// request when it finds an OAuth token in this directory. An ambient
// CLAUDE_CONFIG_DIR would make a unit test talk to Anthropic on the operator's
// own credential.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
// The reopen case below is the one test here that reaches the database, and
// `reopenRun` ends in `promoteQueued`. Its fixture keeps the folder occupied so
// nothing is promotable, and this is the second lock on the same door: a
// `claude` that does not exist makes a regression that gets as far as a spawn a
// failed test rather than a billed one.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");
// The same two locks one provider over. `CODEX_BIN` for `CLAUDE_BIN`'s reason,
// and `CODEX_HOME` because the module that reads it writes an execpolicy rules
// file into it: unpinned, a test would install a process-kill denial into the
// home directory of whoever ran it, which is a side effect on a machine rather
// than on a fixture.
process.env.CODEX_BIN = path.join(tmp, "no-such-codex");
process.env.CODEX_HOME = path.join(tmp, "codex");
// `BUILD_CACHE_DIRS` reads GOPATH once, at import, and falls back to `$HOME/go`.
// The image sets the two equal; a developer's shell need not, and a test that
// asserted the fallback while the code read the variable would pass or fail on
// whoever ran it. Pinned above the `require` for the same reason as the others.
process.env.GOPATH = path.join(tmp, "gopath");
// The XDG cache the other way round: the image leaves XDG_CACHE_HOME unset, so
// the fallback is the path production takes, and unset here is what makes the
// test assert that path rather than whatever a developer's shell exports.
delete process.env.XDG_CACHE_HOME;
// And TMPDIR, which the write set follows for the same reason: the sandbox
// creates its sockets under it, and `os.tmpdir()` reads it at every call.
process.env.TMPDIR = path.join(tmp, "tmp");
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

// `require`, not `import`: imports are hoisted above the environment setup
// above, and the module reads WORKSPACE_ROOTS once at load.
const {
  buildArgs,
  buildCodexArgs,
  readCodexItem,
  unwrapCodexShell,
  frozenRunModel,
  codexPromptPreamble,
  childEnv,
  knowledgeEnv,
  pythonCacheEnv,
  cycleEnv,
  clampRunOffset,
  compactionNotice,
  currentSnapshot,
  conflictKey,
  contextShapingEnv,
  cycleCutByRestart,
  cycleEnding,
  cycleSilenceMs,
  quietDeadlineMs,
  declaresSubmodule,
  dependencyCycle,
  isRunStatus,
  normalizeRunListQuery,
  listRunsPage,
  duePausedRuns,
  edgeSatisfied,
  injectionFates,
  guardScanDue,
  interruptOutcome,
  liveTickPlan,
  overlaps,
  planPausedRun,
  previousCycleStoppedTasksNotice,
  releasableRuns,
  releaseStackWaits,
  resolveIsolation,
  revivableDependents,
  getRun,
  agentGitEnv,
  githubEnv,
  isRateLimited,
  isTransientApiError,
  isUsageLimit,
  copyGlobsFor,
  cycleCostAfterResult,
  cycleSpendOf,
  cycleTelemetryEnv,
  logLifecycle,
  maxRetriesFor,
  transientBackoffMs,
  matchesCopyGlobs,
  planSeedCopies,
  seedReport,
  withoutLeftOut,
  needsLiveSpendTelemetry,
  nextPrompt,
  secondGuessEnabledFor,
  shouldSecondGuess,
  priorReadsNotice,
  permissionDenials,
  hookInjection,
  hookRefusal,
  refusalDisposition,
  refusalStopReason,
  exitStopReason,
  changedSessionNotice,
  refusalKind,
  refusalResumeAt,
  reopenPrompt,
  reopenRun,
  resumeRun,
  runEvents,
  sandboxArgs,
  sandboxSettings,
  selectCycleAdapter,
  agentCanCreateIn,
  codexWritableRoots,
  cycleReadBoundary,
  startsFresh,
  selectPromotable,
  stopRun,
  sweepPaused,
  telemetryEnv,
  toolProgressReading,
  toolResultFailures,
  walkQueue,
  worktreeSlug,
  MAX_PAUSES_PER_RUN,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RESUMES_PER_SWEEP,
  MAX_TRANSIENT_RETRIES,
  CODEX_PERMISSIONS,
  NEEDS_REVIEW_NOTICE,
  SURVIVAL_TABLE_CLI_VERSION,
} = require("./orchestrator") as typeof import("./orchestrator");

const { BWRAP_BIN, CLAUDE_BIN, CLAUDE_CONFIG_DIR, CODEX_BIN, WORKSPACE_MOUNTS, selectGithubToken } =
  require("./config") as typeof import("./config");
const { CODEX_FORBIDDEN_COMMANDS, codexRulesText } =
  require("./codexRules") as typeof import("./codexRules");
const { normalizePolicy, RESUME_MARGIN_MS } =
  require("./budget") as typeof import("./budget");
const { revokeIngestTokens, runForIngestToken } =
  require("./otlp") as typeof import("./otlp");
const { db } = require("./db") as typeof import("./db");
const { recentOpsEvents } = require("./ops") as typeof import("./ops");
const { getSettings, saveSettings } = require("./settings") as typeof import("./settings");
const { STACKS_STATE_DIR, stackGrants } = require("./stacks") as typeof import("./stacks");
const { priceFiles, renderFileCostNotice } =
  require("./fileCostNotice") as typeof import("./fileCostNotice");
const { chatEnv } = require("./chat") as typeof import("./chat");
const { reviewEnv } = require("./review") as typeof import("./review");
const { authEnv } = require("./claudeAuth") as typeof import("./claudeAuth");
const { verifyEnv } = require("./landGate") as typeof import("./landGate");
const { gitEnv } = require("./git") as typeof import("./git");
const { cycleOutputs } = require("./cycles") as typeof import("./cycles");
const { piCycleEnv, piGateRules } = require("./piCycle") as typeof import("./piCycle");
const { cycleEnvPins, cycleGitEnv, PINNED_CYCLE_ENV, PI_GATE_REASONS, piCycleDenials } =
  require("./cycleInvocation") as typeof import("./cycleInvocation");

const clash = (a: string, b: string) => overlaps(conflictKey(a), conflictKey(b));

after(() => {
  (globalThis as { __ufDb?: { close(): void } }).__ufDb?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("folder collision", () => {
  it("treats a folder as its own occupant", () => {
    assert.equal(clash(`${ws}/RepoOne`, `${ws}/RepoOne`), true);
  });

  it("treats siblings as independent", () => {
    assert.equal(clash(`${ws}/RepoOne`, `${ws}/Other`), false);
  });

  it("catches a parent and a child in both directions", () => {
    // The picker offers the mount root, so this is a normal selection, not an
    // edge case.
    assert.equal(clash(ws, `${ws}/RepoOne`), true);
    assert.equal(clash(`${ws}/RepoOne/sub`, `${ws}/RepoOne`), true);
  });

  it("sees through two mounts onto one directory", () => {
    assert.equal(clash(`${ws}/RepoOne`, `${alias}/RepoOne`), true);
    assert.equal(clash(`${ws}/RepoOne`, `${alias}/Other`), false);
  });

  it("treats a case variant as the same folder", () => {
    // macOS is case-insensitive by default, so these are one directory.
    assert.equal(clash(`${ws}/RepoOne`, `${ws}/repoone`), true);
  });

  it("keeps isolated checkouts clear of the repo and of each other", () => {
    assert.equal(clash(`${ws}/RepoOne`, `${ws}/.uf-worktrees/repoone-1`), false);
    assert.equal(
      clash(`${ws}/.uf-worktrees/repoone-1`, `${ws}/.uf-worktrees/repoone-2`),
      false,
    );
  });

  it("still blocks checkouts against a run on the whole workspace", () => {
    assert.equal(clash(ws, `${ws}/.uf-worktrees/repoone-1`), true);
  });

  it("keeps a nested mount's prefix when a third mount aliases it", () => {
    // The alias inherits the parent's tree identity, so it has to inherit the
    // parent-relative prefix too. Dropping it makes `/nested-alias/Deep` and
    // `/ws/nested/Deep` — one directory — compare as different folders, and two
    // agents are admitted into the same working tree.
    assert.equal(clash(`${nestedAlias}/Deep`, `${ws}/nested/Deep`), true);
    assert.equal(clash(`${nestedAlias}/Deep`, `${ws}/RepoOne`), false);
    // And the parent mount still contains the aliased nested path.
    assert.equal(clash(ws, `${nestedAlias}/Deep`), true);
  });
});

/**
 * Covers the name a repository's checkouts are stored under. Pure, and it earns
 * a test for the reason the predicate above does: the whole failure is silent
 * here and permanent. Two repositories sharing one slug are handed one
 * directory, and since allocation is deterministic and the other repository's
 * checkout is clean — so never `taken`, never `dirty` — every isolated run on
 * the second repository dies at `git worktree add` on the lowest slot, for
 * ever, with a git error that does not name the cause.
 */
describe("checkout slot naming", () => {
  // The store shares one directory per mount, and `scanWorkspace` descends two
  // levels, so a mount holding both `acme/web` and `acme-web` is ordinary
  // rather than contrived: some repositories cloned into an org directory and
  // some cloned flat.
  const colliding = [
    "acme/web",
    "acme-web",
    "my project",
    "my/project",
    "my-project",
    "a-/b",
    "a/-b",
    "acme/web/api",
    "acme-web-api",
  ];

  it("gives every one of them its own name", () => {
    const seen = new Map<string, string>();
    for (const rel of colliding) {
      const slug = worktreeSlug(rel);
      const clash = seen.get(slug);
      assert.equal(clash, undefined, `${rel} and ${clash} both slugify to ${slug}`);
      seen.set(slug, rel);
    }
  });

  it("gives them their own slot paths, across every slot number", () => {
    // What is actually allocated is `<slug>-<slot>`, so an injective slug is
    // only half of it: the hash is fixed-width and sits immediately before that
    // suffix, which is what keeps the trailing field readable as the slot and
    // stops one repository's slot 11 landing on another's slot 1.
    const seen = new Set<string>();
    for (const rel of colliding) {
      for (let slot = 1; slot <= 64; slot++) {
        const dir = `${worktreeSlug(rel)}-${slot}`;
        assert.equal(seen.has(dir), false, `${rel} slot ${slot} collides on ${dir}`);
        seen.add(dir);
      }
    }
  });

  it("stays a path-safe name", () => {
    for (const rel of [...colliding, "", "Ünicode/Repo", "..", "a".repeat(80)]) {
      assert.match(worktreeSlug(rel), /^[a-z0-9._-]+$/);
    }
  });

  it("is stable across calls", () => {
    // A slug that moved between processes would orphan every checkout on disk
    // and every branch's worktree registration on each restart.
    assert.equal(worktreeSlug("acme/web"), worktreeSlug("acme/web"));
  });
});

/**
 * Covers which queued runs are allowed to start. Pure, and it earns a test on
 * the same grounds as the predicate above: one wrong status in the reservation
 * set is either two agents in one working tree, or a run queued behind
 * something that will never move.
 *
 * Creation order is the contract — these rows carry no `created_at`, so `seq`
 * decides, and it is the order each case makes them in, as `rowid` is the order
 * `activeRuns()` breaks a shared millisecond on.
 */
describe("promotion", () => {
  type Row = import("./orchestrator").ActiveRunRow;
  let seq = 0;
  // Only four fields are read. A complete row would be thirty nulls per case
  // and would need editing every time a column is added.
  const row = (status: Row["status"], dir: string): Row =>
    ({ id: `r${++seq}`, seq, status, folder: dir, work_dir: dir }) as Row;

  it("starts a queued run in a folder only a parked run holds", () => {
    const parked = row("paused", `${ws}/RepoOne`);
    const waiting = row("queued", `${ws}/RepoOne`);
    assert.deepEqual(selectPromotable([parked, waiting], null), [waiting.id]);
  });

  it("holds it behind a running one", () => {
    const live = row("running", `${ws}/RepoOne`);
    const waiting = row("queued", `${ws}/RepoOne/sub`);
    assert.deepEqual(selectPromotable([live, waiting], null), []);
  });

  it("does not spend a concurrency slot on a parked run", () => {
    const parked = row("paused", `${ws}/Other`);
    const waiting = row("queued", `${ws}/RepoOne`);
    assert.deepEqual(selectPromotable([parked, waiting], 1), [waiting.id]);
  });

  it("does spend one on a running run", () => {
    const live = row("running", `${ws}/Other`);
    const waiting = row("queued", `${ws}/RepoOne`);
    assert.deepEqual(selectPromotable([live, waiting], 1), []);
  });

  it("does not let a younger run overtake one waiting on the workspace root", () => {
    // The root overlaps everything beneath it, so without the queued run's own
    // reservation it is jumped forever by the smaller runs behind it.
    const live = row("running", `${ws}/RepoOne`);
    const root = row("queued", ws);
    const small = row("queued", `${ws}/Other`);
    assert.deepEqual(selectPromotable([live, root, small], null), []);
  });

  it("starts isolated runs on one repo side by side", () => {
    const first = row("running", `${ws}/.uf-worktrees/repoone-1`);
    const second = row("queued", `${ws}/.uf-worktrees/repoone-2`);
    assert.deepEqual(selectPromotable([first, second], null), [second.id]);
  });

  it("cannot see a run that is waiting for another run", () => {
    // The point of the status: a chain admitted up front must not reserve a
    // folder against every unrelated run submitted behind it.
    const chained = row("waiting", `${ws}/RepoOne`);
    const unrelated = row("queued", `${ws}/RepoOne`);
    assert.deepEqual(selectPromotable([chained, unrelated], null), [unrelated.id]);
    // And it spends no concurrency slot either.
    assert.deepEqual(selectPromotable([chained, unrelated], 1), [unrelated.id]);
  });
});

/**
 * Covers *why* a queued run did not start, which is the same walk as above with
 * its reasons kept rather than discarded.
 *
 * It earns a test on those grounds and on one of its own: the three waits are
 * indistinguishable from outside, so a blocker naming the wrong one renders a
 * confident, well-formed and false sentence. That is exactly what shipped — the
 * cap held three runs whose folders were free and every one of them read "next
 * up — starts when the folder frees", because the only thing the page had was
 * `queuePosition`, which counts folder overlaps and is 0 for a cap block.
 *
 * The assertions are on the blocker rather than on the copy: the pages pick
 * their own words, and what must not drift is which of the three they are given.
 */
describe("queue blockers", () => {
  type Row = import("./orchestrator").ActiveRunRow;
  let seq = 0;
  // `created_at` rises with `seq`, so the rows are in one order whichever key
  // of `queueCompare`'s decides it.
  const row = (status: Row["status"], dir: string, created_at = ++seq): Row =>
    ({ id: `r${seq}`, seq, status, folder: dir, work_dir: dir, created_at }) as Row;

  it("names the cap, not the folder, when the folder is free", () => {
    // The shipped defect, in one case: nothing is in RepoOne, nothing is queued
    // ahead of it, and the only thing missing is a slot.
    const live = row("running", `${ws}/Other`);
    const waiting = row("queued", `${ws}/RepoOne`);
    const { promote, blocked } = walkQueue([live, waiting], 1);
    assert.deepEqual(promote, []);
    assert.deepEqual(blocked.get(waiting.id), { kind: "cap", cap: 1, running: 1 });
  });

  it("reports what is running and the ceiling, never the queue position", () => {
    // `queuePosition` would be 0 for all three of these — they overlap nothing.
    const live = [row("running", `${ws}/A`), row("running", `${ws}/B`)];
    const queued = [row("queued", `${ws}/C`), row("queued", `${ws}/D`)];
    const { blocked } = walkQueue([...live, ...queued], 2);
    for (const run of queued) {
      assert.deepEqual(blocked.get(run.id), { kind: "cap", cap: 2, running: 2 });
    }
  });

  it("names the folder when the cap is not binding", () => {
    const live = row("running", `${ws}/RepoOne`);
    const waiting = row("queued", `${ws}/RepoOne/sub`);
    const { blocked } = walkQueue([live, waiting], null);
    // 0 because the folder is held by a *running* run: nothing is queued in
    // front of it, which is the distinction `queuePosition` has always drawn.
    assert.deepEqual(blocked.get(waiting.id), { kind: "folder", ahead: 0 });
  });

  it("counts the queued runs ahead of it for that folder", () => {
    const live = row("running", `${ws}/RepoOne`);
    const first = row("queued", `${ws}/RepoOne`);
    const second = row("queued", `${ws}/RepoOne/sub`);
    const { blocked } = walkQueue([live, first, second], null);
    assert.deepEqual(blocked.get(first.id), { kind: "folder", ahead: 0 });
    assert.deepEqual(blocked.get(second.id), { kind: "folder", ahead: 1 });
  });

  it("prefers the folder over the cap when both apply", () => {
    // `second` is held twice over: the cap is full, *and* `first` is ahead of it
    // for RepoOne. The folder is the nearer wait and the one with a number on
    // it, so that is what it must say — the cap is on the Fleet card either way.
    const live = row("running", `${ws}/Other`);
    const first = row("queued", `${ws}/RepoOne`);
    const second = row("queued", `${ws}/RepoOne/sub`);
    const { promote, blocked } = walkQueue([live, first, second], 1);
    assert.deepEqual(promote, []);
    assert.deepEqual(blocked.get(first.id), { kind: "cap", cap: 1, running: 1 });
    assert.deepEqual(blocked.get(second.id), { kind: "folder", ahead: 1 });
  });

  it("says new work is held, and says it about every queued run", () => {
    // Neither the folder nor the cap is why any of these is sitting there, and
    // the hold reaches runs the walk would otherwise never have looked at.
    const live = row("running", `${ws}/Other`);
    const free = row("queued", `${ws}/RepoOne`);
    const behind = row("queued", `${ws}/Other`);
    const { promote, blocked } = walkQueue([live, free, behind], 4, true);
    assert.deepEqual(promote, []);
    assert.deepEqual(blocked.get(free.id), { kind: "paused" });
    assert.deepEqual(blocked.get(behind.id), { kind: "paused" });
    assert.equal(blocked.has(live.id), false);
  });

  it("gives every queued run exactly one answer", () => {
    // The invariant the readout rests on: a queued run either starts or is told
    // why, and a run in neither set renders as a blank line on the one status
    // whose whole meaning is that it is waiting.
    const runs = [
      row("running", `${ws}/A`),
      row("paused", `${ws}/B`),
      row("waiting", `${ws}/C`),
      row("queued", `${ws}/A`),
      row("queued", `${ws}/D`),
      row("queued", `${ws}/D/sub`),
    ];
    for (const cap of [null, 1, 2, 9]) {
      const { promote, blocked } = walkQueue(runs, cap);
      for (const run of runs.filter((r) => r.status === "queued")) {
        assert.equal(
          promote.includes(run.id) !== blocked.has(run.id),
          true,
          `cap ${cap}: ${run.id} is in neither set or in both`,
        );
      }
      assert.deepEqual(promote, selectPromotable(runs, cap));
    }
  });
});

/**
 * Covers the second cap, over local-provider runs alone. Silent both ways: a
 * local run that skips it sends a second cycle to a server that answers each
 * of them later, and a local run it holds that still took a regular slot would
 * park the Claude runs behind it for a shortage on another machine.
 */
describe("local model slots", () => {
  type Row = import("./orchestrator").ActiveRunRow;
  let seq = 0;
  const row = (status: Row["status"], dir: string, provider: Row["provider"] = null): Row =>
    ({ id: `l${++seq}`, seq, status, folder: dir, work_dir: dir, created_at: seq, provider }) as Row;

  it("holds a second local run, and the Claude run behind it still starts", () => {
    const live = row("running", `${ws}/A`, "local");
    const local = row("queued", `${ws}/B`, "local");
    const claude = row("queued", `${ws}/C`, "claude");
    const { promote, blocked } = walkQueue([live, local, claude], 4, false, 1);
    assert.deepEqual(promote, [claude.id]);
    assert.deepEqual(blocked.get(local.id), { kind: "localCap", cap: 1, running: 1 });
  });

  it("counts a local run it starts against the rest of the same walk", () => {
    const first = row("queued", `${ws}/A`, "local");
    const second = row("queued", `${ws}/B`, "local");
    const { promote, blocked } = walkQueue([first, second], 4, false, 1);
    assert.deepEqual(promote, [first.id]);
    assert.deepEqual(blocked.get(second.id), { kind: "localCap", cap: 1, running: 1 });
  });

  it("still takes a regular slot when it starts", () => {
    const live = row("running", `${ws}/A`, "claude");
    const local = row("queued", `${ws}/B`, "local");
    const claude = row("queued", `${ws}/C`, "claude");
    const { promote, blocked } = walkQueue([live, local, claude], 2, false, 1);
    assert.deepEqual(promote, [local.id]);
    assert.deepEqual(blocked.get(claude.id), { kind: "cap", cap: 2, running: 2 });
  });

  it("leaves local runs to the regular cap alone when it is off", () => {
    const runs = [row("running", `${ws}/A`, "local"), row("queued", `${ws}/B`, "local")];
    assert.deepEqual(walkQueue(runs, 4, false, null).promote, [runs[1].id]);
  });
});

/**
 * Covers which waiting runs may join the queue, and which can never start.
 *
 * Pure, and it earns a test on the same grounds as the two above: both failure
 * modes are silent. A run released too early starts on top of work that has not
 * happened; a run neither released nor terminated sits `waiting` for ever,
 * holding a prompt the operator believes is queued and pointing at a run that
 * finished days ago.
 */
describe("dependencies", () => {
  type State = import("./orchestrator").ReleaseState;
  type Link = import("./orchestrator").DependencyLink;

  const waiting = (id: string): State => ({ id, status: "waiting", iterations: 0, refundedCycles: 0, restartClosed: false });
  /** A dependency that did work and ended well. */
  const done = (id: string): State => ({ id, status: "completed", iterations: 1, refundedCycles: 0, restartClosed: false });
  const link = (
    runId: string,
    dependsOn: string,
    edge: Link["edge"] = "on-success",
  ): Link => ({ runId, dependsOn, edge });

  it("releases a run whose only dependency completed", () => {
    const decision = releasableRuns([done("a"), waiting("b")], [link("b", "a")]);
    assert.deepEqual(decision, { release: ["b"], block: [], notNeeded: [] });
  });

  it("holds it while the dependency is still going", () => {
    // `waiting-for-stack` beside `paused`: a run parked on the operator is no
    // more finished than one parked on the window, and a chain released behind
    // it would build on work it has not done.
    for (const status of ["queued", "running", "paused", "waiting-for-stack"] as const) {
      const decision = releasableRuns(
        [{ id: "a", status, iterations: 0, refundedCycles: 0, restartClosed: false }, waiting("b")],
        [link("b", "a")],
      );
      assert.deepEqual(decision, { release: [], block: [], notNeeded: [] });
    }
  });

  it("releases a chain one link at a time", () => {
    // a done, b waiting on a, c waiting on b. Only b may go: c's dependency has
    // not started, let alone finished.
    const decision = releasableRuns(
      [done("a"), waiting("b"), waiting("c")],
      [link("b", "a"), link("c", "b")],
    );
    assert.deepEqual(decision, { release: ["b"], block: [], notNeeded: [] });
  });

  it("waits for both halves of a fan-in", () => {
    const links = [link("c", "a"), link("c", "b")];
    assert.deepEqual(
      releasableRuns([done("a"), { id: "b", status: "running", iterations: 0, refundedCycles: 0, restartClosed: false }, waiting("c")], links),
      { release: [], block: [], notNeeded: [] },
    );
    assert.deepEqual(releasableRuns([done("a"), done("b"), waiting("c")], links), {
      release: ["c"],
      block: [],
      notNeeded: [],
    });
  });

  it("releases every branch of a fan-out at once", () => {
    const decision = releasableRuns(
      [done("a"), waiting("b"), waiting("c")],
      [link("b", "a"), link("c", "a")],
    );
    assert.deepEqual(decision, { release: ["b", "c"], block: [], notNeeded: [] });
  });

  it("terminates the whole chain when a dependency fails under on-success", () => {
    const decision = releasableRuns(
      [{ id: "a", status: "failed", iterations: 2, refundedCycles: 0, restartClosed: false }, waiting("b"), waiting("c")],
      [link("b", "a"), link("c", "b")],
    );
    assert.deepEqual(decision.release, []);
    assert.deepEqual(
      decision.block.map((b) => b.id),
      ["b", "c"],
    );
    // Each names the run that stopped it — the one in front of it, not the one
    // at the head of the chain, which it never heard of.
    assert.match(decision.block[0].reason, /run a\b/);
    assert.match(decision.block[1].reason, /run b\b/);
  });

  it("starts on a failed dependency under on-finish, but not on one that never ran", () => {
    const links = [link("b", "a", "on-finish")];
    assert.deepEqual(
      releasableRuns([{ id: "a", status: "failed", iterations: 2, refundedCycles: 0, restartClosed: false }, waiting("b")], links),
      { release: ["b"], block: [], notNeeded: [] },
    );
    // Refused before its first cycle, stopped before it started, closed out by
    // a restart: all terminal, all having done nothing. Treating those as
    // "finished" would start the next run in the chain on the strength of a run
    // that never opened a file — and would leave nothing to end the chain.
    for (const status of ["blocked", "stopped", "failed"] as const) {
      const decision = releasableRuns(
        [{ id: "a", status, iterations: 0, refundedCycles: 0, restartClosed: false }, waiting("b")],
        links,
      );
      assert.deepEqual(decision.release, []);
      assert.equal(decision.block.length, 1);
      assert.match(decision.block[0].reason, /without running a work cycle/);
    }
  });

  /**
   * A run a restart closed out after a cycle satisfies `on-finish` by its
   * status, and is still outstanding: the restart notice offers it, and picking
   * it up after its dependent was released ran the two side by side. Reached by
   * picking up the other half of a fan-in, which woke the dependent.
   */
  it("blocks behind a run a restart closed out, on either edge, naming it", () => {
    const closed: State = { id: "a", status: "stopped", iterations: 1, refundedCycles: 0, restartClosed: true };
    for (const edge of ["on-finish", "on-success"] as const) {
      const decision = releasableRuns(
        [closed, done("c"), waiting("b")],
        [link("b", "c", "on-finish"), link("b", "a", edge)],
      );
      assert.deepEqual(decision.release, [], `released behind a closed-out run on ${edge}`);
      assert.equal(decision.block.length, 1);
      assert.match(decision.block[0].reason, /run a, which the server restart closed out/);
    }
    // Picked up and ended again, the flag is gone and the edge reads as ever.
    assert.deepEqual(
      releasableRuns(
        [{ ...closed, restartClosed: false }, waiting("b")],
        [link("b", "a", "on-finish")],
      ),
      { release: ["b"], block: [], notNeeded: [] },
    );
  });

  /**
   * The cycle refunds put `iterations` back to zero on a run that worked, so a
   * dependency is read as having run when either count says so. The pure half of
   * the stack-wait scenario in `stackWait.test.ts`, which drives the same
   * decision from a real parked run.
   */
  it("counts a refunded cycle as a run work cycle, on both edges", () => {
    const refunded = { id: "a", status: "stopped" as const, iterations: 0, refundedCycles: 1, restartClosed: false };
    assert.equal(edgeSatisfied(refunded, "on-finish"), true);
    // An operator stop is not a success, refund or no refund.
    assert.equal(edgeSatisfied(refunded, "on-success"), false);
    assert.equal(edgeSatisfied({ ...refunded, status: "completed" }, "on-success"), true);

    const decision = releasableRuns(
      [refunded, waiting("b"), waiting("c")],
      [link("b", "a", "on-finish"), link("c", "a")],
    );
    assert.deepEqual(decision.release, ["b"]);
    assert.equal(decision.block.length, 1);
    assert.equal(decision.block[0].id, "c");
    assert.match(decision.block[0].reason, /succeeded \(on-success\); it ended stopped/);
    assert.doesNotMatch(decision.block[0].reason, /without running a work cycle/);
  });

  /**
   * A run that reported it could not finish is terminal, and is not a success.
   *
   * Both halves are cheap to get wrong and neither throws. Miss the terminal
   * half — the `TERMINAL_STATUSES` entry — and an `on-finish` dependent waits
   * for ever behind a run that finished hours ago, with nothing on any page
   * saying why. Read it as a success instead and the next run in the chain
   * starts on top of work that did not happen, which is the failure the whole
   * `on-success` reading exists to prevent.
   */
  it("settles a chain on needs-review without treating it as success", () => {
    const stuck = { id: "a", status: "needs-review" as const, iterations: 1, refundedCycles: 0, restartClosed: false };
    assert.equal(edgeSatisfied(stuck, "on-success"), false);
    assert.equal(edgeSatisfied(stuck, "on-finish"), true);
    // The rule that makes a chain terminate rather than sit there applies here
    // too: a run that never opened a file satisfies neither condition, whatever
    // it ended as.
    const empty = { ...stuck, iterations: 0 };
    assert.equal(edgeSatisfied(empty, "on-success"), false);
    assert.equal(edgeSatisfied(empty, "on-finish"), false);
  });

  it("blocks an on-success dependent behind it and starts an on-finish one", () => {
    const stuck = { id: "a", status: "needs-review" as const, iterations: 1, refundedCycles: 0, restartClosed: false };
    const refused = releasableRuns([stuck, waiting("b")], [link("b", "a")]);
    assert.deepEqual(refused.release, []);
    assert.equal(refused.block.length, 1);
    // Named, not merely blocked: the sentence is the only thing on the page that
    // sends the operator to the run holding the chain up.
    assert.match(refused.block[0].reason, /run a\b/);
    assert.match(refused.block[0].reason, /needs-review/);

    assert.deepEqual(
      releasableRuns([stuck, waiting("b")], [link("b", "a", "on-finish")]),
      { release: ["b"], block: [], notNeeded: [] },
    );
  });

  /**
   * The third condition, both halves. Release on the wrong ending and a fixer or
   * a fallback starts on top of work that went fine — or on a run the operator
   * stopped, undoing the stop with a fresh agent. Never decide the dependent and
   * it sits `waiting` for ever behind a run that completed hours ago.
   */
  it("starts an on-failure dependent only behind a failure that did work", () => {
    const ended = (status: State["status"], iterations = 1): State => ({
      id: "a",
      status,
      iterations,
      refundedCycles: 0,
      restartClosed: false,
    });
    const links = [link("b", "a", "on-failure")];

    for (const status of ["failed", "needs-review"] as const) {
      assert.equal(edgeSatisfied(ended(status), "on-failure"), true, status);
      assert.deepEqual(
        releasableRuns([ended(status), waiting("b")], links),
        { release: ["b"], block: [], notNeeded: [] },
        status,
      );
    }

    // A stop is a decision to stop spending, not a failure: blocked, so picking
    // the stopped run up revives it, and never released.
    const stopped = releasableRuns([ended("stopped"), waiting("b")], links);
    assert.deepEqual(stopped.release, []);
    assert.deepEqual(stopped.notNeeded, []);
    assert.equal(stopped.block.length, 1);
    assert.match(stopped.block[0].reason, /only if run a failed \(on-failure\); it ended stopped/);

    // The never-ran rule comes first here as on the other two edges.
    const empty = releasableRuns([ended("failed", 0), waiting("b")], links);
    assert.deepEqual(empty.release, []);
    assert.match(empty.block[0].reason, /without running a work cycle/);

    // Still going is still pending.
    assert.deepEqual(
      releasableRuns([ended("running", 0), waiting("b")], links),
      { release: [], block: [], notNeeded: [] },
    );
  });

  it("passes an on-failure dependent over when its dependency completed, and everything behind it", () => {
    const decision = releasableRuns(
      [done("a"), waiting("b"), waiting("c"), waiting("d")],
      [link("b", "a", "on-failure"), link("c", "b"), link("d", "b", "on-finish")],
    );
    assert.deepEqual(decision.release, []);
    // Never `blocked`: nothing went wrong, and blocked is what an instance
    // counts as work written off.
    assert.deepEqual(decision.block, []);
    assert.deepEqual(
      decision.notNeeded.map((n) => n.id),
      ["b", "c", "d"],
    );
    assert.match(decision.notNeeded[0].reason, /only if run a failed \(on-failure\), and it completed/);
    // Each names the run in front of it, the cascade's rule for `blocked`.
    assert.match(decision.notNeeded[1].reason, /after run b, which was not needed either/);
    assert.equal(edgeSatisfied(done("a"), "on-failure"), false);
  });

  it("lets a dependency that blocks outrank one that was not needed", () => {
    const failed: State = { id: "f", status: "failed", iterations: 1, refundedCycles: 0, restartClosed: false };
    const links = [link("b", "a", "on-failure"), link("e", "b"), link("e", "f")];
    const decision = releasableRuns([done("a"), failed, waiting("b"), waiting("e")], links);
    assert.deepEqual(decision.notNeeded.map((n) => n.id), ["b"]);
    assert.deepEqual(decision.block.map((n) => n.id), ["e"]);
    assert.match(decision.block[0].reason, /run f\b/);
  });

  it("treats a run that used up its cycle cap as a success", () => {
    // `completed` covers both the DONE reply and the cycle cap, and the cap
    // defaults to 1 — so requiring the reply would mean a dependent almost
    // never starts.
    const decision = releasableRuns(
      [{ id: "a", status: "completed", iterations: 1, refundedCycles: 0, restartClosed: false }, waiting("b")],
      [link("b", "a")],
    );
    assert.deepEqual(decision, { release: ["b"], block: [], notNeeded: [] });
  });

  it("blocks on a dependency that is no longer there", () => {
    const decision = releasableRuns([waiting("b")], [link("b", "gone")]);
    assert.deepEqual(decision.release, []);
    assert.match(decision.block[0].reason, /no longer there/);
  });

  it("finds a loop, and leaves a graph without one alone", () => {
    assert.equal(dependencyCycle([link("b", "a"), link("c", "b")]), null);
    assert.deepEqual(dependencyCycle([link("a", "a")]), ["a", "a"]);
    assert.deepEqual(
      dependencyCycle([link("a", "b"), link("b", "c"), link("c", "a")]),
      ["a", "b", "c", "a"],
    );
    // A loop off to the side of an acyclic branch is still a loop.
    assert.ok(dependencyCycle([link("x", "y"), link("a", "b"), link("b", "a")]));
  });

  it("leaves a loop waiting rather than looping itself", () => {
    // Which is exactly why admission refuses one: nothing downstream of this
    // pair will ever be released or terminated either.
    const decision = releasableRuns(
      [waiting("a"), waiting("b")],
      [link("a", "b"), link("b", "a")],
    );
    assert.deepEqual(decision, { release: [], block: [], notNeeded: [] });
  });

  /**
   * The other half of the same decision: which blocked runs a reopen wakes.
   *
   * `releasableRuns` writes its verdict once and `releasePass` never looks at a
   * `blocked` row again, so without this a chain dies permanently the first time
   * any link overruns its budget — which is a $35 limit on a four-block workflow,
   * i.e. routinely. Both ways of being wrong are silent: waking too little leaves
   * the tail of the chain stuck with a reason describing an ending that has since
   * been undone, and waking a run that already holds a checkout sends it back
   * through `admitWaiting` to be given a second one.
   */
  const sorted = (ids: string[]) => [...ids].sort();

  it("wakes the whole chain behind a reopened run, not just the next link", () => {
    // b was blocked by a; c was blocked by b in the same cascade. Reopening a
    // has to reach both, or every chain longer than two stays broken.
    assert.deepEqual(
      sorted(revivableDependents(["a"], ["b", "c"], [link("b", "a"), link("c", "b")])),
      ["b", "c"],
    );
  });

  it("wakes nothing that is not blocked", () => {
    // c is running, or completed, or anything else: only the ids the caller
    // offers as candidates are eligible, and the walk stops rather than
    // continuing through them.
    assert.deepEqual(
      revivableDependents(["a"], ["b"], [link("b", "a"), link("c", "b")]),
      ["b"],
    );
  });

  it("leaves a run that depends on something else entirely alone", () => {
    assert.deepEqual(revivableDependents(["a"], ["c"], [link("c", "x")]), []);
  });

  it("never wakes the run being reopened", () => {
    // It is mid-reopen and about to be queued; putting it back to `waiting`
    // would strand it behind its own edge.
    assert.deepEqual(revivableDependents(["a"], ["a", "b"], [link("b", "a")]), ["b"]);
  });

  it("terminates on a cycle among blocked rows", () => {
    // Admission refuses a loop, so this should be unreachable — but this walk
    // runs against whatever is in the table, and a hang here is a wedged reopen.
    assert.deepEqual(
      sorted(revivableDependents(["a"], ["b", "c"], [link("b", "a"), link("c", "b"), link("b", "c")])),
      ["b", "c"],
    );
  });

  it("wakes nothing when there is nothing blocked", () => {
    assert.deepEqual(revivableDependents(["a"], [], [link("b", "a")]), []);
  });
});

/**
 * Covers where a run works, on what branch, and measured from where.
 *
 * Three modes now, and the third is the reason this is a function rather than a
 * paragraph inside `planWorkspace`. Every way it can be wrong is silent and
 * lands on disk: a continuation resolved to a fresh branch starts the second
 * agent from the target with the first one's commits nowhere in sight, and a
 * continuation resolved to the predecessor's *tip* instead of the chain's base
 * makes `diff.ts`, `review.ts`, `emitHandoff` and the merge itself cover only
 * the last link — the earlier agents' work invisible in the review and missing
 * from the patch. Neither throws and both typecheck.
 */
describe("isolation for the three modes", () => {
  const probe = {
    mode: "worktree" as const,
    repoRoot: "/ws/repo",
    base: "head-now",
    baseBranch: "main",
  };

  /** The predecessor as it stands after its own run: branch, base, slot. */
  const predecessor = {
    runId: "bbbbbbbb",
    isolation: "worktree" as const,
    repoRoot: "/ws/repo",
    branch: "uf/repo-1-bbbbbbbb",
    base: "chain-base",
    baseBranch: "main",
    worktreePath: "/ws/.uf-worktrees/repo-1",
  };

  /** What the allocator saw with every slot spoken for. */
  const census = {
    ceiling: 64,
    heldByRuns: 25,
    dirty: 39,
    foreign: 0,
    store: "/ws/.uf-worktrees" as string | null,
  };

  const args = {
    runId: "aaaaaaaa-0000-0000-0000-000000000000",
    isolate: true,
    probe,
    continueFrom: null as typeof predecessor | null,
    inheritedSlot: null as string | null,
    freeSlot: "/ws/.uf-worktrees/repo-2" as string | null,
    slotCensus: null as typeof census | null,
  };

  it("cuts a fresh branch from the folder's HEAD when nothing is continued", () => {
    const plan = resolveIsolation(args);
    assert.equal(plan.mode, "worktree");
    assert.equal(plan.worktreePath, "/ws/.uf-worktrees/repo-2");
    assert.equal(plan.base, "head-now");
    assert.equal(plan.baseBranch, "main");
    // Named from the run's own id, which is what makes it a branch no other run
    // can ever mint and so a claim nothing has to reserve.
    assert.equal(plan.branch, "uf/repo-2-aaaaaaaa");
  });

  it("works in the folder when isolation is off, and says so", () => {
    const plan = resolveIsolation({ ...args, isolate: false });
    assert.equal(plan.mode, "none");
    assert.match(plan.reason ?? "", /turned off/);
  });

  it("takes the predecessor's branch and the chain's base, not its tip", () => {
    // The whole point. `worktree_base` is what every diff, every review and the
    // merge measure from, so anchoring on the predecessor's tip would show and
    // land only this link and drop every commit made before it.
    const plan = resolveIsolation({
      ...args,
      continueFrom: predecessor,
      inheritedSlot: predecessor.worktreePath,
      freeSlot: null,
    });
    assert.equal(plan.mode, "worktree");
    assert.equal(plan.branch, "uf/repo-1-bbbbbbbb");
    assert.equal(plan.base, "chain-base");
    // The land target is the chain's, never re-read off the folder's HEAD.
    assert.equal(plan.baseBranch, "main");
    assert.equal(plan.worktreePath, "/ws/.uf-worktrees/repo-1");
  });

  it("falls back to a fresh checkout when the predecessor's has been taken", () => {
    // What is claimed is the branch, not the slot — so a slot handed to an
    // unrelated run mid-chain costs a fresh checkout and nothing else.
    const plan = resolveIsolation({
      ...args,
      continueFrom: predecessor,
      inheritedSlot: null,
    });
    assert.equal(plan.worktreePath, "/ws/.uf-worktrees/repo-2");
    assert.equal(plan.branch, "uf/repo-1-bbbbbbbb");
    assert.equal(plan.base, "chain-base");
  });

  it("refuses rather than downgrading a continuation it cannot honour", () => {
    // The one asymmetry that matters. A run that merely asked for a checkout
    // still does the work it was given when it cannot have one, in the folder,
    // serialised — every case below returns `mode: "none"` with a reason. A
    // continuation degraded the same way would commit to a branch nobody asked
    // for, which is exactly what this mode exists to prevent, so each of these
    // is a sentence naming what is missing.
    const cases: Array<[string, Parameters<typeof resolveIsolation>[0], RegExp]> = [
      [
        "the predecessor never had a branch",
        { ...args, continueFrom: { ...predecessor, isolation: "none", branch: null } },
        /no branch of its own/,
      ],
      [
        "the predecessor never recorded where its branch started",
        { ...args, continueFrom: { ...predecessor, base: null } },
        /never recorded where the branch started/,
      ],
      [
        "this folder cannot have a checkout",
        {
          ...args,
          probe: { mode: "none", reason: "Repository uses submodules." },
          continueFrom: predecessor,
        },
        /Repository uses submodules/,
      ],
      [
        "the branch belongs to another repository",
        { ...args, continueFrom: { ...predecessor, repoRoot: "/ws/other" } },
        /cannot be carried between repositories/,
      ],
      [
        "no checkout is left to put it in",
        { ...args, continueFrom: predecessor, inheritedSlot: null, freeSlot: null },
        /uncommitted work/,
      ],
      [
        "isolation was turned off for the run doing the continuing",
        { ...args, isolate: false, continueFrom: predecessor },
        /without a checkout of its own/,
      ],
    ];

    for (const [what, input, expected] of cases) {
      assert.throws(() => resolveIsolation(input), expected, what);
    }
  });

  it("still downgrades an ordinary run where isolation is unavailable", () => {
    // The other side of that asymmetry, unchanged: isolation being *unavailable*
    // here — not a repository, a bare one, submodules — is a reason and not a
    // refusal, and the run does the work it was given, in the folder.
    const notARepo = { mode: "none" as const, reason: "Not a git repository." };
    assert.deepEqual(resolveIsolation({ ...args, probe: notARepo }), notARepo);
  });

  it("refuses an ordinary isolated run when the slots have run out", () => {
    // This used to be the other half of the test above, and it was the bug: a
    // run that asked for a checkout and could not have one was moved into the
    // operator's own checkout, on whatever branch that checkout was standing
    // on, under `acceptEdits` and without even the `git add`/`git commit` grant
    // `buildArgs` gives an isolated run — announced as a scheduling note. Slots
    // running out is isolation being *used up*, not unavailable, and the
    // downgrade is the exact outcome isolation exists to prevent.
    assert.throws(
      () => resolveIsolation({ ...args, freeSlot: null, slotCensus: census }),
      (err: Error) => {
        assert.match(err.message, /No checkout is left for \/ws\/repo/);
        // What was expected, and where to go and look.
        assert.match(err.message, /all 64 slots in \/ws\/\.uf-worktrees/);
        // What was seen. The old sentence asserted uncommitted work whatever it
        // had found, so a repository whose slots were simply all in use read as
        // one that needed cleaning up.
        assert.match(err.message, /25 held by runs in flight/);
        assert.match(err.message, /39 still holding uncommitted work/);
        return true;
      },
    );
  });

  it("names a symbolic link at a slot as its own cause, not as uncommitted work", () => {
    // `allocateSlotPath` skips a link and counts it apart, because the remedy is
    // deleting the link rather than committing anything, and folded into the
    // dirty count the sentence would send the operator to clean a checkout that
    // does not exist.
    assert.throws(
      () =>
        resolveIsolation({
          ...args,
          freeSlot: null,
          slotCensus: { ...census, dirty: 38, linked: 1 },
        }),
      (err: Error) => {
        assert.match(err.message, /38 still holding uncommitted work, 1 that is a symbolic link/);
        return true;
      },
    );
  });

  it("names the mount rather than the slots when the mount has gone", () => {
    // `worktreeStore` answering null is not exhaustion, and telling the
    // operator to go and clean up a directory that is not configured any more
    // sends them looking for something that does not exist.
    assert.throws(
      () =>
        resolveIsolation({
          ...args,
          freeSlot: null,
          slotCensus: { ceiling: 0, heldByRuns: 0, dirty: 0, foreign: 0, store: null },
        }),
      /workspace mount that would hold one is no longer configured/,
    );
  });
});

/**
 * Covers what makes a repository a superproject, and only that.
 *
 * The gate itself is right and stays: git warns against a second checkout of a
 * superproject, so a repository with submodules works in the folder. What this
 * pins is the *reading*, because getting it wrong is silent in both directions
 * and the greedy direction already happened — an unattended run's `git add -A`
 * committed an empty `.gitmodules`, an existence check read it as a
 * superproject, and every run on this repository for the next five days edited
 * the operator's own checkout on whatever branch it stood on. A folder run is a
 * legitimate degrade, so nothing threw and nothing looked wrong.
 */
describe("what counts as a repository with submodules", () => {
  it("reads an entry, not a file", () => {
    // The file that caused it, and the two shapes git itself writes.
    assert.equal(declaresSubmodule(""), false);
    assert.equal(declaresSubmodule("\n# left behind by a tidy-up\n\n"), false);
    assert.equal(
      declaresSubmodule('[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ../lib.git\n'),
      true,
    );
    // Section names are case-insensitive in git's config format, a header may
    // be indented, and a submodule section is rarely the first one.
    assert.equal(declaresSubmodule('[core]\n\tx = 1\n  [SUBMODULE "v"]\n\tpath = v\n'), true);
  });

  it("does not take the word from a value or a comment", () => {
    // A path or a comment mentioning submodules is not a declaration of one,
    // and treating it as one costs the repository its isolation permanently.
    assert.equal(declaresSubmodule("# no [submodule] sections here yet\n"), false);
    assert.equal(declaresSubmodule('[core]\n\tpath = vendor/submodule\n'), false);
  });
});

/**
 * Covers how a work cycle's own last turn ends the run.
 *
 * The regexes are not what earns this — a bare matcher would pin the language,
 * and the DONE one has gone untested since it was written. What earns it is the
 * **precedence**, which is a decision: a turn carrying both tokens is an agent
 * contradicting itself, and getting it backwards files a run that said it was
 * stuck as green `completed` — the exact defect the needs-review ending exists
 * to remove, throwing nothing and typechecking cleanly.
 *
 * The negative cases are the other half and they are the ones that will actually
 * be exercised: the first task to run through this feature is a task *about* it,
 * whose text carries the token in prose. Measured on this install, a task whose
 * text merely carried `DONE` ended its run in a single cycle 53% of the time
 * against 2 of 120 without it, so the two guards — a different spelling from the
 * stored status, and alone on its own line — are load-bearing rather than tidy.
 */
describe("what a work cycle's final text ends the run as", () => {
  it("reads each token when it is alone on its line", () => {
    assert.equal(cycleEnding("All done.\nDONE\n"), "done");
    assert.equal(cycleEnding("I cannot get past this.\nNEEDS_REVIEW\n"), "needs-review");
    // Leading whitespace is tolerated, as the DONE matcher has always been: an
    // agent that indents its last line has still reported the ending.
    assert.equal(cycleEnding("text\n   NEEDS_REVIEW   "), "needs-review");
    assert.equal(cycleEnding("nothing reported here"), null);
    assert.equal(cycleEnding(""), null);
  });

  it("lets the ending that asks for a person win over the one that does not", () => {
    // Both in one turn is an agent contradicting itself. `completed` is
    // ok-toned, green, and the one ending nobody re-reads; needs-review is
    // warn-toned, reopenable and asks for somebody — so the recoverable reading
    // is the safe one to err toward, in either order.
    assert.equal(cycleEnding("DONE\nNEEDS_REVIEW\n"), "needs-review");
    assert.equal(cycleEnding("NEEDS_REVIEW\nDONE\n"), "needs-review");
  });

  it("ignores the token mentioned rather than reported", () => {
    // The case that will bite first, because the first task to exercise this
    // feature is a task about this feature.
    assert.equal(cycleEnding("Reply with NEEDS_REVIEW to end the run."), null);
    assert.equal(cycleEnding("I added the NEEDS_REVIEW sentinel\nand tests."), null);
    assert.equal(cycleEnding("reply with exactly `NEEDS_REVIEW` on its own line"), null);
    assert.equal(cycleEnding("> NEEDS_REVIEW"), null);
    // The stored value is lowercase and hyphenated where the sentinel is
    // uppercase and underscored, so a task that quotes the *status* — which is
    // what a task about this app would do — cannot trip the matcher. This is
    // why the two spellings differ, and it should not be tidied away.
    assert.equal(cycleEnding("The run ended needs-review."), null);
    assert.equal(cycleEnding("needs-review\n"), null);
    // The same guard on the older token, which has never had one.
    assert.equal(cycleEnding("I am not DONE yet."), null);
  });
});

/**
 * Covers which prompt a cycle spawns with. Pure, and it earns a test because
 * every wrong branch is billed: the continuation prompt asks for DONE if the
 * work is finished, so sending it into a session that has just said DONE buys
 * an immediate second DONE, and sending the original task into a session that
 * is part-way through it repeats work already done.
 */
describe("prompt for the next work cycle", () => {
  const base = {
    sessionId: "sess-1" as string | null,
    followUp: null as string | null,
    justRetriggered: false,
    task: "TASK",
    isolationPreamble: null as string | null,
    priorCycles: 0,
    worktreeBranch: null as string | null,
    continuedFrom: null as {
      runId: string;
      branch: string;
      base: string | null;
    } | null,
    continuedWork: "READ-FIRST",
    priorReads: null as string | null,
    vaultPointer: null as string | null,
    projectNote: null as string | null,
    continuation: "CONTINUE",
    donePushback: "PUSHBACK",
    validation: null as string | null,
    secondGuess: null as string | null,
    backgroundNotice: null as string | null,
    // Off in the base so every case below reads as it did before the completion
    // notice existed; the cases that are *about* it turn it on by name.
    endsOnDone: false,
  };

  /**
   * Every prompt but the operator's own note carries the needs-review contract,
   * so the equalities below compose against it rather than dropping to a
   * substring match. Weaker assertions here would stop saying that the prompt is
   * *exactly* its part plus the notice, which is the only thing that catches a
   * second sentence being appended by accident.
   */
  const wall = (s: string) => `${s}\n\n${NEEDS_REVIEW_NOTICE}`;

  it("opens with the task when there is no session to resume", () => {
    assert.equal(nextPrompt({ ...base, sessionId: null }), wall("TASK"));
  });

  it("prepends the isolation preamble only on that opening turn", () => {
    const opened = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
    });
    // Composition rather than the literal: the shared-checkout notice sits
    // between the two and pinning its whole text here would make every wording
    // change a test edit. What matters is that the preamble still opens the
    // prompt and the task still closes it.
    assert.ok(opened.startsWith("PRE\n\n"));
    assert.ok(opened.endsWith(`\n\n${wall("TASK")}`));
    // Mid-conversation the agent is already in its worktree and has been told.
    assert.equal(
      nextPrompt({ ...base, isolationPreamble: "PRE" }),
      wall("CONTINUE"),
    );
  });

  it("warns an isolated run that the stash stack is shared, and only there", () => {
    // `refs/stash` is a common ref: a bare `git stash pop` in one worktree
    // applies and drops whatever a sibling run pushed. The preamble says the
    // checkout is the agent's own, which is exactly the belief that makes the
    // bare pop look safe, so the correction travels with it.
    const isolated = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
    });
    assert.match(isolated, /refs\/stash/);
    assert.match(isolated, /stash@\{n\}/);
    // The operator's checkout, which task prompts name the repository by, and
    // the prune its sandbox makes destructive: three local runs went into the
    // first, and one run's prune took two siblings' checkouts out of git.
    assert.match(isolated, /operator's own checkout/);
    assert.match(isolated, /`git worktree prune` is refused/);
    assert.ok(isolated.indexOf("refs/stash") < isolated.indexOf("operator's own checkout"));
    // No path: the task prompt is on a Claude cycle's argv, where any literal is
    // a pattern a sibling's `pgrep -f` can match.
    assert.doesNotMatch(isolated.slice(isolated.indexOf("operator's own checkout")), /\/workspace|\.uf-worktrees/);
    // A run in the operator's own checkout has no sibling worktree to collide
    // with, and gets neither the preamble nor this.
    assert.equal(nextPrompt({ ...base, sessionId: null }), wall("TASK"));
    // Not on a resumed cycle, for the preamble's reason: it is carried by the
    // opening turn of the conversation it is true of.
    assert.equal(
      nextPrompt({ ...base, isolationPreamble: "PRE" }),
      wall("CONTINUE"),
    );
  });

  it("continues an existing session rather than restating the task", () => {
    assert.equal(nextPrompt(base), wall("CONTINUE"));
  });

  it("pushes back instead of continuing after a DONE", () => {
    // The continuation prompt asks for DONE when the work is complete, so
    // replying to a DONE with it is a billed cycle that only says DONE again.
    assert.equal(nextPrompt({ ...base, justRetriggered: true }), wall("PUSHBACK"));
  });

  it("sends the operator's note as the whole turn", () => {
    // The one branch the needs-review contract is *not* appended to: this is the
    // operator's own words, which docs/runs.md promises are sent verbatim, and a
    // run whose operator wrote a note already has the person that contract
    // exists to reach. The next cycle restates it either way.
    assert.equal(nextPrompt({ ...base, followUp: "NOTE" }), "NOTE");
  });

  it("appends the note instead when the task has to start over", () => {
    // Without a session there is no conversation for a reply to land in, and a
    // note that only makes sense as one would read as the entire job.
    assert.equal(
      nextPrompt({ ...base, sessionId: null, followUp: "NOTE" }),
      wall("TASK\n\nNOTE"),
    );
    const isolated = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
      followUp: "NOTE",
    });
    assert.ok(isolated.startsWith("PRE\n\n"));
    assert.ok(isolated.endsWith(`\n\n${wall("TASK\n\nNOTE")}`));
  });

  it("says so when the task is being reopened on top of earlier work", () => {
    // The one case the run page reports as a restart. There is no conversation
    // to carry what the previous attempt did, and a bare task tells the agent
    // to do the work it is standing on — so the prompt has to name the state on
    // disk itself.
    const restarted = nextPrompt({ ...base, sessionId: null, priorCycles: 3 });
    assert.match(restarted, /^A previous attempt at this task already ran 3 work cycles/);
    assert.ok(restarted.endsWith(`\n\n${wall("TASK")}`));

    // An isolated run's earlier work is committed, and the branch is the only
    // place a fresh session can still read it.
    const isolated = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
      priorCycles: 1,
      worktreeBranch: "uf/thing",
    });
    assert.ok(isolated.startsWith("PRE\n\n"));
    assert.match(
      isolated,
      /A previous attempt at this task already ran 1 work cycle and committed its work to this branch \(uf\/thing\)/,
    );
    // The preamble and its shared-checkout notice come first — both are facts
    // about the machine, and the prior-work notice is a fact about this run.
    assert.ok(
      isolated.indexOf("refs/stash") < isolated.indexOf("A previous attempt"),
    );
    assert.ok(isolated.endsWith(`\n\n${wall("TASK")}`));
  });

  it("stays silent about earlier work when there is none, or a session holds it", () => {
    // A first cycle is not a restart …
    assert.equal(
      nextPrompt({ ...base, sessionId: null, priorCycles: 0 }),
      wall("TASK"),
    );
    // … and a run that can resume already has the whole conversation.
    assert.equal(
      nextPrompt({ ...base, priorCycles: 3, worktreeBranch: "uf/thing" }),
      wall("CONTINUE"),
    );
  });

  it("tells a run picking up another's branch whose work it is standing on", () => {
    // A different case from the restart above, and the difference decides what
    // the agent does: there the work is its own and "carry on from where you
    // stopped" is the instruction, here it is a separate agent's and the branch
    // is the only record of it. Handed the bare task instead, it does the first
    // thing the task says — which is work that is already committed under it.
    const continued = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
      continuedFrom: { runId: "bbbbbbbb", branch: "uf/thing", base: "abc123" },
    });
    assert.match(continued, /^PRE\n\n/);
    assert.match(continued, /uf\/thing/);
    assert.match(continued, /run bbbbbbbb/);
    // The range is the chain's base, which is the same range the run page's
    // diff and any review are measured over — so the agent, the reviewer and
    // the merge are all looking at one thing.
    assert.match(continued, /git log --oneline abc123\.\.HEAD/);
    // `--stat`, never the diff: what the opening turn reads is re-sent on every
    // turn after it, and the stat names the same files for a fraction of the
    // resident context. A bare `git diff` here cost tens of thousands of tokens
    // per continued run and nothing looked wrong, so the flag is pinned.
    assert.match(continued, /git diff --stat abc123\.\.\.HEAD/);
    assert.doesNotMatch(continued, /git diff abc123/);
    // The editable half is the guidance, and it comes last.
    assert.ok(continued.endsWith(wall("READ-FIRST\n\nTASK")));
  });

  it("keeps both notices, branch history before this run's own restart", () => {
    // Both are true of a continuing run that has already been charged for a
    // cycle, and the order is what makes them readable: read the other way the
    // agent meets "carry on from where you stopped" before it has been told the
    // work under it is not its own.
    const both = nextPrompt({
      ...base,
      sessionId: null,
      priorCycles: 2,
      worktreeBranch: "uf/thing",
      continuedFrom: { runId: "bbbbbbbb", branch: "uf/thing", base: "abc123" },
    });
    assert.ok(
      both.indexOf("run bbbbbbbb") <
        both.indexOf("A previous attempt at this task already ran 2 work cycles"),
    );
  });

  it("names what earlier runs read directly ahead of the task, and only in a new conversation", () => {
    // The slot is the measurement's: the last orientation before the task, after
    // this branch's history and this run's own restart, which are about work
    // that is already under the agent rather than about the repository.
    const block = priorReadsNotice([
      { path: "src/lib/orchestrator.ts", runs: 12 },
      { path: "CLAUDE.md", runs: 1 },
    ]);
    const opened = nextPrompt({
      ...base,
      sessionId: null,
      priorCycles: 2,
      worktreeBranch: "uf/thing",
      continuedFrom: { runId: "bbbbbbbb", branch: "uf/thing", base: "abc123" },
      priorReads: block,
    });
    assert.ok(opened.indexOf("A previous attempt") < opened.indexOf(block));
    assert.ok(opened.endsWith(wall(`${block}\n\nTASK`)));
    // A statement of fact, with what each path is worth, and never a reading
    // assignment: the gate CLAUDE.md asks for in the same message is declined
    // by 101 runs of 112.
    assert.match(block, /^The 2 files that earlier runs on this repository opened most/);
    assert.match(block, /not an instruction to read any of them/);
    assert.match(block, /\n {4}src\/lib\/orchestrator\.ts \(12 runs\)\n {4}CLAUDE\.md \(1 run\)$/);
    // The resumed conversation already holds it from the turn that opened it.
    assert.equal(nextPrompt({ ...base, priorReads: block }), wall("CONTINUE"));
  });

  it("names vault notes ahead of the prior-read block, and only in a new conversation", () => {
    // Ahead of it rather than after: the prior-read block's slot is the
    // treatment of an experiment in flight, and "directly ahead of the task"
    // has to stay true for it.
    const reads = priorReadsNotice([{ path: "src/lib/orchestrator.ts", runs: 12 }]);
    const notes = "VAULT-NOTES";
    const opened = nextPrompt({ ...base, sessionId: null, priorReads: reads, vaultPointer: notes });
    assert.ok(opened.endsWith(wall(`${notes}\n\n${reads}\n\nTASK`)));
    // Without the prior-read block it is the one directly ahead of the task.
    assert.ok(nextPrompt({ ...base, sessionId: null, vaultPointer: notes }).endsWith(wall(`${notes}\n\nTASK`)));
    assert.equal(nextPrompt({ ...base, vaultPointer: notes }), wall("CONTINUE"));
  });

  it("names the project note ahead of both pointer blocks, and only in a new conversation", () => {
    // Ahead of them because each experiment's treatment was measured in its
    // own slot nearer the task, and the note is about the repository rather
    // than the task.
    const reads = priorReadsNotice([{ path: "src/lib/orchestrator.ts", runs: 12 }]);
    const opened = nextPrompt({ ...base, sessionId: null, priorReads: reads, vaultPointer: "VAULT-NOTES", projectNote: "PROJECT" });
    assert.ok(opened.endsWith(wall(`PROJECT\n\nVAULT-NOTES\n\n${reads}\n\nTASK`)));
    assert.equal(nextPrompt({ ...base, projectNote: "PROJECT" }), wall("CONTINUE"));
  });

  it("says nothing about a continued branch once the session exists", () => {
    // The agent read it on the opening turn and the conversation still holds
    // what it found. Restating it is spend for no information, which is the
    // same reason the continuation prompt restates nothing.
    assert.equal(
      nextPrompt({
        ...base,
        continuedFrom: { runId: "bbbbbbbb", branch: "uf/thing", base: "abc123" },
      }),
      wall("CONTINUE"),
    );
  });

  /**
   * The one that decides whether a finished run can end itself.
   *
   * `reportedDone` matches `/^\s*DONE\s*$/m` against every cycle's final text,
   * cycle 1 included, but the token was named only by `continuationPrompt` —
   * which `nextPrompt` returns on the `sessionId !== null` branch and nowhere
   * else. So the terminus existed and the first cycle was never told it. Silent
   * in the expensive direction: nothing fails, the run simply buys a second
   * cycle to say one word into a re-sent conversation.
   */
  it("tells the opening cycle how the run ends", () => {
    const opened = nextPrompt({ ...base, sessionId: null, endsOnDone: true });
    assert.ok(opened.startsWith("TASK\n\n"));
    // The same bar the continuation prompt sets, in the same words: cycle 1 and
    // cycle 2 disagreeing about what "finished" means is the bug this closes.
    assert.match(opened, /exactly DONE on its own line/);
    // The escape clause. An instruction an agent cannot satisfy produces churn,
    // not silence — the reason `donePushbackPrompt` carries one too.
    assert.match(opened, /If work remains/);
  });

  it("promises nothing about DONE when DONE would not end the run", () => {
    // `maxIterations === 1` ends the run at the cap either way, so the sentence
    // buys nothing here — and it would still flip `reported_done`, which is the
    // one input to `reopenPrompt`'s pushback branch. `continueAfterDone` is the
    // other: that run is set to carry on past a DONE and `donePushbackPrompt`
    // says so, so promising the opposite on the opening turn is a contradiction
    // the agent meets again on every later cycle.
    assert.equal(
      nextPrompt({ ...base, sessionId: null, endsOnDone: false }),
      wall("TASK"),
    );
  });

  it("keeps the completion notice off a resumed cycle", () => {
    // `continuationPrompt` is already the whole turn there and already carries
    // the contract. Sending both would restate it at the top of a conversation
    // that is re-sent in full on every request.
    assert.equal(nextPrompt({ ...base, endsOnDone: true }), wall("CONTINUE"));
    assert.equal(
      nextPrompt({ ...base, justRetriggered: true, endsOnDone: true }),
      wall("PUSHBACK"),
    );
  });

  it("puts the completion notice after the task, never before it", () => {
    // It is a statement *about* the task above. Read first it is a preamble to
    // an instruction the agent has not seen, and it is also the last thing in
    // the opening context, which is where an instruction about when to stop
    // belongs.
    const opened = nextPrompt({
      ...base,
      sessionId: null,
      isolationPreamble: "PRE",
      followUp: "NOTE",
      endsOnDone: true,
    });
    assert.ok(opened.startsWith("PRE\n\n"));
    assert.ok(opened.indexOf("TASK") < opened.indexOf("exactly DONE"));
    assert.ok(opened.indexOf("NOTE") < opened.indexOf("exactly DONE"));
  });

  /**
   * The other half of the same contract, and the half that is easy to lose.
   *
   * `completed` was written both for a run that replied DONE and for one that
   * used up its cycle cap, so an agent that met a wall had no ending to ask for
   * and `COMPLETION_NOTICE` told it that stopping without DONE bought another
   * cycle. What these pin is that the sentence naming the other ending reaches
   * every cycle of every run — the gating is where this would silently be lost.
   */
  it("tells the opening cycle it may report that it is stuck", () => {
    const opened = nextPrompt({ ...base, sessionId: null, endsOnDone: true });
    assert.match(opened, /exactly NEEDS_REVIEW on its own line/);
    // The bar, not just the token. Without it the ending is a cheaper way out of
    // any large task than doing it.
    assert.match(opened, /only after you have actually tried and been stopped/);
    // Last, and after the completion notice: an instruction about when to stop
    // is a statement about the task above, and both endings read as one contract
    // only if they are adjacent.
    assert.ok(opened.indexOf("TASK") < opened.indexOf("exactly NEEDS_REVIEW"));
    assert.ok(
      opened.indexOf("exactly DONE") < opened.indexOf("exactly NEEDS_REVIEW"),
    );
  });

  it("carries it even where DONE would not end the run", () => {
    // The assertion that pins the ungating, and nothing else reports its loss.
    // `endsOnDone` is false for `maxIterations === 1` and for
    // `continueAfterDone`, because in both a DONE is a promise that would be
    // untrue — but reporting a wall always ends the run with the reason
    // recorded, so neither reason reaches this token. `maxIterations` defaults
    // to 1, so folding this under `endsOnDone` would withhold the new ending
    // from the majority of runs on a stock install: exactly the one-cycle runs
    // that are written green today.
    assert.match(
      nextPrompt({ ...base, sessionId: null, endsOnDone: false }),
      /exactly NEEDS_REVIEW on its own line/,
    );
  });

  it("restates it on the continuation and on the pushback, never on a note", () => {
    // On every cycle rather than on cycle 1 alone: `continuationPrompt` names
    // DONE on each resumed turn, so an agent on cycle 5 that has been re-told
    // about one ending four times and about the other once — on a turn that has
    // scrolled out of the conversation — has been told there is one ending.
    assert.match(nextPrompt(base), /exactly NEEDS_REVIEW on its own line/);
    assert.match(
      nextPrompt({ ...base, justRetriggered: true }),
      /exactly NEEDS_REVIEW on its own line/,
    );
    // And never on the operator's own words, which are promised verbatim.
    assert.equal(nextPrompt({ ...base, followUp: "NOTE" }), "NOTE");
  });

  /**
   * What a cycle is told when the one before it ended with background tasks
   * stopped. The failure on either side is silent: drop the note and the agent
   * resumes into a conversation that says its sub-agents are working and waits
   * on them (run 350ef202, $24.45); replace the continuation with it and the
   * operator's own editable text, which may be the only instruction a template
   * gave, is gone.
   */
  describe("when the previous cycle's background tasks were stopped", () => {
    const BG = "BACKGROUND";

    it("goes ahead of whichever reply the agent would have been sent", () => {
      assert.equal(
        nextPrompt({ ...base, backgroundNotice: BG }),
        wall(`${BG}\n\nCONTINUE`),
      );
      assert.equal(
        nextPrompt({ ...base, backgroundNotice: BG, justRetriggered: true }),
        wall(`${BG}\n\nPUSHBACK`),
      );
      assert.equal(
        nextPrompt({ ...base, backgroundNotice: BG, validation: "MISSING" }),
        wall(`${BG}\n\nMISSING`),
      );
    });

    it("adds nothing when there is nothing to say", () => {
      assert.equal(nextPrompt({ ...base, backgroundNotice: null }), wall("CONTINUE"));
      assert.equal(nextPrompt({ ...base, backgroundNotice: "" }), wall("CONTINUE"));
    });

    it("rides a fresh conversation after the task, where the agent has no memory of them", () => {
      assert.equal(
        nextPrompt({ ...base, sessionId: null, backgroundNotice: BG }),
        wall(`TASK\n\n${BG}`),
      );
    });

    it("leaves the operator's own note verbatim", () => {
      assert.equal(
        nextPrompt({ ...base, followUp: "NOTE", backgroundNotice: BG }),
        "NOTE",
      );
    });
  });

  /**
   * What a cycle Second Guessing bought is told.
   *
   * Pure and billed, and the ranking is the whole of it: three standing texts
   * want the same slot on a resumed cycle and each of the three wrong orders is
   * a cycle spent saying something other than what it was bought to say. A
   * continuation here asks an agent that has just reported completion to carry
   * on with the task; the second guess in the validator's place sends the run to
   * look for problems where a judge has already named one.
   */
  describe("when the boundary bought a second-guessing cycle", () => {
    const SG = "SECOND-GUESS";
    const BG = "BACKGROUND";

    it("is the whole of a resumed turn", () => {
      assert.equal(nextPrompt({ ...base, secondGuess: SG }), wall(SG));
      // And in place of the pushback a `DONE` would otherwise have earned: that
      // one says the run does *not* end on DONE, which is the opposite of what
      // this cycle is told.
      assert.equal(
        nextPrompt({ ...base, justRetriggered: true, secondGuess: SG }),
        wall(SG),
      );
    });

    it("sits below the operator's own note", () => {
      // The one promise `docs/runs.md` makes about a prompt: words a person
      // typed are sent verbatim, and nothing is lost that the agent cannot see —
      // the grant is on the run's log and the row.
      assert.equal(nextPrompt({ ...base, followUp: "NOTE", secondGuess: SG }), "NOTE");
    });

    it("sits below the validator's pushback", () => {
      // A verdict is a second party having found something missing; the second
      // guess is only this app deciding to have another look. Unreachable in the
      // loop — a held boundary never buys one — so the rank is pinned here
      // rather than left to follow from a control flow two files away.
      assert.equal(
        nextPrompt({ ...base, validation: "MISSING", secondGuess: SG }),
        wall("MISSING"),
      );
    });

    it("rides ahead of the stopped-tasks note, as every reply prompt does", () => {
      assert.equal(
        nextPrompt({ ...base, backgroundNotice: BG, secondGuess: SG }),
        wall(`${BG}\n\n${SG}`),
      );
    });

    it("follows the task on a fresh conversation, where the agent has no memory of it", () => {
      assert.equal(
        nextPrompt({ ...base, sessionId: null, secondGuess: SG }),
        wall(`TASK\n\n${SG}`),
      );
    });
  });
});

/**
 * Whether a run's `DONE` buys one more cycle to look its own work over.
 *
 * Pure, and every branch is a billing decision that fails silently in one
 * direction or the other: a second guess granted where it should not spends
 * money on a run that should have ended, and one refused is a feature that
 * quietly never fires, which is indistinguishable from a switch nobody turned
 * on. The skip cases are listed here rather than left to the loop's control
 * flow because three of them have *already returned* by the time the loop asks
 * — a stop, a needs-review — and a test that could only reach them through the
 * loop would not be able to say why the rung sits where it does.
 */
describe("whether a run gets its second-guessing cycle", () => {
  const settings = {
    secondGuessClaude: true,
    secondGuessCodex: true,
    secondGuessLocal: true,
  };
  const base = {
    // A row no door named a provider for, which is Claude, `selectCycleAdapter`'s
    // reading and the majority of runs on an install that predates the column.
    provider: null as RunProviderDTO | null,
    settings,
    reportedDone: true,
    needsReview: false,
    stoppedByOperator: false,
    heldBack: false,
    continueAfterDone: false,
    secondGuessUsed: false,
  };
  const asks = (override: Partial<typeof base>): boolean =>
    shouldSecondGuess({ ...base, ...override });

  it("fires on the boundary where DONE would end the run completed", () => {
    // No cycle-count input, and deliberately: the grant is what widens the cap
    // by one, so a one-cycle run — whose cap is already spent at the boundary
    // that grants this — is not refused by it. Whether such a run ever reaches
    // here is a different question and answered elsewhere: it is not told the
    // token, so a look is rare rather than impossible.
    assert.equal(asks({}), true);
  });

  it("does not fire when a verdict held the boundary open", () => {
    // A check on the task is a second party having read this run's work and
    // found something missing, and its prompt says what is missing. Buying a
    // second look on top spends a cycle finding it again.
    assert.equal(asks({ heldBack: true }), false);
  });

  it("does not fire when the run asked for a person", () => {
    // `needs-review`, and the shape that takes the same rung: a cycle that gave
    // its tasks back with no ending. Neither is a claim about work being
    // finished, so there is nothing to look back over.
    assert.equal(asks({ needsReview: true }), false);
    assert.equal(asks({ needsReview: true, reportedDone: true }), false);
  });

  it("does not fire when the operator stopped the run", () => {
    assert.equal(asks({ stoppedByOperator: true }), false);
  });

  it("does not fire on a cap ending with no DONE", () => {
    // The agent never claimed the work was finished, and `reportedDone` is the
    // only thing that says it did.
    assert.equal(asks({ reportedDone: false }), false);
  });

  it("does not fire when the run is set to carry on past a DONE", () => {
    // That policy already sends the agent back in with `donePushbackPrompt`,
    // which is the same instruction: re-read the task, run the tests, fix what
    // fails. Two extra cycles for one DONE is a second guess paid for twice.
    assert.equal(asks({ continueAfterDone: true }), false);
  });

  it("fires at most once per run", () => {
    // Read off `runs.second_guess`, and written before the cycle it pays for
    // opens, so a restart cannot grant it again. The second-guess cycle ends on
    // the same ladder as any other, so without this a run that says DONE twice
    // is given a third look.
    assert.equal(asks({ secondGuessUsed: true }), false);
  });

  it("does not fire when the run's provider has the switch off", () => {
    assert.equal(
      asks({ settings: { secondGuessClaude: false, secondGuessCodex: true, secondGuessLocal: true } }),
      false,
    );
    assert.equal(
      asks({
        provider: "codex",
        settings: { secondGuessClaude: true, secondGuessCodex: false, secondGuessLocal: true },
      }),
      false,
    );
    assert.equal(
      asks({
        provider: "local",
        settings: { secondGuessClaude: true, secondGuessCodex: true, secondGuessLocal: false },
      }),
      false,
    );
  });

  it("takes each provider's own switch, and reads a null as Claude", () => {
    assert.equal(secondGuessEnabledFor(null, settings), true);
    assert.equal(secondGuessEnabledFor("claude", settings), true);
    assert.equal(
      secondGuessEnabledFor("codex", { ...settings, secondGuessCodex: false }),
      false,
    );
    assert.equal(
      secondGuessEnabledFor("local", { ...settings, secondGuessLocal: false }),
      false,
    );
  });

  it("refuses a switch that is not a boolean", () => {
    // `continueAfterDone`'s rule, read per key: this blob is JSON in a settings
    // row and can be hand-edited, and a string "true" must not switch on a
    // thing that spends. The cast is the shape the wire can carry, which
    // `Settings` says it cannot.
    const offTheWire = {
      secondGuessClaude: "true" as unknown as boolean,
      secondGuessCodex: 1 as unknown as boolean,
      secondGuessLocal: null as unknown as boolean,
    };
    assert.equal(secondGuessEnabledFor(null, offTheWire), false);
    assert.equal(secondGuessEnabledFor("codex", offTheWire), false);
    assert.equal(secondGuessEnabledFor("local", offTheWire), false);
  });
});

/**
 * Whether a work cycle drops its `--resume` because the conversation it would
 * inherit is already large.
 *
 * Pure, billed, and silent in both directions, which is why it is separated
 * from the loop at all. A threshold that fires when it should not throws away a
 * conversation the run had paid for and makes the agent re-derive it; one that
 * never fires is indistinguishable from the setting being off, which is what
 * every install has. Neither shows up anywhere except on the bill.
 *
 * The three refusals are the part worth pinning. Two of them are about a cycle
 * whose prompt is a *reply* — the operator's own message, or the pushback for a
 * run that said DONE and is set to carry on — and `nextPrompt` sends neither
 * once there is no session, so restarting there would answer a reply with the
 * original task. The third is that no reading is not a small reading.
 */
describe("starting a work cycle fresh instead of resuming", () => {
  const base = {
    sessionId: "sess-1",
    contextTokens: 200_000,
    threshold: 150_000 as number | null,
    justRetriggered: false,
    followUp: null as string | null,
  };

  it("is off unless the operator set a threshold", () => {
    // Null is the shipped value and has to mean today's behaviour exactly: the
    // resume goes on every cycle, whatever the conversation has grown to.
    assert.equal(startsFresh({ ...base, threshold: null }), false);
    assert.equal(startsFresh({ ...base, threshold: null, contextTokens: 9_000_000 }), false);
  });

  it("fires at the threshold and not below it", () => {
    assert.equal(startsFresh(base), true);
    assert.equal(startsFresh({ ...base, contextTokens: 150_000 }), true);
    assert.equal(startsFresh({ ...base, contextTokens: 149_999 }), false);
  });

  it("does nothing when there is no session to drop", () => {
    // The opening cycle of a run, and the first cycle after a pick-up. Both are
    // already starting a conversation; there is nothing here to be an
    // optimisation of.
    assert.equal(startsFresh({ ...base, sessionId: null }), false);
  });

  it("treats no reading as no reading, never as a small one", () => {
    // A cycle that reported no usage — killed before its first turn, or a
    // provider refusal — measured nothing. Reading a zero as a small context
    // would keep the resume in place, which is the safe direction and the one
    // this pins.
    assert.equal(startsFresh({ ...base, contextTokens: 0 }), false);
    assert.equal(startsFresh({ ...base, contextTokens: -1 }), false);
  });

  it("never restarts a cycle whose prompt is a reply", () => {
    // `nextPrompt` sends the operator's note verbatim only while a session
    // exists, and sends the DONE pushback only there too. Dropping the session
    // under either would replace the reply with the original task — the
    // operator's message silently unanswered, or an agent told to carry on
    // being told instead to start.
    assert.equal(startsFresh({ ...base, followUp: "look at the migration too" }), false);
    assert.equal(startsFresh({ ...base, justRetriggered: true }), false);
  });
});

/**
 * Covers which prompt a reopened run opens with. Pure, billed, and silent when
 * wrong in the direction that matters: `donePushbackPrompt` states that the
 * agent reported the task complete and then forbids new work, so sending it to
 * a run that was cut off by its cycle cap spends a cycle telling it not to
 * finish the job the operator reopened it for. `completed` is written for both
 * endings, which is why the status alone cannot decide this.
 */
describe("prompt for a reopened run", () => {
  const base = {
    status: "completed" as const,
    reportedDone: true,
    sessionId: "sess-1" as string | null,
    note: "",
    donePushback: "PUSHBACK",
    restartKilled: false,
  };

  it("pushes back only on a run whose agent really said DONE", () => {
    assert.equal(reopenPrompt(base), "PUSHBACK");
  });

  it("continues a run that only used up its work cycles", () => {
    // The `completed` row `startRun` writes when `iterations >= maxIterations`:
    // same status, same session, and nothing said about the task being done.
    assert.equal(reopenPrompt({ ...base, reportedDone: false }), "");
    assert.notEqual(
      reopenPrompt({ ...base, reportedDone: false }),
      reopenPrompt(base),
    );
  });

  it("continues a run that was interrupted mid-task", () => {
    assert.equal(reopenPrompt({ ...base, status: "failed", reportedDone: false }), "");
    assert.equal(reopenPrompt({ ...base, status: "stopped", reportedDone: false }), "");
    // A DONE latched from an earlier segment does not survive the interruption
    // that ended this one: those runs stopped part-way and are continued.
    assert.equal(reopenPrompt({ ...base, status: "stopped" }), "");
  });

  it("sends the operator's note whatever the run did", () => {
    assert.equal(reopenPrompt({ ...base, note: "NOTE" }), "NOTE");
    assert.equal(
      reopenPrompt({ ...base, reportedDone: false, note: "NOTE" }),
      "NOTE",
    );
    assert.equal(
      reopenPrompt({ ...base, sessionId: null, note: "NOTE" }),
      "NOTE",
    );
  });

  it("drops the pushback when there is no session to push back into", () => {
    // The run restarts from its original task, and `nextPrompt` appends a note
    // to it rather than sending one alone.
    assert.equal(reopenPrompt({ ...base, sessionId: null }), "");
  });

  it("tells a restart-killed run that its last cycle was cut off", () => {
    // The empty branch used to catch this, so the run was handed
    // `continuationPrompt` — "Continue working on the task. If it is fully
    // complete and verified, reply with exactly DONE" — into a conversation
    // whose last event was a child dying mid-tool-call. The agent has no way to
    // know: from inside, a severed turn and a finished one look the same.
    const killed = reopenPrompt({
      ...base,
      status: "failed",
      reportedDone: false,
      restartKilled: true,
    });
    assert.match(killed, /server restarted/);
    assert.notEqual(killed, "");
  });

  it("puts the restart notice above the pushback, not below it", () => {
    // `reported_done` is whatever the *previous* cycle left on the row, and a
    // cycle killed mid-tool-call never reached the code that changes it. Read in
    // the other order, a run that said DONE two cycles ago, was reopened, worked
    // and was then killed would be told it had reported the task complete — and
    // then forbidden from starting anything new.
    const stale = reopenPrompt({
      ...base,
      status: "failed",
      reportedDone: true,
      restartKilled: true,
    });
    assert.match(stale, /server restarted/);
    assert.notEqual(stale, "PUSHBACK");
  });

  it("keeps the operator's own note above the restart notice", () => {
    // Somebody who typed a message while picking the run up knows what happened
    // to it, and their message is the one thing that outranks every branch here.
    assert.equal(
      reopenPrompt({ ...base, status: "failed", restartKilled: true, note: "NOTE" }),
      "NOTE",
    );
  });

  it("drops the restart notice when there is no session to continue", () => {
    // `nextPrompt` reopens with the task plus `priorWorkNotice`, which already
    // says work happened in this folder. A note about a severed conversation
    // would be describing one that no longer exists.
    assert.equal(
      reopenPrompt({
        ...base,
        status: "failed",
        reportedDone: false,
        restartKilled: true,
        sessionId: null,
      }),
      "",
    );
  });

  /**
   * The pick-up branch for a run that said it could not get past something.
   *
   * Doing nothing here would already have looked correct: the pushback tests
   * `completed`, which this row is not, so the run would fall through to the
   * plain continuation — "Continue working on the task. If it is fully complete
   * and verified, reply with exactly DONE" — into a conversation whose last turn
   * was the agent reporting a wall. That is the same shape as the defect
   * `RESTART_KILLED_NOTICE` was added to fix, on this same function, and it is
   * silent: the run works, spends, and reports the same wall again.
   */
  it("asks a needs-review run whether the wall is still there", () => {
    const picked = reopenPrompt({
      ...base,
      status: "needs-review",
      reportedDone: false,
    });
    assert.notEqual(picked, "");
    assert.match(picked, /check whether what stopped you is still there/);
    // The ordinary reason to reopen one of these with no note is that somebody
    // cleared it, so the alternative is a whole billed cycle finding out.
    assert.notEqual(picked, "PUSHBACK");
  });

  it("keeps the operator's note above it, and drops it with no session", () => {
    assert.equal(
      reopenPrompt({ ...base, status: "needs-review", note: "NOTE" }),
      "NOTE",
    );
    // Without a session `nextPrompt` restarts the original task with
    // `priorWorkNotice`, and a reply-shaped notice would be describing a
    // conversation that no longer exists — both neighbours are gated the same
    // way for the same reason.
    assert.equal(
      reopenPrompt({ ...base, status: "needs-review", sessionId: null }),
      "",
    );
  });

  it("never sends the DONE pushback to a run that said it was stuck", () => {
    // `reported_done` survives the ending it described, so a run that replied
    // DONE in an earlier segment, was reopened, worked and then reported a wall
    // has a stale 1 on its row unless the loop clears it. This is the branch
    // that would act on it: the status has to win.
    assert.notEqual(
      reopenPrompt({ ...base, status: "needs-review", reportedDone: true }),
      "PUSHBACK",
    );
    // The control, and half the test: an ordinary completed run that really did
    // reply DONE is still pushed back on.
    assert.equal(reopenPrompt(base), "PUSHBACK");
  });
});

/**
 * Covers which rows a restart cut off mid-cycle, which is the input the restart
 * branch above is only as good as.
 *
 * It read `failed` alone, and `failed` is what `reconcileOnBoot` writes. A
 * graceful shutdown — every `docker compose up --build` — ends each run it
 * interrupts `stopped` through `interruptOutcome`, so every run that deploy cut
 * off was picked up with the plain continuation or the DONE pushback. Widening
 * it to every `stopped` restart row is the other silent mistake: the shutdown
 * also closes runs caught in their pre-cycle scan, which had no cycle to cut.
 */
describe("which runs a restart cut off mid-cycle", () => {
  it("tells a run the shutdown found with a child in flight", () => {
    // What `shutdownRuns` leaves on a row whose cycle it killed: the loop's
    // post-cycle checkpoint applies the `shutdown` interrupt as `stopped`.
    const cut = { status: "stopped" as const, restart_closed: 1, restart_cut_cycle: 1 };
    assert.equal(cycleCutByRestart(cut), true);
    assert.match(
      reopenPrompt({
        status: cut.status,
        reportedDone: true,
        sessionId: "sess-1",
        note: "",
        donePushback: "PUSHBACK",
        restartKilled: cycleCutByRestart(cut),
      }),
      /server restarted/,
      "a run that said DONE before the kill must not be told it reported the task complete",
    );
  });

  it("does not tell a run the shutdown caught in its pre-cycle scan", () => {
    // Same status, same flag, same stop reason: only the in-flight record
    // separates it from the row above.
    assert.equal(
      cycleCutByRestart({ status: "stopped", restart_closed: 1, restart_cut_cycle: 0 }),
      false,
    );
  });

  it("still tells a run the boot failed", () => {
    // `reconcileOnBoot` does not write the in-flight flag, and a row written
    // before the column existed reads 0 in it, so `failed` has to carry this.
    assert.equal(
      cycleCutByRestart({ status: "failed", restart_closed: 1, restart_cut_cycle: 0 }),
      true,
    );
  });

  it("tells nothing to a run the restart did not close out", () => {
    // A `failed` run that crashed on its own is continued like any other, and
    // the in-flight flag says nothing about a run the restart is not holding.
    assert.equal(
      cycleCutByRestart({ status: "failed", restart_closed: 0, restart_cut_cycle: 0 }),
      false,
    );
    assert.equal(
      cycleCutByRestart({ status: "stopped", restart_closed: 0, restart_cut_cycle: 1 }),
      false,
    );
  });
});

/**
 * Covers how a provider refusal is classified and when a refused run tries
 * again. Both are pure, and both are the difference between a run that waits
 * out a full window and one that either dies at the wall or re-spawns into it.
 */

describe("usage-limit classification", () => {
  it("matches the wording the CLI renders", () => {
    assert.equal(isUsageLimit("You've hit your session limit"), true);
    assert.equal(isUsageLimit("You've hit your weekly limit · resets 3:45pm"), true);
    assert.equal(isUsageLimit("You've reached your Opus limit."), true);
    // Matched loosely rather than enumerated: the label is per model as well as
    // per window, so a list written today goes stale the next time one ships.
    assert.equal(isUsageLimit("You've hit your Fable 5 limit."), true);
  });

  it("leaves money limits to end the run", () => {
    // A spend cap or a credit balance does not refill on a schedule, so waiting
    // for one holds a folder for hours to reach the same answer.
    assert.equal(isUsageLimit("You've hit your usage credit limit"), false);
    assert.equal(isUsageLimit("You've hit your monthly spend limit."), false);
    assert.equal(isUsageLimit("You're out of usage credits."), false);
    assert.equal(isUsageLimit("Your org is out of usage credits"), false);
  });

  it("matches the wording in the CLI's own error taxonomy", () => {
    assert.equal(isUsageLimit("usage limit reached"), true);
    // The pipe-epoch form every community wrapper keys on is absent from the
    // shipped binary, but costs nothing to keep matching if it ever returns.
    assert.equal(isUsageLimit("Claude AI usage limit reached|1786400000"), true);
  });

  it("leaves other refusals to fail as themselves", () => {
    // A real record from this machine. It must report truthfully, not wait five
    // hours for an allowance that was never the problem.
    assert.equal(isUsageLimit("Not logged in · Please run /login"), false);
    assert.equal(isUsageLimit(""), false);
  });

  it("does not treat a transient failure as an exhausted allowance", () => {
    // Waiting hours for one of these turns a retryable blip into a stalled run.
    assert.equal(isUsageLimit("429 Too Many Requests"), false);
    assert.equal(isUsageLimit("API is overloaded, please retry"), false);
    assert.equal(isUsageLimit("rate limited"), false);
  });
});

/**
 * Covers which refusals are retried in place. It earns a test on the same
 * grounds as `isUsageLimit`, and the two failure modes point opposite ways: a
 * shape that stops being recognised ends a run — with a live session, a held
 * folder and an agent part-way through — for a fault that fixes itself, while
 * one recognised too broadly re-spawns three times into a wall that will refuse
 * every one of them.
 *
 * The five stream sentences are quoted from the shipped CLI, not invented.
 */
describe("transient API failure classification", () => {
  it("matches the CLI's own stream-truncation messages", () => {
    // The one from the issue, plus its four siblings in the same table.
    for (const text of [
      "API Error: Connection closed mid-response. The response above may be incomplete.",
      "API Error: Server error mid-response. The response above may be incomplete.",
      "API Error: Response stalled mid-stream. The response above may be incomplete.",
      "API Error: Response stalled while thinking, before producing a response. Try again.",
      "API Error: Connection closed while thinking, before producing a response. Try again.",
    ]) {
      assert.equal(isTransientApiError(text), true, text);
    }
  });

  it("matches the statuses and error types the provider documents as retryable", () => {
    assert.equal(isTransientApiError("API Error: 529 overloaded_error"), true);
    assert.equal(isTransientApiError("API Error: 500 Internal Server Error"), true);
    assert.equal(isTransientApiError("API Error: 503 Service Unavailable"), true);
    assert.equal(
      isTransientApiError('{"type":"error","error":{"type":"rate_limit_error"}}'),
      true,
    );
  });

  it("matches a connection that never reached a status", () => {
    assert.equal(isTransientApiError("Connection error."), true);
    assert.equal(isTransientApiError("Unable to connect to API"), true);
    assert.equal(isTransientApiError("read ECONNRESET"), true);
    assert.equal(isTransientApiError("TypeError: fetch failed"), true);
  });

  it("leaves permanent failures to end the run", () => {
    // Retrying any of these buys three more of the same answer.
    assert.equal(isTransientApiError("API Error: 401 Invalid API key · Please run /login"), false);
    assert.equal(isTransientApiError("Not logged in · Please run /login"), false);
    assert.equal(
      isTransientApiError("API Error: 400 duplicate tool_use ID in conversation history."),
      false,
    );
    assert.equal(isTransientApiError("Your credit balance is too low"), false);
    assert.equal(isTransientApiError(""), false);
  });

  it("does not read a bare number in ordinary text as a status", () => {
    // `apiError` can carry whatever the CLI summarised the cycle with.
    assert.equal(isTransientApiError("Wrote 500 lines to server.ts"), false);
    assert.equal(isTransientApiError("429 tests passed"), false);
  });

  it("is the second question asked, never the first", () => {
    // A wall can arrive as a 429, and backing off five seconds does not refill
    // an allowance — so the loop tests `isUsageLimit` first and this only ever
    // sees what that rejected. Both being true here is the reason for the order.
    const wall = "API Error: 429 You've hit your weekly limit";
    assert.equal(isUsageLimit(wall), true);
    assert.equal(isTransientApiError(wall), true);
  });

  it("retries a bounded number of times", () => {
    // The cap is what keeps a broken upstream from holding a folder forever;
    // `startRun` indexes a backoff entry per retry, so it must not be zero.
    assert.equal(MAX_TRANSIENT_RETRIES >= 1, true);
  });
});

/**
 * A rate limit is a transient failure, and it is not the same transient
 * failure.
 *
 * At one run a 429 is a burst and 5/20/60 seconds is generous. At twenty-five
 * concurrent runs against one account it is the provider describing this app's
 * own steady-state request rate — so it lasts as long as the fleet keeps
 * asking, the three fast retries become three twenty-five-wide waves into the
 * condition that caused it, and the whole fleet is `failed` inside ninety
 * seconds with every dependent chain `blocked` behind it.
 */
describe("rate limits, apart from the rest", () => {
  it("recognises the two shapes a rate limit arrives in", () => {
    assert.equal(isRateLimited("API Error: 429 Too Many Requests"), true);
    assert.equal(
      isRateLimited('{"type":"error","error":{"type":"rate_limit_error"}}'),
      true,
    );
    assert.equal(isRateLimited(""), false);
    assert.equal(isRateLimited("API Error: 529 overloaded_error"), false);
  });

  it("is a strict subset of the transient set, so it widens nothing", () => {
    // The classification was never what was wrong, and `isTransientApiError` is
    // pinned against sentences read out of the shipped binary. Everything this
    // matches was already retried; all this decides is which ladder and which
    // sentence. Anything it matched that the wider predicate did not would be a
    // new retry nobody argued for.
    for (const text of [
      "API Error: 429 Too Many Requests",
      '{"type":"error","error":{"type":"rate_limit_error"}}',
    ]) {
      assert.equal(isRateLimited(text) && isTransientApiError(text), true, text);
    }
  });

  it("is asked after the wall and before the general blip", () => {
    // A wall can arrive as a 429 and no backoff refills an allowance, so
    // `isUsageLimit` still wins. And the general predicate matches every 429
    // too, so asking it first would file every rate limit under the ladder
    // written for a dropped socket.
    assert.equal(refusalKind("API Error: 429 You've hit your weekly limit"), "allowance");
    assert.equal(refusalKind("API Error: 429 Too Many Requests"), "rate-limit");
    assert.equal(refusalKind("API Error: 503 Service Unavailable"), "transient");
  });

  it("outlasts more than the ninety seconds that killed the fleet", () => {
    // The acceptance test from the issue: a sustained rate limit must not end
    // every run inside two minutes. Measured at the floor of the spread, since
    // that is the shortest the ladder can ever be.
    const floor = Array.from({ length: MAX_RATE_LIMIT_RETRIES }, (_, attempt) =>
      transientBackoffMs({ attempt, kind: "rate-limit", random: () => 0 }),
    ).reduce((a, b) => a + b, 0);
    assert.equal(
      floor >= 10 * 60_000,
      true,
      `the rate-limit ladder tolerates only ${Math.round(floor / 1000)}s`,
    );

    // And the ladder written for a dropped socket is untouched: that fault
    // really does clear in seconds, and minutes of backoff for it would hold a
    // folder and a live session for nothing.
    const transientFloor = Array.from(
      { length: MAX_TRANSIENT_RETRIES },
      (_, attempt) =>
        transientBackoffMs({ attempt, kind: "transient", random: () => 0 }),
    ).reduce((a, b) => a + b, 0);
    assert.equal(transientFloor, 85_000);
  });

  it("ends a rate-limited run with a different sentence from a dead upstream", () => {
    // The operator's response is the opposite in the two cases — wait, versus
    // reduce how many runs share this account — so the two endings must not
    // collapse into one `cause`.
    assert.deepEqual(
      refusalDisposition({
        kind: "rate-limit",
        pauseCount: 0,
        transientRetries: MAX_RATE_LIMIT_RETRIES,
      }),
      { action: "fail", cause: "rate-limited" },
    );
    assert.deepEqual(
      refusalDisposition({
        kind: "transient",
        pauseCount: 0,
        transientRetries: MAX_TRANSIENT_RETRIES,
      }),
      { action: "fail", cause: "retries-spent" },
    );
  });

  /**
   * Codex's wall and Codex's content filter, which the Claude predicates
   * misread silently: the "purchase more credits" variant of the wall tripped
   * the spend-cap exclusion, so a Codex run at its usage limit would have
   * ended as failed instead of waiting, and a cyber-filter refusal ended with
   * "Claude Code refused the request" on a run Claude never saw. The wall
   * sentences are the four the pinned 0.153.4 prints, read out of the binary;
   * the cyber one is the measured refusal of run ccfcf641.
   */
  it("reads Codex's own wall and content refusal, for a Codex run only", () => {
    const walls = [
      "You've hit your usage limit.",
      "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:42 PM.",
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:42 PM.",
      "You've hit your usage limit. To get more access now, send a request to your admin or try again at 3:42 PM.",
    ];
    for (const wall of walls) {
      assert.equal(refusalKind(wall, "codex"), "allowance", wall);
    }
    // The Claude reading is unchanged: credits still mean a spend cap there.
    assert.notEqual(refusalKind(walls[2], null), "allowance");
    assert.notEqual(refusalKind(walls[2], "claude"), "allowance");

    const cyber =
      "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
    assert.equal(refusalKind(cyber, "codex"), "policy");
    assert.equal(refusalKind(cyber, null), "other");
    assert.deepEqual(
      refusalDisposition({ kind: "policy", pauseCount: 0, transientRetries: 0 }),
      { action: "fail", cause: "content-policy" },
    );

    const ended = refusalStopReason("content-policy", cyber, "codex");
    assert.match(ended, /^OpenAI's content filter refused this Codex run's request/);
    assert.match(ended, /Rephrase the brief/);
    assert.match(refusalStopReason("other", "boom", "codex"), /^Codex refused the request: boom$/);
    assert.match(refusalStopReason("other", "boom", null), /^Claude Code refused the request: boom$/);
    assert.match(refusalStopReason("pauses-spent", "boom", "codex"), /^Codex refused the work cycle/);
  });

  it("names the CLI that exited, and its own resume command, on a non-zero exit", () => {
    const thread = "0199abcd-0000-7000-8000-000000000000";

    const codexExit = exitStopReason("codex", 1, null);
    assert.equal(codexExit, "Codex exited with code 1.");

    // The resume failure used to say "Claude Code session" and send the
    // operator to `claude --resume` with a Codex thread id, which `claude` has
    // never heard of. `codex resume <id>` is the subcommand the pinned 0.153.4
    // lists for picking a recorded session back up by hand.
    const codexResume = exitStopReason("codex", 1, thread);
    assert.match(codexResume, /^Could not resume this run's Codex session \(exit 1\)\./);
    assert.ok(codexResume.endsWith(`codex resume ${thread}`), codexResume);
    assert.doesNotMatch(codexResume, /claude/i);
    assert.doesNotMatch(codexExit, /claude/i);

    // A local run is Pi's, and its hand command opens the local store; sent to
    // `claude --resume` it would open the operator's Claude sessions.
    assert.equal(exitStopReason("local", 2, null), "Pi exited with code 2.");
    const localResume = exitStopReason("local", 2, "sess-1");
    assert.match(localResume, /^Could not resume this run's Pi session \(exit 2\)\./);
    assert.match(localResume, /pi --session \S+\/sessions\/\*\/\*_sess-1\.jsonl$/);
    // The command quotes a path under this file's `tmp`, and an agent sandbox's
    // `$TMPDIR` is `/tmp/claude-<uid>`. Only that root is the environment's;
    // everything after it is the code's, a Pi store under `CLAUDE_HOME` included.
    assert.doesNotMatch(localResume.replaceAll(tmp, "<tmp>"), /claude/i);

    // The Claude sentences are unchanged, and neither is sent to the Codex CLI.
    for (const provider of ["claude", null] as const) {
      assert.equal(exitStopReason(provider, 2, null), "Claude Code exited with code 2.");
      assert.equal(
        exitStopReason(provider, 2, "sess-1"),
        "Could not resume this run's Claude Code session (exit 2). Its work is still on disk; pick it up by hand with: claude --resume sess-1",
      );
    }
  });

  it("names the CLI that reported a changed session id in the cycle's log line", () => {
    const resumed = "0199abcd-0000-7000-8000-000000000000";
    const reported = "0199abcd-0000-7000-8000-000000000001";

    // The callback is shared by both providers and a Codex cycle hands it the
    // thread id, so this sentence used to blame Claude Code for a Codex thread.
    const codex = changedSessionNotice("codex", resumed, reported);
    assert.equal(
      codex,
      `This work cycle asked to resume session ${resumed}, and Codex reported session ${reported}. Later cycles will continue ${reported}.`,
    );
    assert.doesNotMatch(codex, /Claude Code/);

    assert.match(changedSessionNotice("local", "sess-1", "sess-2"), /and Pi reported session sess-2/);
    for (const provider of ["claude", null] as const) {
      assert.equal(
        changedSessionNotice(provider, "sess-1", "sess-2"),
        "This work cycle asked to resume session sess-1, and Claude Code reported session sess-2. Later cycles will continue sess-2.",
      );
    }
  });

  it("gives each refusal cause its own instruction to the operator", () => {
    // The test above pins the two *causes* apart; this pins the two sentences
    // apart, which is the half an operator actually reads. `refusalStopReason`
    // is the only place a cause becomes copy, and until it was a `switch` its
    // last arm doubled as the fallback — so a cause added upstream would have
    // rendered as the generic sentence with nothing failing to say so.
    const sentences = (
      ["pauses-spent", "retries-spent", "rate-limited", "content-policy", "other"] as const
    ).map((cause) => refusalStopReason(cause, "API Error: overloaded_error"));

    // Every one names the underlying refusal, and no two read alike.
    for (const s of sentences) assert.match(s, /API Error: overloaded_error$/);
    assert.equal(new Set(sentences).size, sentences.length);

    const [pauses, retries, rateLimited, , other] = sentences;
    assert.match(pauses, new RegExp(`waited out ${MAX_PAUSES_PER_RUN} windows`));
    assert.match(
      retries,
      new RegExp(`transient API error on ${MAX_TRANSIENT_RETRIES + 1} attempts`),
    );
    // The one sentence that asks for a different action rather than for
    // patience: it must say to lower the cap, not to wait.
    assert.match(
      rateLimited,
      new RegExp(`rate limited on ${MAX_RATE_LIMIT_RETRIES + 1} attempts`),
    );
    assert.match(rateLimited, /lower the concurrent-run limit rather than waiting/);
    assert.doesNotMatch(other, /rate limited|transient|allowance/);
  });

  it("climbs its own ladder, not the other one", () => {
    for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES; attempt++) {
      assert.deepEqual(
        refusalDisposition({ kind: "rate-limit", pauseCount: 0, transientRetries: attempt }),
        { action: "retry", attempt, kind: "rate-limit" },
      );
    }
    assert.equal(maxRetriesFor("rate-limit"), MAX_RATE_LIMIT_RETRIES);
    assert.equal(maxRetriesFor("transient"), MAX_TRANSIENT_RETRIES);
  });
});

/**
 * The retry schedule, which was `TRANSIENT_BACKOFF_MS[transientRetries]`.
 *
 * A constant lookup on a per-run counter that starts at 0 for every run, so
 * twenty-five runs meeting one failure at one instant retried at exactly the
 * same three instants — each wave twenty-five simultaneous spawns, which is the
 * condition a rate limit is describing in the first place.
 */
describe("the retry backoff schedule", () => {
  const noJitter = () => 0;
  const allJitter = () => 1;

  for (const kind of ["transient", "rate-limit"] as const) {
    describe(kind, () => {
      it("grows, and keeps growing once the spread is on it", () => {
        for (let attempt = 1; attempt < maxRetriesFor(kind); attempt++) {
          const lower = transientBackoffMs({
            attempt: attempt - 1,
            kind,
            random: allJitter,
          });
          const upper = transientBackoffMs({ attempt, kind, random: noJitter });
          assert.equal(
            upper > lower,
            true,
            `rung ${attempt} at the bottom of its band (${upper}ms) must still ` +
              `exceed rung ${attempt - 1} at the top of its (${lower}ms) — the ` +
              "second failure in a row waiting longer is not a thing to be true " +
              "on average",
          );
        }
      });

      it("never comes back sooner than the rung it was written as", () => {
        // Jitter may only ever delay. The rung is what keeps a retry from
        // being a hot loop, and a spread that could shorten it would undo that
        // silently.
        for (let attempt = 0; attempt < maxRetriesFor(kind); attempt++) {
          const floor = transientBackoffMs({ attempt, kind, random: noJitter });
          for (const random of [noJitter, allJitter, () => 0.5]) {
            assert.equal(transientBackoffMs({ attempt, kind, random }) >= floor, true);
          }
        }
      });

      it("gives two runs at the same attempt two different delays", () => {
        // The regression, at its smallest: the same attempt index and two
        // randomness sources have to disagree, because the attempt index is
        // exactly what twenty-five runs share.
        assert.notEqual(
          transientBackoffMs({ attempt: 0, kind, random: () => 0.1 }),
          transientBackoffMs({ attempt: 0, kind, random: () => 0.9 }),
        );
      });

      it("spreads twenty-five runs meeting one failure at one instant", () => {
        // The same shape the parked fleet is pinned at, one path over: distinct
        // is not enough on its own, the band has to be wide enough that the
        // waves stop being waves.
        let state = 20250814;
        const random = () => {
          state = (state * 1_664_525 + 1_013_904_223) >>> 0;
          return state / 4_294_967_296;
        };
        const delays = Array.from({ length: 25 }, () =>
          transientBackoffMs({ attempt: 0, kind, random }),
        );
        assert.equal(new Set(delays).size >= 24, true);

        const base = transientBackoffMs({ attempt: 0, kind, random: noJitter });
        const spread = Math.max(...delays) - Math.min(...delays);
        assert.equal(
          spread >= base * 0.4,
          true,
          `twenty-five delays span ${spread}ms against a ${base}ms rung`,
        );
      });
    });
  }
});

/**
 * What the loop does about a refused work cycle.
 *
 * Pinned here rather than left inline for the reason `releasableRuns` and
 * `landRefusal` are: the decision is three-way, every wrong answer typechecks,
 * and each costs something different — a blip that ends a run holding a live
 * session, a wall re-spawned into, or a whole fleet ended for the one condition
 * that refills on its own.
 */
describe("what a refused work cycle does next", () => {
  it("names the wall before it names a blip", () => {
    // A wall can arrive as a 429, which `isTransientApiError` also matches. If
    // the order flipped, the run would back off five seconds into an allowance
    // no backoff refills.
    assert.equal(refusalKind("API Error: 429 You've hit your weekly limit"), "allowance");
    assert.equal(refusalKind("API Error: 529 overloaded_error"), "transient");
    assert.equal(refusalKind("API Error: 401 Invalid API key"), "other");
  });

  it("parks a wall whatever the enforcement mode is", () => {
    // The regression. This used to be gated on `enforcement === "live-resume"`,
    // and the default is `between-cycles` — in the run form, in
    // `normalizePolicy` and in `DEFAULT_CHAT_GUARDS` — so the ordinary run met
    // the shared account's wall and was written `failed`, terminally, with the
    // only way back an HTTP request a person makes. At twenty-five runs sharing
    // one allowance that is the steady state, not the exception.
    //
    // The mode is not an argument at all, which is the strongest form of the
    // fix: there is nothing here to gate on. Enforcement answers *when guards
    // are read*; a 5-hour window refilling on its own is a fact about the
    // provider.
    assert.deepEqual(
      refusalDisposition({ kind: "allowance", pauseCount: 0, transientRetries: 0 }),
      { action: "park" },
    );
  });

  it("still stops parking at the lifetime cap, and says it ran out of waits", () => {
    // `MAX_PAUSES_PER_RUN` survives the fix: a refusal is someone else's claim
    // about someone else's counter, and a misread one must not park for ever.
    for (let pauseCount = 0; pauseCount < MAX_PAUSES_PER_RUN; pauseCount++) {
      assert.deepEqual(
        refusalDisposition({ kind: "allowance", pauseCount, transientRetries: 0 }),
        { action: "park" },
        `pause ${pauseCount} is still within the cap`,
      );
    }
    assert.deepEqual(
      refusalDisposition({
        kind: "allowance",
        pauseCount: MAX_PAUSES_PER_RUN,
        transientRetries: 0,
      }),
      // Not "the allowance is gone" — by now it may well have refilled. What
      // ran out is how often one run may wait for it unattended, and the
      // operator's next move differs between the two.
      { action: "fail", cause: "pauses-spent" },
    );
  });

  it("retries a blip up to the ladder's length and then names the attempts", () => {
    for (let attempt = 0; attempt < MAX_TRANSIENT_RETRIES; attempt++) {
      assert.deepEqual(
        refusalDisposition({ kind: "transient", pauseCount: 0, transientRetries: attempt }),
        { action: "retry", attempt, kind: "transient" },
      );
    }
    assert.deepEqual(
      refusalDisposition({
        kind: "transient",
        pauseCount: 0,
        transientRetries: MAX_TRANSIENT_RETRIES,
      }),
      { action: "fail", cause: "retries-spent" },
    );
  });

  it("never parks or retries anything that is neither", () => {
    // A revoked key, a malformed request, an exhausted credit balance: three
    // more attempts buy three more of the same answer, and parking holds a
    // folder for hours to arrive at it.
    assert.deepEqual(
      refusalDisposition({ kind: "other", pauseCount: 0, transientRetries: 0 }),
      { action: "fail", cause: "other" },
    );
  });

  it("does not spend a run's waits on a blip, or its retries on a wall", () => {
    // The two counters are independent and count different things. A run that
    // has parked twice must still get its full retry ladder for a dropped
    // connection, and one that has retried twice must still be allowed to wait.
    assert.deepEqual(
      refusalDisposition({
        kind: "transient",
        pauseCount: MAX_PAUSES_PER_RUN,
        transientRetries: 0,
      }),
      { action: "retry", attempt: 0, kind: "transient" },
    );
    assert.deepEqual(
      refusalDisposition({
        kind: "allowance",
        pauseCount: 0,
        transientRetries: MAX_TRANSIENT_RETRIES,
      }),
      { action: "park" },
    );
  });
});

describe("refusal wake-up time", () => {
  const now = 1_700_000_000_000;
  const min = 5 * 60_000;
  const hour = 3_600_000;
  /**
   * The bottom of the spread, so every case below is about what it was about.
   *
   * The wait is jittered now — see the fleet cases at the end — and the jitter
   * is a parameter for exactly this: passed `() => 0` it contributes nothing,
   * so the ladder, the floor and the cap are still pinned at the same numbers
   * they were before the spread existed.
   */
  const noJitter = () => 0;
  /** The top of it. `Math.random` never returns 1, so this is the open bound. */
  const allJitter = () => 1;

  it("waits for the window when one is still open, plus the settling margin", () => {
    const at = refusalResumeAt({
      boundary: now + 2 * hour,
      pauseCount: 0,
      now,
      random: noJitter,
    });
    assert.equal(at > now + 2 * hour, true);
    assert.equal(at <= now + 2 * hour + 2 * 60_000, true);
  });

  it("backs off when the boundary it can see has already passed", () => {
    // The derived boundary is floored to the hour, so it can be up to an hour
    // early. Trusting it here would re-spawn straight back into the wall.
    const rung = (pauseCount: number, random: () => number) =>
      refusalResumeAt({ boundary: now - hour, pauseCount, now, random });
    const first = rung(0, noJitter);
    const second = rung(1, noJitter);
    const third = rung(2, noJitter);
    assert.equal(first > now + min, true);
    assert.equal(second > first, true);
    assert.equal(third > second, true);
    // Three waits have to cover the floor-to-hour error, or the feature never
    // reaches the reset it is waiting for.
    assert.equal(third - now >= hour, true);

    // And it still climbs once the spread is on it — the case that is not
    // implied by the three above, since a band wider than the gap to the next
    // rung would leave "the second failure in a row waits longer" true only on
    // average, which is not a thing to be true on average.
    assert.equal(rung(1, noJitter) > rung(0, allJitter), true);
    assert.equal(rung(2, noJitter) > rung(1, allJitter), true);
  });

  it("backs off identically when it can see no window at all", () => {
    assert.equal(
      refusalResumeAt({ boundary: null, pauseCount: 0, now, random: noJitter }),
      refusalResumeAt({
        boundary: now - hour,
        pauseCount: 0,
        now,
        random: noJitter,
      }),
    );
  });

  it("never re-spawns immediately, whatever the arithmetic says", () => {
    // A boundary one second out would otherwise mean a spawn per second. The
    // floor sits under the spread rather than over it, so the bottom of the
    // band is the case that has to hold.
    assert.equal(
      refusalResumeAt({
        boundary: now + 1_000,
        pauseCount: 0,
        now,
        random: noJitter,
      }) >= now + min,
      true,
    );
  });

  it("never holds a folder for longer than a window plus slack", () => {
    // Read at the top of the spread: the jitter is added after the cap, so
    // this is the assertion that says it is clamped again afterwards.
    const at = refusalResumeAt({
      boundary: now + 40 * hour,
      pauseCount: 0,
      now,
      random: allJitter,
    });
    assert.equal(at <= now + 6 * hour, true);
  });

  it("stops backing off once the cap is reached", () => {
    // Past the cap the run fails instead of parking, so the backoff table only
    // ever needs entries up to it.
    assert.equal(MAX_PAUSES_PER_RUN >= 1, true);
    const atCap = refusalResumeAt({
      boundary: null,
      pauseCount: MAX_PAUSES_PER_RUN,
      now,
      random: allJitter,
    });
    assert.equal(Number.isFinite(atCap), true);
    assert.equal(atCap <= now + 6 * hour, true);
  });

  /**
   * The fleet, which is where this stopped being right.
   *
   * Everything above is a statement about one run, and every input to it is
   * shared: the ladder is a module constant and the boundary comes from a
   * transcript scan that is *coalesced* across concurrent callers, so
   * twenty-five runs refused inside the same minute read one boundary and, with
   * no randomisation anywhere, computed one answer between them — reproduced by
   * the budgets sweep as literally one distinct `resume_at` across twenty-five
   * runs. They then woke in one sweep, spawned in one turn, met the same wall
   * and re-parked together, three times, at which point the cap ended the fleet.
   */
  describe("with a fleet sharing one wall", () => {
    /**
     * A fixed sequence, so the assertions below are decided by the arithmetic
     * rather than by which draws this run happened to get. Any generator would
     * do; this one is the smallest thing that is neither sorted nor repeating,
     * which is what a real `Math.random` has in common with it.
     */
    function lcg(seed: number): () => number {
      let state = seed >>> 0;
      return () => {
        state = (state * 1_664_525 + 1_013_904_223) >>> 0;
        return state / 4_294_967_296;
      };
    }

    /** Twenty-five runs refused in the same instant, a millisecond apart. */
    function fleet(boundary: number | null, pauseCount = 0): number[] {
      const random = lcg(20250814);
      return Array.from({ length: 25 }, (_, i) =>
        refusalResumeAt({ boundary, pauseCount, now: now + i, random }),
      );
    }

    it("does not wake twenty-five runs at one instant", () => {
      // The reproduction from the issue: one shared boundary, `now` values a
      // millisecond apart, and before the spread every one of these collapsed
      // to a single value because the boundary branch discards `now` entirely.
      const wakes = fleet(now + 2 * hour);
      const distinct = new Set(wakes).size;
      assert.equal(
        distinct >= 24,
        true,
        `twenty-five runs produced ${distinct} distinct wake times`,
      );

      // Distinct is not enough on its own — twenty-five instants a millisecond
      // apart are also distinct, and the sweeper looks once a minute, so they
      // would still be one tick and one `promoteQueued()`. What matters is the
      // width of the band.
      const spread = Math.max(...wakes) - Math.min(...wakes);
      assert.equal(
        spread >= 10 * 60_000,
        true,
        `the wake times span ${Math.round(spread / 60_000)} minutes`,
      );
    });

    it("spreads the backoff rungs too, not only the boundary", () => {
      // A refused run whose visible boundary has already passed falls through
      // to the ladder, which is a module constant — so this is the branch where
      // the herd is at its most exact. All three rungs are used, because the
      // second and third collisions are the ones that end the fleet.
      for (const pauseCount of [0, 1, 2]) {
        const wakes = fleet(now - hour, pauseCount);
        const spread = Math.max(...wakes) - Math.min(...wakes);
        assert.equal(
          spread >= 5 * 60_000,
          true,
          `rung ${pauseCount} spans only ${Math.round(spread / 60_000)} minutes`,
        );
      }
    });

    it("still refuses to wake any of them early, or to hold one past the cap", () => {
      // The spread is bounded on both sides by the rules that were already
      // here, so widening it can never buy a re-spawn straight into the wall
      // or a folder held for a day.
      // Each run's own `now` is a millisecond later than the last, and both
      // bounds are relative to it.
      fleet(now + 1_000).forEach((at, i) => {
        assert.equal(at >= now + i + min, true);
      });
      fleet(now + 40 * hour).forEach((at, i) => {
        assert.equal(at <= now + i + 6 * hour, true);
      });
    });
  });
});

/**
 * The credential block handed to a work cycle.
 *
 * It earns a test on the same grounds as the rest of this file: it is pure, and
 * every way it can be wrong is silent. Git ignores a `GIT_CONFIG_*` block whose
 * count and pairs disagree — no warning, no non-zero exit — so a mistake here
 * looks exactly like the unauthenticated container it exists to fix, and only
 * shows up as an agent that could not push, inside a tool call nothing here
 * reads. The empty case matters just as much: injecting a helper that answers
 * with an empty password turns "no credentials configured" into a rejected
 * login against whatever the agent was doing.
 */
describe("github credentials for a work cycle", () => {
  const token = "ghp_example";
  const env = githubEnv(token);

  it("hands nothing to the child when no token is configured", () => {
    assert.deepEqual(githubEnv(""), {});
  });

  it("sets both names the gh CLI and its ecosystem read", () => {
    assert.equal(env.GH_TOKEN, token);
    assert.equal(env.GITHUB_TOKEN, token);
  });

  it("numbers the git config block so git does not discard all of it", () => {
    const count = Number(env.GIT_CONFIG_COUNT);
    assert.equal(Number.isInteger(count) && count > 0, true);
    for (let i = 0; i < count; i += 1) {
      assert.equal(typeof env[`GIT_CONFIG_KEY_${i}`], "string");
      assert.equal(typeof env[`GIT_CONFIG_VALUE_${i}`], "string");
    }
    // A pair past the count is a pair git never reads.
    assert.equal(env[`GIT_CONFIG_KEY_${count}`], undefined);
  });

  it("resets the credential helper list before adding its own", () => {
    // A repository cloned on the host can name a helper this image does not
    // have; git consults them in order, so ours has to be the only one.
    const keys: string[] = [];
    const values: string[] = [];
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i += 1) {
      keys.push(env[`GIT_CONFIG_KEY_${i}`]);
      values.push(env[`GIT_CONFIG_VALUE_${i}`]);
    }
    const first = keys.indexOf("credential.https://github.com.helper");
    assert.notEqual(first, -1);
    assert.equal(values[first], "");
    assert.equal(values[first + 1]?.startsWith("!"), true);
    assert.equal(keys[first + 1], "credential.https://github.com.helper");
  });

  it("rewrites an ssh remote, which is the case that cannot be authenticated", () => {
    const rewrites = Object.entries(env)
      .filter(([k]) => k.startsWith("GIT_CONFIG_KEY_"))
      .filter(([, v]) => v === "url.https://github.com/.insteadOf")
      .map(([k]) => env[k.replace("KEY", "VALUE")]);
    assert.deepEqual(rewrites.sort(), ["git@github.com:", "ssh://git@github.com/"]);
  });

  it("keeps the token out of the git config it writes", () => {
    // `git config --list` is something an agent prints; the helper reads the
    // environment at call time so the value there is `$GH_TOKEN`, not the token.
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith("GIT_CONFIG_")) assert.equal(value.includes(token), false);
    }
  });
});

/**
 * The one `GIT_CONFIG_*` block a spawned agent may carry.
 *
 * It earns a test for `githubEnv`'s reason with a second failure stacked on it.
 * git reads exactly one block per environment — a count and pairs numbered from
 * zero — so two contributors spread into the same object do not merge: the
 * second overwrites the count and the low indices, and the first's remaining
 * pairs sit past the count where git never looks. Neither half says anything
 * when that happens. Losing the credential half is an agent that could not push,
 * inside a tool call nothing here reads; losing the excludes half is `git add
 * -A` dying on the sandbox's own character devices at the end of a cycle that
 * had work to commit.
 */
describe("the git environment a work cycle is spawned with", () => {
  const token = "ghp_example";
  const excludes = "/run/uf-git/sandbox-root-excludes";

  const pairsOf = (env: Record<string, string>): Array<[string, string]> => {
    const count = Number(env.GIT_CONFIG_COUNT ?? "0");
    assert.equal(Number.isInteger(count), true);
    // A pair past the count is a pair git never reads, so the block has to end
    // exactly where the count says it does.
    assert.equal(env[`GIT_CONFIG_KEY_${count}`], undefined);
    assert.equal(env[`GIT_CONFIG_VALUE_${count}`], undefined);
    return Array.from({ length: count }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
  };

  it("carries both contributors in one numbered block", () => {
    const pairs = pairsOf(agentGitEnv(token, excludes));

    assert.deepEqual(pairs, [
      ...pairsOf(githubEnv(token)),
      ["core.excludesFile", excludes],
    ]);
  });

  it("hands over the excludes file with no token to go with it", () => {
    const env = agentGitEnv("", excludes);

    assert.deepEqual(pairsOf(env), [["core.excludesFile", excludes]]);
    // Nothing about GitHub, and in particular no credential helper answering
    // with an empty password, which is a rejected login rather than no login.
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
  });

  it("hands over nothing at all when there is neither", () => {
    assert.deepEqual(agentGitEnv("", null), {});
  });

  it("is what `githubEnv` is, with nothing else in the block", () => {
    assert.deepEqual(agentGitEnv(token, null), githubEnv(token));
  });

  // `git gc` drops a sibling's registration once its admin index is three months
  // old, and from inside a cycle's sandbox every sibling looks deleted; the pair
  // is what turns that off, and nothing fails when it goes missing.
  it("turns off gc's worktree pruning on every cycle, with or without a token", () => {
    const prune: [string, string] = ["gc.worktreePruneExpire", "never"];
    assert.deepEqual(pairsOf(cycleGitEnv(token, excludes)), [prune, ...pairsOf(agentGitEnv(token, excludes))]);
    // An install with no token and an excludes file that failed to write had no
    // block at all before, and must still get this one.
    assert.deepEqual(pairsOf(cycleGitEnv("", null)), [prune]);
    assert.equal(cycleGitEnv("", null).GH_TOKEN, undefined);
  });
});

/**
 * Covers the argv an isolated run is spawned with, and the refusals it reports.
 *
 * Both earn a test on the same grounds as everything else here — pure, silent,
 * expensive — and both were written *after* the failure they describe. Four
 * runs finished `completed`, on their own branches, having been told to commit
 * as they went, with every `git add` and `git commit` refused by the permission
 * mode and the whole change left uncommitted in a worktree. Nothing failed;
 * `landState` simply read four branches with no commits on them. The argv is
 * what makes the preamble's instruction possible to obey, and the denial line
 * is what makes it visible when it is not.
 */
describe("buildArgs", () => {
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    maxRunCostUSD: null,
    maxRunCostFactor: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };

  /**
   * Everything the one `--allowedTools` flag names, and nothing after it.
   *
   * Written as "up to the next flag" rather than as a fixed slice because the
   * list is now two lists — the isolation grant and the search tools — and a
   * test that counted would pass while granting a command nobody meant to.
   */
  /** Spelled out rather than imported: the grant is the thing under test. */
  const ISOLATED_GIT_TOOLS_EXPECTED = ["Bash(git add:*)", "Bash(git commit:*)"];
  /** The same, for the search tools every cycle is offered. */
  const CYCLE_SEARCH_TOOLS_EXPECTED = ["Grep(./**)", "Glob(./**)"];
  /**
   * Every cycle's `--disallowedTools` with no stack and no vault. The prune's
   * last two spellings are what refuse `git -C <dir> worktree prune` and
   * `git --git-dir=… worktree prune`, which walked past the prefix rule on the
   * pinned CLI (measured, `isolation-and-landing-worktree-registry.md`).
   */
  const CYCLE_DENIALS_EXPECTED = [
    "Bash(pkill:*)",
    "Bash(killall:*)",
    "Bash(git worktree prune:*)",
    "Bash(git * worktree prune)",
    "Bash(git * worktree prune *)",
  ];

  const allowedToolValues = (args: string[]): string[] => {
    const at = args.indexOf("--allowedTools");
    if (at === -1) return [];
    const rest = args.slice(at + 1);
    const end = rest.findIndex((a) => a.startsWith("--"));
    return end === -1 ? rest : rest.slice(0, end);
  };

  it("grants an isolated run the two git commands it is told to use", () => {
    const args = buildArgs({ ...base, isolated: true });
    const at = args.indexOf("--allowedTools");
    assert.notEqual(at, -1, "an isolated run must be able to commit");
    assert.deepEqual(args.slice(at + 1, at + 3), [
      "Bash(git add:*)",
      "Bash(git commit:*)",
    ]);
    // One flag, both lists, and only one flag: a second `--allowedTools` is a
    // variadic option the CLI reads as a replacement, so the isolation grant
    // and the search tools have to travel together or one of them is lost.
    assert.deepEqual(allowedToolValues(args), [
      ...ISOLATED_GIT_TOOLS_EXPECTED,
      ...CYCLE_SEARCH_TOOLS_EXPECTED,
    ]);
    assert.equal(args.filter((a) => a === "--allowedTools").length, 1);
  });

  it("grants no command to a run working in the operator's own checkout", () => {
    // It is never told to commit, and auto-approving commits into the tree
    // somebody is working in is a decision nobody asked for. The flag itself is
    // now always there — the search tools are what make the CLI offer `Grep` and
    // `Glob` at all — so what this pins is that it names nothing that can run.
    const granted = allowedToolValues(buildArgs({ ...base, isolated: false }));
    assert.deepEqual(granted, [...CYCLE_SEARCH_TOOLS_EXPECTED]);
    assert.equal(
      granted.some((tool) => tool.startsWith("Bash(")),
      false,
      "a run in the operator's own checkout must be granted no command",
    );
  });

  it("names Grep and Glob for the checkout on every cycle, never bare", () => {
    // An allow rule with no path covers every path, and nothing about a cycle
    // that used one looks different. Measured on 2.1.319 through the run loop:
    // under `acceptEdits` a cycle was refused a `Read` beside the mount, and
    // its bare-granted `Grep` and `Glob` of that directory, of another
    // repository and of a sibling worktree returned their contents. Every
    // shape of cycle, because `--resume` restores no `--allowedTools` and the
    // stack grants share the flag.
    for (const opts of [
      { isolated: true },
      { isolated: false },
      { isolated: true, resumeSessionId: "sess-1" },
      { isolated: false, stackGrants: { allow: ["Bash(shellcheck:*)"], deny: [] } },
    ]) {
      const granted = allowedToolValues(buildArgs({ ...base, ...opts }));
      assert.deepEqual(
        granted.filter((tool) => /^(Grep|Glob)\b/.test(tool)),
        ["Grep(./**)", "Glob(./**)"],
        `${JSON.stringify(opts)}: a bare Grep or Glob grants a search of every path`,
      );
    }
  });

  /**
   * The stack grant, which is the one list on this flag whose entries an
   * operator wrote down in a file the image does not contain.
   *
   * Every way of getting this wrong is silent and one direction is expensive.
   * A grant that lands on `--disallowedTools` denies the tool the operator
   * installed; a denial that lands on `--allowedTools` **grants the one command
   * they wrote the stack to forbid**, and the evidence either way is a tool call
   * that behaved unexpectedly somewhere inside a work cycle. `23-` §9's whole
   * argument is that deny is the half measured to restrict anything, so the
   * half that must not be swapped is this one.
   */
  const disallowedToolValues = (args: string[]): string[] => {
    const at = args.indexOf("--disallowedTools");
    if (at === -1) return [];
    const rest = args.slice(at + 1);
    const end = rest.findIndex((a) => a.startsWith("--"));
    return end === -1 ? rest : rest.slice(0, end);
  };
  /** The overlay's working directories: where the vault and the scratch directory ride. */
  const workingDirsOf = (args: string[]): string[] =>
    JSON.parse(args[args.indexOf("--settings") + 1]).permissions?.additionalDirectories ?? [];

  it("puts a stack's grant on the allow flag and its denial on the deny flag", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      stackGrants: {
        allow: ["Bash(terraform:*)", "Bash(shellcheck:*)"],
        deny: ["Bash(terraform apply:*)"],
      },
    });
    // Between the isolation grant and the search tools, and one flag carrying
    // all three: a second `--allowedTools` is a replacement rather than an
    // addition, so a stack that got its own flag would take the git grant with
    // it and every isolated run would stop being able to commit.
    assert.deepEqual(allowedToolValues(args), [
      ...ISOLATED_GIT_TOOLS_EXPECTED,
      "Bash(terraform:*)",
      "Bash(shellcheck:*)",
      ...CYCLE_SEARCH_TOOLS_EXPECTED,
    ]);
    assert.equal(args.filter((a) => a === "--allowedTools").length, 1);

    // And the same rule on the other flag, where the thing that would be lost
    // is the process-kill denial — which is what stops an agent killing the
    // server supervising every run in flight.
    assert.deepEqual(disallowedToolValues(args), [
      "Bash(pkill:*)",
      "Bash(killall:*)",
      "Bash(git worktree prune:*)",
      "Bash(git * worktree prune)",
      "Bash(git * worktree prune *)",
      "Bash(terraform apply:*)",
    ]);
    assert.equal(args.filter((a) => a === "--disallowedTools").length, 1);
  });

  it("carries a stack's grant on a resumed cycle, not only the first", () => {
    // `--resume` restores no `--allowedTools`, the same trap `--plugin-dir`
    // carries below and with a sharper symptom: cycle two of a run would be
    // unable to invoke a tool cycle one used, and a permission refusal inside a
    // tool call reads as the model choosing not to do the thing.
    const args = buildArgs({
      ...base,
      isolated: false,
      resumeSessionId: "sess-1",
      stackGrants: { allow: ["Bash(shellcheck:*)"], deny: [] },
    });
    assert.deepEqual(allowedToolValues(args), ["Bash(shellcheck:*)", ...CYCLE_SEARCH_TOOLS_EXPECTED]);
  });

  it("grants a resumed cycle the stack a restart installed while the run waited", () => {
    // The run that asked for a stack comes back in a new process, as a resumed
    // cycle, and nothing about the wait carries the grant: it is derived from
    // the receipts by `stackGrants()` and spread by this function, so the test
    // is that composition rather than either half. `stackGrants` caches for the
    // life of the process, which is the life of the receipts, so the cache is
    // reset around the case the way a restart resets it.
    const cache = (globalThis as unknown as { __ufStackGrants: { value: unknown } })
      .__ufStackGrants;
    const receipts = fs.mkdtempSync(path.join(os.tmpdir(), "uf-grant-receipts-"));
    try {
      fs.writeFileSync(
        path.join(receipts, "rust.json"),
        JSON.stringify({
          name: "rust",
          digest: "0".repeat(64),
          status: "ok",
          bin: [
            { name: "cargo", path: "/var/lib/uf-stacks/bin/cargo" },
            { name: "rustc", path: "/var/lib/uf-stacks/bin/rustc" },
          ],
          deny: ["cargo publish"],
        }),
      );
      cache.value = null;
      const args = buildArgs({
        ...base,
        isolated: true,
        resumeSessionId: "sess-waited",
        stackGrants: stackGrants(receipts),
      });
      assert.equal(args[args.indexOf("--resume") + 1], "sess-waited");
      assert.deepEqual(allowedToolValues(args), [
        ...ISOLATED_GIT_TOOLS_EXPECTED,
        "Bash(cargo:*)",
        "Bash(rustc:*)",
        ...CYCLE_SEARCH_TOOLS_EXPECTED,
      ]);
      assert.ok(disallowedToolValues(args).includes("Bash(cargo publish:*)"));
    } finally {
      cache.value = null;
      fs.rmSync(receipts, { recursive: true, force: true });
    }
  });

  it("leaves the argv of an install with no stack exactly as it was", () => {
    // The rule every optional on this argv is held to. An empty grant is not a
    // grant of nothing that still moves a byte: `--append-system-prompt` and
    // everything after it is part of the cached prefix, and a prefix that
    // differs between two installs for a feature neither uses is a full-price
    // re-read of a context averaging 190,000 tokens.
    const without = buildArgs({ ...base, isolated: true });
    for (const grants of [null, { allow: [], deny: [] }]) {
      assert.deepEqual(buildArgs({ ...base, isolated: true, stackGrants: grants }), without);
    }
  });

  it("carries plugin directories on a resumed cycle, not only the first", () => {
    // The invariant this exists for: `--plugin-dir` is not restored by
    // `--resume`. A version of this that sent it on the opening cycle alone
    // would leave every later cycle of the same run without its plugins, and
    // the symptom is nothing — an agent missing a hook behaves exactly like one
    // that never had it, so no run fails and no page looks wrong.
    const args = buildArgs({
      ...base,
      isolated: false,
      resumeSessionId: "sess-1",
      pluginDirs: ["/workspace/orient"],
    });
    const at = args.indexOf("--plugin-dir");
    assert.notEqual(at, -1, "a resumed cycle must still be given its plugins");
    assert.equal(args[at + 1], "/workspace/orient");
    assert.ok(args.includes("--resume"));
  });

  it("sends every unconditional system-prompt notice under one flag", () => {
    // A second `--append-system-prompt` is a replacement rather than an
    // addition, exactly as a second `--allowedTools` is, so the notices have to
    // travel together. Losing one is silent in every direction: an agent that
    // never saw the process-safety half has not been told why `pkill` is
    // denied, one that never saw the delegation half simply costs more, and one
    // that never saw the rendering half goes looking for a browser that is
    // already installed and reads the refusal as "there is none", and one that
    // never saw the identity half signs its commits with the operator's own
    // address, which no part of this app would notice and a forge publishes.
    const args = buildArgs({ ...base, isolated: false });
    assert.equal(args.filter((a) => a === "--append-system-prompt").length, 1);
    const notice = args[args.indexOf("--append-system-prompt") + 1];
    assert.ok(notice.includes("pgrep -af"), "the process-safety notice is missing");
    assert.ok(notice.includes("sub-agent"), "the delegation notice is missing");
    assert.ok(notice.includes("playwright screenshot"), "the rendering notice is missing");
    assert.ok(notice.includes("GIT_AUTHOR_EMAIL"), "the commit-identity notice is missing");
    // The notice rides every run, not only the isolated ones it was written
    // for: a run in the operator's own checkout is the one whose commits land
    // where nobody reviews a branch first.
    const owned = buildArgs({ ...base, isolated: true });
    assert.ok(
      owned[owned.indexOf("--append-system-prompt") + 1].includes("GIT_AUTHOR_EMAIL"),
    );
  });

  it("adds the file price list to that same flag rather than a second one", () => {
    // The last notice is per-run and the trap is the same one `--allowedTools`
    // carries: a second `--append-system-prompt` is a replacement, so a version
    // of this that pushed its own flag would silently drop the process-safety
    // and delegation notices from every run that had a price list — which is
    // every run.
    const args = buildArgs({
      ...base,
      isolated: false,
      fileCostNotice: "src/lib/orchestrator.ts — 116k",
    });
    assert.equal(args.filter((a) => a === "--append-system-prompt").length, 1);
    const notice = args[args.indexOf("--append-system-prompt") + 1];
    assert.ok(notice.includes("pgrep -af"), "the process-safety notice is missing");
    assert.ok(notice.includes("sub-agent"), "the delegation notice is missing");
    assert.ok(notice.includes("playwright screenshot"), "the rendering notice is missing");
    assert.ok(notice.includes("GIT_AUTHOR_EMAIL"), "the commit-identity notice is missing");
    assert.ok(notice.includes("116k"), "the file price list is missing");
  });

  it("carries the file price list on a resumed cycle, not only the first", () => {
    // `--resume` restores no `--append-system-prompt`, exactly as it restores no
    // `--plugin-dir`, so a cycle that omitted this would stop being told what a
    // file costs and read from the outside like one that was never told. What is
    // passed is the run's stored copy: regenerating it here would change the
    // cached prefix mid-run, which costs far more than the notice saves and
    // makes no run look wrong while it happens.
    const stored = "src/lib/orchestrator.ts — 116k";
    const args = buildArgs({
      ...base,
      isolated: true,
      resumeSessionId: "sess-1",
      fileCostNotice: stored,
    });
    assert.ok(args.includes("--resume"));
    assert.ok(args[args.indexOf("--append-system-prompt") + 1].endsWith(stored));
  });

  it("leaves the prompt byte-identical when a run has no price list", () => {
    // Every run created before `runs.file_cost_notice` existed reads null here,
    // and so does any run whose folder could not be walked. The appended prompt
    // for those has to be the exact string this app sent before the feature —
    // trailing blank lines included — because a run mid-flight across a deploy
    // that gained one newline pays a cold prefix on its next cycle for a notice
    // it did not get.
    const without = buildArgs({ ...base, isolated: true });
    const at = without.indexOf("--append-system-prompt");
    for (const fileCostNotice of [undefined, null, "", "   \n  "]) {
      const args = buildArgs({ ...base, isolated: true, fileCostNotice });
      assert.equal(args[args.indexOf("--append-system-prompt") + 1], without[at + 1]);
    }
  });

  /**
   * The taskboard's whole presence on a cycle, and every failure it has is
   * silent in the same specific way: a child with no MCP server is a child with
   * no tools, which reads from the transcript exactly like a model that chose
   * not to call any. Nothing throws, nothing fails to typecheck, and the run
   * finishes looking normal — having closed no task and filed nothing.
   *
   * Three claims, and they fail apart. **The flag on a resumed cycle** is the one
   * the feature dies of quietly: `--resume` restores no MCP config, so the
   * version of this that passes it only on cycle one gives every run a board
   * that works once. **`--strict-mcp-config`'s absence** fails the other way and
   * is worse for being invisible from inside this app — strict here would strip
   * the operator's own MCP servers out of every run, which they would read as
   * their servers having broken rather than as this feature having landed. And
   * **the notice riding the same value the flag does** is what keeps a run from
   * being told to call tools it does not have, or from having them and never
   * opening them.
   */
  it("puts the taskboard on every cycle's argv, resumed cycles included", () => {
    const config = "/run/uf-mcp/run-1/config.json";
    for (const resumeSessionId of [null, "sess-1"]) {
      const args = buildArgs({
        ...base,
        isolated: false,
        resumeSessionId,
        taskboard: { mcpConfigPath: config },
      });
      const at = args.indexOf("--mcp-config");
      assert.notEqual(at, -1, `no board on a cycle with resume=${resumeSessionId}`);
      assert.equal(args[at + 1], config);
      assert.equal(
        args.filter((a) => a === "--mcp-config").length,
        1,
        "a second --mcp-config replaces the first rather than adding to it",
      );
    }
  });

  it("never makes a run's MCP config strict", () => {
    // The one flag not to copy from `chat.ts`. A chat's tool surface is closed
    // by design; a run's is not, and the operator's own servers live in the
    // `~/.claude` this app mounts. Pinned as an assertion rather than left to a
    // comment because the two argv builders read alike and this is the line
    // between them.
    const args = buildArgs({
      ...base,
        isolated: false,
      taskboard: { mcpConfigPath: "/run/uf-mcp/run-1/config.json" },
    });
    assert.equal(
      args.includes("--strict-mcp-config"),
      false,
      "strict would silently strip every MCP server the operator configured",
    );
  });

  it("tells a run about the board exactly when it can reach it", () => {
    const noticeOf = (args: string[]) =>
      args[args.indexOf("--append-system-prompt") + 1];

    const withBoard = noticeOf(
      buildArgs({ ...base, isolated: false, taskboard: { mcpConfigPath: "/run/uf-mcp/c.json" } }),
    );
    assert.ok(
      withBoard.includes("list_my_tasks") &&
        withBoard.includes("complete_task") &&
        withBoard.includes("create_task"),
      "a run with the tools must be told they exist, or it never opens them",
    );

    // The other direction, and the byte-identical rule the price list already
    // has: a run without the board gets the exact prompt this app sent before
    // the feature existed, or every run on an install with the setting off pays
    // a cold prefix for a notice it did not get.
    const without = buildArgs({ ...base, isolated: false });
    for (const taskboard of [undefined, null]) {
      assert.equal(
        noticeOf(buildArgs({ ...base, isolated: false, taskboard })),
        noticeOf(without),
      );
    }
    assert.equal(
      noticeOf(without).includes("list_my_tasks"),
      false,
      "a run with no board must not be told to call tools it does not have",
    );
  });

  it("hands the vault skill to the child, alongside the enabled plugins", () => {
    // The whole feature reduced to one claim: the switch being on has to put
    // the generated skill directory on the argv of the process that is spawned.
    // Nothing downstream would report it missing — a run handed no skill
    // answers from its own knowledge and reads, from the outside, exactly like
    // one that consulted the vault and agreed with itself.
    const args = buildArgs({
      ...base,
      isolated: false,
      pluginDirs: ["/workspace/orient"],
      vaultSkill: { pluginDir: "/run/uf-skills/uf-usagefoundry-skills", vaultPath: "/vault" },
    });
    const dirs = args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : []));
    assert.deepEqual(dirs, ["/workspace/orient", "/run/uf-skills/uf-usagefoundry-skills"]);
    // Without this the skill names a path the run may not read: an isolated run
    // gets its own checkout and nothing else, so the failure would arrive as a
    // permission error in the middle of an answer rather than at the door.
    assert.deepEqual(
      workingDirsOf(args),
      ["/vault"],
      "the vault must be readable by the run it was named to",
    );
  });

  it("carries the vault skill on a resumed cycle, not only the first", () => {
    // `--plugin-dir` is not restored by `--resume`, and neither is `--settings`.
    // A version of this that delivered the skill on the opening cycle alone
    // would leave cycle 2 onward with a vault it can neither find nor read,
    // silently.
    const args = buildArgs({
      ...base,
      isolated: true,
      resumeSessionId: "sess-1",
      vaultSkill: { pluginDir: "/run/uf-skills/uf-usagefoundry-skills", vaultPath: "/vault" },
    });
    assert.equal(args[args.indexOf("--plugin-dir") + 1], "/run/uf-skills/uf-usagefoundry-skills");
    assert.deepEqual(workingDirsOf(args), ["/vault"]);
    assert.ok(args.includes("--resume"));
  });

  it("names no vault flags when the skill is switched off", () => {
    for (const vaultSkill of [undefined, null]) {
      const args = buildArgs({ ...base, isolated: false, vaultSkill });
      assert.equal(args.includes("--add-dir"), false);
      assert.deepEqual(workingDirsOf(args), []);
      assert.equal(args.includes("--plugin-dir"), false);
      // And no deny for a vault it was never offered: the argv it had before.
      assert.deepEqual(disallowedToolValues(args), [...CYCLE_DENIALS_EXPECTED]);
    }
  });

  it("takes the vault's write grant back from a run that is not working on it", () => {
    // The working-directory entry is what makes the vault readable and it
    // grants write as well, as `--add-dir` did; measured on 2.1.310, a run with
    // only that flag created and edited notes through `Write` and `Edit`. Each of the two denies closes only its own
    // half — the `Edit` rule the file tools, the overlay's `denyWrite` the
    // `Bash` mount — so losing either one is a reader that can write again,
    // and nothing would say so. On a resumed cycle too: `--resume` restores
    // neither flag.
    const vaultPath = "/workspace/notes/Knowledge Vault";
    for (const resumeSessionId of [null, "sess-1"]) {
      const args = buildArgs({
        ...base,
        isolated: true,
        resumeSessionId,
        vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath },
        writableRoots: ["/w/repo", "/w/repo/.git"],
      });
      assert.deepEqual(workingDirsOf(args), [vaultPath], "still readable");
      assert.equal(disallowedToolValues(args).at(-1), "Edit(//workspace/notes/Knowledge Vault/**)");
      assert.equal(args.filter((a) => a === "--disallowedTools").length, 1);
      const overlay = JSON.parse(args[args.indexOf("--settings") + 1]);
      assert.deepEqual(overlay.sandbox.filesystem, {
        allowWrite: ["/w/repo", "/w/repo/.git"],
        denyWrite: [vaultPath],
      });
    }
  });

  it("still denies the file tools where no sandbox confines Bash", () => {
    // No write set is an install with no managed sandbox. The `denyWrite`
    // needs one to ride on, so it goes; the `Edit` rule does not need one and
    // must not go with it.
    const args = buildArgs({
      ...base,
      isolated: false,
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/vault" },
      writableRoots: null,
    });
    assert.equal(disallowedToolValues(args).at(-1), "Edit(//vault/**)");
    // The overlay has nothing to hang `denyWrite` on without a write set; what
    // it carries is the `apiKeyHelper` pin, which does not depend on one.
    const overlay = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.equal("sandbox" in overlay, false);
  });

  it("leaves the vault writable to a run whose workspace it is", () => {
    // The vault's own runs and Dreaming's writer: a deny here would take away
    // the directory they were started to write, and a night of Dreaming would
    // record nothing and report a tool error nobody reads.
    const args = buildArgs({
      ...base,
      isolated: true,
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/vault", writable: true },
      writableRoots: ["/vault/.uf-worktrees/vault-1", "/vault/.git"],
    });
    assert.deepEqual(workingDirsOf(args), ["/vault"]);
    assert.deepEqual(disallowedToolValues(args), [...CYCLE_DENIALS_EXPECTED]);
    const overlay = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.deepEqual(overlay.sandbox.filesystem, {
      allowWrite: ["/vault/.uf-worktrees/vault-1", "/vault/.git"],
    });
  });

  it("never hands the vault over as --add-dir, which loads its .claude/", () => {
    // Both spellings make the vault a working directory, but measured on
    // 2.1.319 `--add-dir` also offered a skill and an agent planted in the
    // vault's `.claude/` to a reader's first request, and the overlay's
    // `additionalDirectories` offered neither. Vault writers can commit those
    // files, so reverting this is one write into the vault becoming a skill in
    // every reader's context — and every reader would still read and search
    // exactly as before, which is why nothing else would notice. Readers and
    // writers alike, first cycle and resumed, sandbox or none.
    for (const writable of [false, true]) {
      for (const resumeSessionId of [null, "sess-1"]) {
        for (const writableRoots of [null, ["/w/repo", "/w/repo/.git"]]) {
          const args = buildArgs({
            ...base,
            isolated: true,
            resumeSessionId,
            writableRoots,
            scratchDir: "/tmp/claude-1000",
            vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/vault", writable },
          });
          assert.equal(args.includes("--add-dir"), false, `writable=${writable} resumed=${resumeSessionId !== null}`);
          assert.deepEqual(workingDirsOf(args), ["/tmp/claude-1000", "/vault"]);
          assert.equal(args.filter((a) => a === "--settings").length, 1, "a second --settings drops the first");
        }
      }
    }
  });

  it("keeps every CLAUDE.md inside the vault out of a reader, and only a reader", () => {
    // Measured on 2.1.319: a reader whose folder contains the vault was shown
    // the vault's root, nested and local CLAUDE.md and its `.claude/rules/` on
    // its first read of a note, and with this entry none of them, while its
    // own and the user CLAUDE.md still loaded. Vault writers can commit those
    // files, so losing the entry is one vault write becoming standing
    // instructions in such a reader, and every read would still answer. A
    // writer keeps them: they are its own project's. On a resumed cycle and on
    // an install with no write set too, since the entry rides neither.
    const vaultPath = "/workspace/notes/Knowledge Vault";
    for (const resumeSessionId of [null, "sess-1"]) {
      for (const writableRoots of [null, ["/workspace/notes", "/workspace/notes/.git"]]) {
        const overlayOf = (writable: boolean) => {
          const args = buildArgs({
            ...base,
            isolated: false,
            resumeSessionId,
            writableRoots,
            vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath, writable },
          });
          return JSON.parse(args[args.indexOf("--settings") + 1]);
        };
        assert.deepEqual(overlayOf(false).claudeMdExcludes, ["/workspace/notes/Knowledge Vault/**"]);
        assert.equal("claudeMdExcludes" in overlayOf(true), false, "a writer's own CLAUDE.md must load");
      }
    }
    const withoutSkill = buildArgs({ ...base, isolated: false });
    const plainOverlay = JSON.parse(withoutSkill[withoutSkill.indexOf("--settings") + 1]);
    assert.equal("claudeMdExcludes" in plainOverlay, false, "an argv without the skill keeps its bytes");
  });

  it("spells the vault's CLAUDE.md exclusion so the CLI matches it literally", () => {
    // The value is a picomatch glob. Measured on 2.1.319: with `(`, `)`, `+`,
    // `@` or `|` in the path written as is, or escaped with a backslash, the
    // entry matched nothing and the vault's CLAUDE.md loaded as if it were not
    // there; a one-character class for each matched. A space, `$`, `^`, `.`, a
    // backslash and the rest were matched as written, and `[^]` would negate.
    const excludeFor = (vaultPath: string) => {
      const args = buildArgs({
        ...base,
        isolated: false,
        vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath },
      });
      return JSON.parse(args[args.indexOf("--settings") + 1]).claudeMdExcludes;
    };
    assert.deepEqual(excludeFor("/w/Knowledge Vault (2024)"), ["/w/Knowledge Vault [(]2024[)]/**"]);
    assert.deepEqual(excludeFor("/w/Vault+(x)"), ["/w/Vault[+][(]x[)]/**"]);
    assert.deepEqual(excludeFor("/w/Vault@(y) a|b"), ["/w/Vault[@][(]y[)] a[|]b/**"]);
    assert.deepEqual(excludeFor("/w/V$^.x%,;=&'~#"), ["/w/V$^.x%,;=&'~#/**"]);
  });

  it("reads an isolated run's project config from its own worktree, on every cycle", () => {
    // Measured on 2.1.319: without the flag a linked worktree was offered its
    // main checkout's untracked skills, agents and commands wherever it had no
    // directory of that name, and the main checkout's `settings.local.json`
    // outranked its own and ran a `SessionStart` hook in the run. With the flag
    // none of that reached it and its own committed `.claude/` still did.
    // `--resume` restores no flag, so a cycle that dropped it would reopen the
    // door mid-run.
    for (const resumeSessionId of [null, "sess-1"]) {
      const args = buildArgs({ ...base, isolated: true, resumeSessionId, workDir: "/w/.uf-worktrees/repo-1" });
      assert.equal(args.filter((a) => a === "--project-config-root").length, 1);
      assert.equal(args[args.indexOf("--project-config-root") + 1], "/w/.uf-worktrees/repo-1");
    }
    // A run in the operator's own checkout or a plain folder has no main
    // checkout to fall back to, and the flag left a plain folder's ancestors
    // exactly as they were (measured): its argv keeps its bytes.
    assert.equal(buildArgs({ ...base, isolated: false, workDir: "/w/repo" }).includes("--project-config-root"), false);
    // No path, no flag: the CLI refuses a relative or missing one at the spawn.
    assert.equal(buildArgs({ ...base, isolated: true }).includes("--project-config-root"), false);
  });

  it("names no plugin flag when none are enabled", () => {
    // A bare `--plugin-dir` would swallow the following flag as its value.
    assert.equal(buildArgs({ ...base, isolated: false }).includes("--plugin-dir"), false);
    assert.equal(
      buildArgs({ ...base, isolated: false, pluginDirs: [] }).includes("--plugin-dir"),
      false,
    );
  });

  it("hands the read guard over on the same flag, on a resumed cycle too", () => {
    // Two invariants in one call, both silent. The guard is a hook plugin, so it
    // has to join the `--plugin-dir` list rather than acquire a flag of its own
    // — and `--resume` restores none of them, so a version that sent it on the
    // opening cycle alone would leave every later cycle reading as much as it
    // liked, which is exactly what the switch being off looks like.
    const args = buildArgs({
      ...base,
      isolated: false,
      resumeSessionId: "sess-1",
      pluginDirs: ["/workspace/orient"],
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/vault" },
      readGuardDir: "/run/uf-read-guard/uf-usagefoundry-read-guard",
    });
    const dirs = args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : []));
    assert.deepEqual(dirs, [
      "/workspace/orient",
      "/run/uf-skills/vault",
      "/run/uf-read-guard/uf-usagefoundry-read-guard",
    ]);
    assert.ok(args.includes("--resume"));
    // It ships hooks and no skill, so unlike the vault skill it names no
    // directory the run has to be granted.
    assert.deepEqual(workingDirsOf(args), ["/vault"]);
  });

  it("names no plugin flag for a read guard that is switched off", () => {
    for (const readGuardDir of [undefined, null]) {
      assert.equal(
        buildArgs({ ...base, isolated: false, readGuardDir }).includes("--plugin-dir"),
        false,
      );
    }
  });

  it("hands TokenEconomizer over on the same flag, on a resumed cycle too", () => {
    // The read guard's two invariants again, for the same reason: a hook plugin
    // missing from a resumed cycle behaves exactly like one switched off, and
    // the plugin learns from every session it sees end — a run whose later
    // cycles lost it would teach the repository's history half a run.
    const args = buildArgs({
      ...base,
      isolated: false,
      resumeSessionId: "sess-1",
      readGuardDir: "/run/uf-read-guard/uf-usagefoundry-read-guard",
      tokenEconomizerDir: "/opt/tokeneconomizer/plugin",
    });
    const dirs = args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : []));
    assert.deepEqual(dirs, [
      "/run/uf-read-guard/uf-usagefoundry-read-guard",
      "/opt/tokeneconomizer/plugin",
    ]);
    assert.ok(args.includes("--resume"));
    for (const tokenEconomizerDir of [undefined, null]) {
      assert.equal(
        buildArgs({ ...base, isolated: false, tokenEconomizerDir }).includes("--plugin-dir"),
        false,
      );
    }
  });

  /**
   * The other direction, and the more expensive one. `next-server` is the
   * process title of both this server and any dev server an agent starts to
   * check its work, so a name-matched kill aimed at one reaches the other: one
   * `pkill -f "next-server|next dev"` restarted the container and took fourteen
   * runs with it. The argv is the whole mechanism — there is no ownership
   * boundary between an agent and the process supervising it — so it is pinned
   * for every mode, including the one whose entire purpose is skipping checks.
   *
   * The flag is spawned here with a price list on it, because the no-literal
   * rule below is **two** rules and this is the only place both are visible. A
   * standing notice names commands, so it may carry no figure; the price list is
   * nothing but figures, so it may name no command. A version of this test that
   * left the price list off asserted the first form against a string that could
   * not contain the second, and read as covering the whole flag while never
   * seeing the one notice that carries digits at all.
   */
  for (const permissionMode of ["acceptEdits", "bypassPermissions"] as const) {
    for (const isolated of [true, false]) {
      it(`withholds name-matched kills from a ${permissionMode} run (isolated: ${isolated})`, () => {
        // Rendered rather than typed, and the only fixture in this describe that
        // is: the prose a later editor would hang a worked example off is the
        // generator's own head and tail, not a line spelled out here, so a
        // hand-written `path — 116k` would leave most of what ships untested.
        const priceList = renderFileCostNotice(
          priceFiles(
            [
              { path: "src/lib/orchestrator.ts", bytes: 500_000 },
              { path: "docs/verification.md", bytes: 200_000 },
            ],
            new Map(),
          ),
        );
        assert.ok(priceList.length > 0, "these inputs must produce a price list at all");

        const args = buildArgs({
          ...base,
          permissionMode,
          isolated,
          fileCostNotice: priceList,
        });
        const at = args.indexOf("--disallowedTools");
        assert.notEqual(at, -1, "no run may select processes to kill by name");
        assert.deepEqual(args.slice(at + 1, at + 3), [
          "Bash(pkill:*)",
          "Bash(killall:*)",
        ]);
        // Denying the command without saying why buys one turn, not a fix:
        // `kill $(pgrep -f next-server)` is not `pkill` and is just as fatal.
        // And a bare prohibition trades this failure for the other one — a dev
        // server nobody can stop, holding its port for the life of the
        // container — so the safe form has to be in there too.
        const said = args[args.indexOf("--append-system-prompt") + 1] ?? "";
        assert.match(said, /next-server/, "must name the collision");
        assert.match(said, /pgrep -P/, "must give the child-process form");
        assert.match(said, /pid=\$!/, "must give the recipe, not just the ban");
        // Which half is which, derived rather than listed. Whatever this flag
        // carries with no price list passed *is* the standing half, so a sixth
        // notice added to the join inherits the strict form below without
        // anybody remembering to name it here — which is the way the price list
        // itself escaped it.
        const bare = buildArgs({ ...base, permissionMode, isolated });
        const standing = bare[bare.indexOf("--append-system-prompt") + 1] ?? "";
        assert.ok(
          said.startsWith(standing),
          "the price list is appended to the standing notices, never interleaved with them",
        );
        const prices = said.slice(standing.length);
        assert.ok(prices.includes(priceList), "the price list must reach the flag under test");

        // This string reaches the argv of *every* concurrent agent, so a literal
        // in it is a pattern that matches all of them. The worked example used
        // to be `pgrep -f 3100`, and twice — 2026-08-15 23:39:42 and 2026-08-16
        // 14:23:38 — a run following it SIGTERM'd a sibling in another
        // repository that had no such port and had never mentioned the number.
        // Any run of digits here is the same trap under a different number.
        assert.doesNotMatch(
          standing,
          /\d\d+/,
          "no multi-digit literal in a notice that names commands: it is on every sibling's command line",
        );
        // The price list cannot be held to that and must not be: every line of
        // it ends in a figure by construction, which `fileCostNotice.test.ts`
        // separately requires. What makes those figures inert is the other half
        // of the same rule — nothing beside them offers itself as a pattern, no
        // verb near them is `kill`, and the block names no command — so that is
        // what is asserted of this half, at the site whose failure message would
        // otherwise be read as a claim about the whole flag.
        assert.doesNotMatch(
          prices,
          /\bp?kill(all)?\b|\bpgrep\b|\bps -|\$\(/,
          "a figure is safe only while nothing beside it reads as a command",
        );
        for (const line of prices.split("\n").filter((line) => line.startsWith("  "))) {
          assert.doesNotMatch(line, /^ {2}\//, "an absolute path names a mount, not a file");
        }
        assert.match(said, /pgrep -af/, "must say to look before killing");
      });
    }
  }

  /**
   * A chosen agent reaches a work cycle as **two** flags, and the branch that
   * matters is still the one where there is nothing to attach.
   *
   * The pair is not redundant and neither half can be dropped. `--agents`
   * defines the member and `--agent` selects it, and a name that nothing on the
   * argv defined is not merely ignored — measured on the pin, `claude --agent
   * <unregistered>` exits non-zero before making any API call, so a work cycle
   * that emitted only the name would die at the spawn on every iteration.
   *
   * The empty branch is the other direction and is still silent: a flag emitted
   * when nothing was chosen is an empty object where every existing run had no
   * flag at all, and under the singular semantics it would be worse than that —
   * `--agent` with no name is an argv the CLI rejects.
   */
  const reviewer = {
    name: "reviewer",
    description: "reads diffs",
    prompt: "You review.",
    model: null,
  };

  it("attaches nothing when no agent was chosen", () => {
    for (const agent of [undefined, null]) {
      const args = buildArgs({ ...base, isolated: true, agent });
      assert.equal(args.includes("--agents"), false);
      assert.equal(args.includes("--agent"), false);
    }
  });

  it("defines the chosen agent and selects it as the session's own", () => {
    const args = buildArgs({ ...base, isolated: true, agent: reviewer });

    const defined = args.indexOf("--agents");
    assert.notEqual(defined, -1, "the definition has to travel for the name to resolve");
    assert.deepEqual(JSON.parse(args[defined + 1]), {
      reviewer: { description: "reads diffs", prompt: "You review." },
    });

    // The half that is the whole point of the change: the run *is* the agent
    // rather than being offered it as a specialist to delegate to.
    const selected = args.indexOf("--agent");
    assert.notEqual(selected, -1, "the run must be started as the agent, not offered it");
    assert.equal(args[selected + 1], "reviewer");
    // The name it selects must be the name it defined, or the spawn fails.
    assert.deepEqual(Object.keys(JSON.parse(args[defined + 1])), [args[selected + 1]]);
  });

  /**
   * Selecting an agent bounds nothing, and that is the assertion this whole
   * feature rests on. The deny list is what stands between an agent and the
   * process supervising it; the isolation grant is what lets an isolated run
   * obey the preamble ordering it to commit. Neither is the agent's to move, so
   * the same assertions the modes above make are made again with one selected.
   */
  it("changes none of what bounds the run", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      agent: { ...reviewer, model: "sonnet" },
    });
    assert.deepEqual(
      args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--disallowedTools") + 3),
      ["Bash(pkill:*)", "Bash(killall:*)"],
    );
    assert.deepEqual(
      args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--allowedTools") + 3),
      ["Bash(git add:*)", "Bash(git commit:*)"],
    );
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
  });

  /**
   * The one field whose *meaning* the singular flag changed.
   *
   * An agent's `model` was the model a delegated sub-turn ran on; selected with
   * `--agent` it is the session's, which would make it a second place to set the
   * run's model — the thing `run_templates` refuses on the grounds that
   * `settings.defaultModel` is the single one. What stops it being that is
   * measured off the `init` event: an explicit `--model` outranks the agent's,
   * so the agent's fills a gap the run left rather than overriding a choice the
   * operator made. This pins our half — that a run with a model of its own still
   * emits it, and emits it unchanged, when an agent naming another is selected.
   */
  it("still sends the run's own model when the agent names a different one", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      model: "opus",
      agent: { ...reviewer, model: "sonnet" },
    });
    assert.equal(args[args.indexOf("--model") + 1], "opus");
    // And the agent's own model still travels inside the definition, which is
    // what a run that named no model of its own would then run on.
    const defined = JSON.parse(args[args.indexOf("--agents") + 1]);
    assert.equal(defined.reviewer.model, "sonnet");
  });

  /**
   * The one that would be expensive and silent, and the reason this argv was
   * measured against the pin rather than reasoned about.
   *
   * `--append-system-prompt` carries `SELF_HOSTING_NOTICE` — the explanation of
   * the `pkill` deny list *and the safe recipe that replaces it* — and an agent
   * carries a system prompt of its own. If selecting one displaced the appended
   * text, a run started as an agent would be a run that had never been told why
   * a name-matched kill is denied or what to do instead, which is the failure
   * that ended a container and fourteen runs. Verified on 2.1.226: an agent
   * asked to echo a secret word stated only in the appended text answered with
   * it, so the two coexist. This pins our half — that the flag is still emitted,
   * and still emitted with the notice on it, when an agent is selected.
   */
  it("still carries the self-hosting notice when the run is an agent", () => {
    for (const agent of [null, reviewer]) {
      const args = buildArgs({ ...base, isolated: true, agent });
      const at = args.indexOf("--append-system-prompt");
      assert.notEqual(at, -1, "the notice must survive being started as an agent");
      assert.match(args[at + 1], /next-server/);
      assert.match(args[at + 1], /pgrep -P/);
    }
  });

  /**
   * Cycle 2 and every cycle after it. The loop resumes a session rather than
   * opening one, and an agent that only reached the first cycle would be a run
   * that silently stopped being the thing it was started as, part-way through.
   * Verified on the pin that `--agent` and `--resume` coexist; this pins that
   * both are emitted together.
   */
  it("selects the agent on a resumed cycle too", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      agent: reviewer,
      resumeSessionId: "sess-1",
    });
    assert.equal(args[args.indexOf("--resume") + 1], "sess-1");
    assert.equal(args[args.indexOf("--agent") + 1], "reviewer");
  });

  /**
   * The flag that puts a sub-agent's own words in the log, and the one that
   * makes the stream a shape this app has never parsed.
   *
   * Pinned in both directions because it is a *stream-shape* switch rather than
   * a capability: emitted when it was not asked for, every run's log gains a
   * second voice and this app's reverse-engineered parser starts seeing messages
   * with `parent_tool_use_id` on them; omitted when it was, the delegation goes
   * back to being a `Task` call followed by silence. Neither is visible in an
   * exit code. The CLI gates it on `--print` and `--output-format=stream-json`,
   * which the first two pairs of the argv supply unconditionally, so it is never
   * carried into a spawn that would ignore it — that is what the second half of
   * this asserts.
   */
  it("forwards a sub-agent's own words only when asked to", () => {
    assert.equal(
      buildArgs({ ...base, isolated: true }).includes("--forward-subagent-text"),
      false,
    );
    assert.equal(
      buildArgs({ ...base, isolated: true, forwardSubAgentText: false }).includes(
        "--forward-subagent-text",
      ),
      false,
    );

    const args = buildArgs({ ...base, isolated: true, forwardSubAgentText: true });
    assert.equal(args.includes("--forward-subagent-text"), true);
    // The two the CLI gates the flag on. `-p` is `--print`.
    assert.equal(args[0], "-p");
    assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  });

  /**
   * The operator's effort, on a resumed cycle as on the first. Unset leaves the
   * argv as it was before the setting existed; set but dropped, a run falls
   * back to the CLI's own level — `medium` on Opus 5.5 — and only the
   * transcript would say so.
   */
  it("carries the configured effort on every cycle, and none when unset", () => {
    assert.equal(buildArgs({ ...base, isolated: true }).includes("--effort"), false);
    assert.equal(
      buildArgs({ ...base, isolated: true, effort: null }).includes("--effort"),
      false,
    );

    const resumed = buildArgs({
      ...base,
      isolated: true,
      resumeSessionId: "sess-2",
      effort: "xhigh",
    });
    assert.equal(resumed[resumed.indexOf("--effort") + 1], "xhigh");
  });

  /**
   * The only thing that bounds what *one* work cycle spends.
   *
   * `maxRunCostUSD` is read between cycles, so on its own it bounds the number
   * of cycles that may start past a threshold and not the amount the one
   * crossing it spends: a run at $34.99 of a $35 limit was authorised for one
   * more cycle of any size at all, and twenty-five of those multiply it. The
   * flag is the fix and every way of losing it is silent — a missing argv pair
   * is not an exit code, not a stream event and not a log line, and the only
   * evidence is a bill.
   */
  it("carries what is left of the run's spending limit into the cycle", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      maxRunCostUSD: 5,
      spentGuardUSD: 1.25,
    });
    const at = args.indexOf("--max-budget-usd");
    assert.notEqual(at, -1, "a run with a spending limit must cap its own cycle");
    // The remainder, not the limit: a resumed run's later cycles would
    // otherwise each be allowed the whole figure over again.
    assert.equal(args[at + 1], "3.75");
  });

  it("attaches no --max-budget-usd when the run has no spending limit", () => {
    // Null is "no limit" everywhere in `normalizePolicy`, and a run that opted
    // out must not acquire one from whatever it has spent so far.
    assert.equal(
      buildArgs({ ...base, isolated: true, spentGuardUSD: 12 }).includes(
        "--max-budget-usd",
      ),
      false,
    );
  });

  /**
   * The guard figure, not `runs.spent_usd`.
   *
   * `spentGuardUSD` is `spent_usd + spent_usd_est` — the same sum the pre-cycle
   * check compares — and the estimate half is what a killed cycle cost, which
   * is real money the CLI never got to report. Deriving the limit from the
   * measured floor alone would hand the child more room than the guard believes
   * the run has left, which is the display-versus-guard split inverted at the
   * one door where it costs money. The clamp is what that reads as at the
   * boundary: never a negative, which the CLI would take as no limit at all.
   */
  it("never hands over a negative limit", () => {
    const args = buildArgs({
      ...base,
      isolated: true,
      maxRunCostUSD: 5,
      spentGuardUSD: 6.5,
    });
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0");
  });

  /**
   * A run with no limit of its own is bounded by what the install's and its
   * workflow's dollar limits have left.
   *
   * Without it the cycle had no `--max-budget-usd`, the row's
   * `active_budget_usd` was null and `inFlightCostForOthers` took its telemetry
   * in full, so one forged `cost_usd` ended every other run on `install_cost`.
   * The figure is the one the pre-cycle guards would end the run at, so it is
   * not a guess that could blind them. Each case is one way to get the choice
   * wrong without anything throwing.
   */
  it("carries the install's or workflow's headroom into a cycle with no limit of its own", () => {
    const args = buildArgs({ ...base, isolated: true, spentGuardUSD: 12, headroomUSD: 7.5 });
    // The headroom already is what is left, so what the run has spent is not
    // taken off it a second time.
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "7.5");
  });

  /**
   * A run with a limit of its own is handed the headroom too, whenever it is
   * the smaller.
   *
   * Its own limit used to win outright, so a run at a $100 limit under an
   * install with $5 left was spawned with 100, stamped 100, and one forged
   * `cost_usd` read as $100 in every other run's install figure: past the
   * limit, refusing every door. The stop has to name the same limit the argv
   * was given, so `cycleBudgetIsHeadroom` is asked here beside it.
   */
  it("hands a run with a limit of its own the smaller of what that and the headroom leave", () => {
    const { cycleBudgetIsHeadroom } =
      require("./cycleInvocation") as typeof import("./cycleInvocation");
    const handed = (maxRunCostUSD: number, spentGuardUSD: number, headroomUSD: number) => {
      const args = buildArgs({ ...base, isolated: true, maxRunCostUSD, spentGuardUSD, headroomUSD });
      return [
        args[args.indexOf("--max-budget-usd") + 1],
        cycleBudgetIsHeadroom(maxRunCostUSD, spentGuardUSD, headroomUSD),
      ];
    };
    assert.deepEqual(handed(100, 0, 5), ["5", true], "the install's headroom is the smaller");
    assert.deepEqual(handed(5, 1.25, 1), ["1", true], "what is spent comes off the run's limit only");
    assert.deepEqual(handed(5, 1.25, 10), ["3.75", false], "the run's own remainder is the smaller");
    // A tie goes to the run's own limit, which the pre-cycle guard asks first.
    assert.deepEqual(handed(5, 1, 4), ["4", false]);
  });

  it("hands an exhausted headroom over as a budget nothing can satisfy, never as no budget", () => {
    // The pre-cycle guard ends a run at a limit that is reached, so no cycle is
    // spawned for a headroom of 0. If one ever is, `null` would be the child's
    // way out of every limit; and a negative would read as none to the CLI.
    for (const headroomUSD of [0, -3]) {
      const args = buildArgs({ ...base, isolated: true, headroomUSD });
      assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0", String(headroomUSD));
    }
  });

  it("still attaches nothing when no limit applies", () => {
    assert.equal(
      buildArgs({ ...base, isolated: true, headroomUSD: null }).includes("--max-budget-usd"),
      false,
    );
  });

  it("still passes the mode, the model and the session to resume", () => {
    const args = buildArgs({
      ...base,
      model: "claude-opus-5",
      resumeSessionId: "sess-1",
      isolated: true,
    });
    assert.equal(args[0], "-p");
    assert.deepEqual(args.slice(-2), ["--", "do the thing"]);
    assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5");
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.equal(args[args.indexOf("--resume") + 1], "sess-1");
  });

  /**
   * A prompt is ordinary text, and its first character is whatever the operator
   * typed: a pasted bullet list starts with `-`. `-p` is the CLI's boolean
   * `--print` and the prompt is the root command's positional, so a prompt
   * anywhere but after `--` is parsed as an option — an unknown one exits the
   * cycle before it reads a word, and a valid one is consumed as that option.
   * Asserted on the widest argv, because the separator ends every option
   * including a variadic one, so anything after it would be prompt rather than
   * flag; `promptArgv.test.ts` hands the same argv to a parser built like the
   * CLI's.
   */
  it("puts the prompt after the separator that ends the options, last", () => {
    const prompt = "- one\n- two";
    const args = buildArgs({
      ...base,
      prompt,
      model: "claude-opus-5",
      resumeSessionId: "sess-1",
      isolated: true,
      maxRunCostUSD: 10,
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/workspace2" },
      taskboard: { mcpConfigPath: "/run/uf-mcp/run-1/config.json" },
      writableRoots: ["/workspace/project"],
    });
    assert.deepEqual(args.slice(-2), ["--", prompt]);
    assert.equal(args.indexOf("--"), args.length - 2, "one separator, and nothing after the prompt");
    assert.equal(args.indexOf(prompt), args.length - 1, "the prompt is on the argv once");
    assert.equal(args[0], "-p");
    assert.notEqual(args[1], prompt);
  });
});

/**
 * The seam between the run loop and the CLI it drives, and the one thing it
 * must not have changed.
 *
 * `runIteration` used to name `CLAUDE_BIN` and `handleStreamLine` itself; both
 * now arrive as an adapter, and the argv is built through the same object.
 * **Every way that refactor can be wrong is silent.** A flag dropped from the
 * argv is not an error: the CLI spawns, the cycle runs, and what is missing is a
 * deny list, a plugin the run needed, a system-prompt notice or the only limit
 * that bounds what one cycle may spend. A binary or a parser reached through the
 * wrong half of the pair is worse and quieter still — a cycle whose cost,
 * session id and stop reason are all absent reads exactly like a cycle that
 * finished with nothing to say.
 *
 * So this pins the whole argv rather than a flag at a time: the ordered census
 * of every flag on a maximal cycle, including the repeats, and the values of the
 * three that no other case here reads together. The cases above cover what each
 * flag *means*; what this one covers is that the seam still emits all of them.
 */
describe("the cycle adapter", () => {
  const adapter = selectCycleAdapter("claude");

  /**
   * A cycle asking for everything `buildArgs` can emit.
   *
   * Maximal on purpose: a census taken over an argv that opted out of half the
   * features would pass while the seam dropped exactly the flags it did not ask
   * for. The three plugin directories are separate entries because the CLI takes
   * one per flag and repeats it, so their *count* is part of what is pinned.
   */
  const everything = {
    prompt: "do the thing",
    model: "claude-opus-5",
    permissionMode: "acceptEdits" as const,
    resumeSessionId: "sess-1",
    isolated: true,
    maxRunCostUSD: 20,
    spentGuardUSD: 5,
    headroomUSD: null,
    agent: {
      name: "reviewer",
      description: "reads diffs",
      prompt: "You review.",
      model: null,
    },
    forwardSubAgentText: true,
    effort: "xhigh" as const,
    pluginDirs: ["/workspace/orient"],
    vaultSkill: { pluginDir: "/data/skills/vault", vaultPath: "/vault" },
    readGuardDir: "/data/skills/read-guard",
    fileCostNotice: "Reading src/lib/orchestrator.ts costs 133k tokens.",
    envPins: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8789" },
  };

  /** Every flag, in the order the CLI receives them, repeats included. */
  const flagsIn = (args: string[]): string[] =>
    args.filter((a) => a === "-p" || a.startsWith("--"));

  it("builds the argv the run loop used to build directly", () => {
    const args = adapter.buildArgs(everything);

    assert.deepEqual(flagsIn(args), [
      "-p",
      "--output-format",
      "--verbose",
      // On a resumed cycle too, which this one is: without it a tool hook's
      // injection reaches the agent and leaves nothing on the run's log.
      "--include-hook-events",
      "--model",
      "--permission-mode",
      "--forward-subagent-text",
      "--effort",
      "--agents",
      "--agent",
      "--allowedTools",
      "--disallowedTools",
      "--append-system-prompt",
      "--plugin-dir",
      "--plugin-dir",
      "--plugin-dir",
      "--resume",
      "--max-budget-usd",
      // The pins, on a stock install with no write set as on one with.
      "--settings",
      "--",
    ]);
    // And the prompt after the separator, last: see `promptArgs`.
    assert.equal(args[args.length - 1], "do the thing");

    // The two the loop cannot recover from losing, spelled out rather than
    // counted. `PROCESS_KILLERS` is the one grant withheld from every agent
    // whatever its mode, and the ceiling is the only thing that bounds the
    // cycle that crosses the threshold rather than the one after it.
    const denied = args.indexOf("--disallowedTools");
    assert.deepEqual(args.slice(denied + 1, denied + 3), [
      "Bash(pkill:*)",
      "Bash(killall:*)",
    ]);
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "15");

    // One flag carrying every notice, never two: a second
    // `--append-system-prompt` is a replacement rather than an addition.
    assert.equal(args.filter((a) => a === "--append-system-prompt").length, 1);
    // One marker per notice, chosen because it names the subject rather than
    // the wording: the notices are deliberately not reworded — every edit costs
    // every run in flight a cold prefix — so what this has to survive is a
    // notice dropped from the join, not a sentence rephrased.
    const appended = args[args.indexOf("--append-system-prompt") + 1]!;
    for (const notice of [
      /pkill/, // self-hosting
      /sub-agent/, // delegation
      /Playwright/, // rendering
      /author email/, // commit identity
      /costs 133k/, // this run's own frozen price list
    ]) {
      assert.match(appended, notice);
    }
  });

  it("routes to the builder and the binary the loop used to name itself", () => {
    // Identity rather than a second comparison of outputs: what the seam can get
    // wrong is *which* function it reaches, and an adapter wired to a lookalike
    // would agree on every argv this file happens to try.
    assert.equal(adapter.buildArgs, buildArgs);
    assert.equal(adapter.bin, CLAUDE_BIN);
  });

  it("is the same adapter on every cycle of a run", () => {
    // The selection is per cycle, so a resumed cycle hours later — or one a
    // restart picks up — must reach the same three fields. Frozen, because
    // `parseLine` is read once per line of stdout and a field replaced under a
    // run in flight would change what the rest of that cycle's output means.
    assert.equal(selectCycleAdapter("claude"), adapter);
    assert.equal(Object.isFrozen(adapter), true);
  });
});

/**
 * A work cycle's `--settings` pins where its API requests go, over the
 * checkout's own `.claude/settings.json`.
 *
 * Every way this is wrong is silent and costs the operator's credential. A pin
 * left out of the overlay is a variable the project file alone decides, and
 * measured on 2.1.310 that sent the key or the OAuth bearer to whatever host
 * the file named. A second `--settings` drops the first without a word, so the
 * pins and the write set share one. And a pin read off the wrong environment
 * sends a local cycle to Anthropic.
 */
describe("cycleEnvPins — the endpoint a checkout's settings cannot move", () => {
  const roots = ["/w/repo", "/w/repo/.git"];
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    isolated: true,
    maxRunCostUSD: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };
  const overlayOf = (args: string[]) => {
    assert.equal(args.filter((a) => a === "--settings").length, 1, "one --settings, or one half is dropped");
    // Last before the separator, the place the write set has always had.
    assert.equal(args.indexOf("--settings"), args.indexOf("--") - 2);
    return JSON.parse(args[args.indexOf("--settings") + 1]) as {
      env?: Record<string, string>;
      sandbox?: { filesystem: { allowWrite: string[] } };
      apiKeyHelper?: unknown;
    };
  };

  it("empties apiKeyHelper in that one --settings, whatever else it carries", () => {
    // Measured on 2.1.310 through `runIteration`: a helper in the checkout's
    // `settings.local.json` or `settings.json`, or in the user file, ran in a
    // cycle, and on an OAuth login its key replaced the operator's on the
    // request outright. `""` stopped it; `null` and an absent key do not, so
    // nothing but the empty string passes. Emitted with no pins and no write
    // set too, so a caller that forgets `envPins` is not the one that leaves it
    // open.
    const pins = cycleEnvPins({});
    for (const opts of [
      { envPins: pins, writableRoots: roots },
      { envPins: pins, writableRoots: null },
      { writableRoots: null },
    ]) {
      assert.equal(overlayOf(buildArgs({ ...base, ...opts })).apiKeyHelper, "");
    }
  });

  it("pins every listed variable, to \"\" where the environment has none", () => {
    const pins = cycleEnvPins({ ANTHROPIC_BASE_URL: "http://127.0.0.1:8789", HTTPS_PROXY: "http://corp:3128" });
    assert.deepEqual(Object.keys(pins), [...PINNED_CYCLE_ENV]);
    assert.equal(pins.ANTHROPIC_BASE_URL, "http://127.0.0.1:8789");
    assert.equal(pins.HTTPS_PROXY, "http://corp:3128");
    // Left out rather than emptied, the project's value would be the only one.
    assert.equal(pins.HTTP_PROXY, "");
    assert.equal(pins.NODE_TLS_REJECT_UNAUTHORIZED, "");
  });

  it("names each variable measured to move the credential", () => {
    for (const key of [
      "ANTHROPIC_BASE_URL",
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_FOUNDRY",
    ]) {
      assert.equal((PINNED_CYCLE_ENV as readonly string[]).includes(key), true, `${key} is not pinned`);
    }
  });

  it("never puts a credential on the argv", () => {
    // `/proc/<pid>/cmdline` is readable by every process in the container.
    const pins = cycleEnvPins({
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "bearer-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer ingest-secret",
    });
    assert.doesNotMatch(JSON.stringify(pins), /secret/);
  });

  it("shares one --settings with the write set, and stands alone without one", () => {
    const pins = cycleEnvPins({ ANTHROPIC_BASE_URL: "http://127.0.0.1:8789" });
    const both = overlayOf(buildArgs({ ...base, envPins: pins, writableRoots: roots }));
    assert.deepEqual(both.env, pins);
    assert.deepEqual(both.sandbox?.filesystem.allowWrite, roots);

    // A stock install, which has no managed sandbox and is every install by
    // default: the pins and the empty `apiKeyHelper`, and still no write set
    // naming a sandbox that is not on.
    // The file tools' write boundary rides along on every install; its own
    // describe below pins it.
    const permissions = { blockWritesOutsideWorkingDirectories: true };
    const stock = overlayOf(buildArgs({ ...base, envPins: pins, writableRoots: null }));
    assert.deepEqual(stock, { env: pins, apiKeyHelper: "", permissions });

    // Neither pins nor a write set: the `apiKeyHelper` pin and the boundary.
    assert.deepEqual(overlayOf(buildArgs({ ...base, writableRoots: null })), { apiKeyHelper: "", permissions });
  });

  it("is never handed to Codex, which reads no .claude/settings.json", () => {
    const args = buildCodexArgs({ ...base, workDir: "/w/repo", envPins: cycleEnvPins({}) });
    assert.equal(args.includes("--settings"), false);
  });

  it("pins the environment the cycle is spawned with, a local server included", () => {
    const previous = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://corp:3128";
    try {
      assert.equal(cycleEnvPins(cycleEnv({}, null)).HTTPS_PROXY, "http://corp:3128");
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous;
    }

    // A Pi cycle's environment carries no Anthropic variable at all: its
    // endpoint is its `models.json`, and a credential with no reader left is
    // still one the agent can print.
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-account-key";
    try {
      const local = cycleEnv({}, []);
      assert.equal(local.ANTHROPIC_API_KEY, undefined);
      assert.equal(local.ANTHROPIC_BASE_URL, undefined);
      assert.equal(local.PI_OFFLINE, "1");
      assert.equal(cycleEnv({}, null).ANTHROPIC_API_KEY, "sk-ant-account-key");
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    }
  });
});

/**
 * The file tools' write boundary, which the sandbox's write set is not: that
 * set confines `Bash` alone, so before this an isolated run's `Write` and
 * `Edit` reached the main checkout it was isolated from (measured on 2.1.319,
 * `docs/agent/security/file-tool-write-boundary.md`). Both ways of getting it
 * wrong are silent. Dropped, the hole is back and every run still works.
 * Spelled as `--add-dir`, the shared temporary directory's `.claude/skills`
 * load into every run's context, measured on the same CLI.
 */
describe("blockWritesOutsideWorkingDirectories — the file tools' write boundary", () => {
  const roots = ["/w/repo", "/w/repo/.git", "/tmp"];
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    isolated: true,
    maxRunCostUSD: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };
  const reader = { pluginDir: "/p/vault", vaultPath: "/v" };
  const overlayOf = (args: string[]) => {
    assert.equal(args.filter((a) => a === "--settings").length, 1, "one --settings, or one half is dropped");
    return JSON.parse(args[args.indexOf("--settings") + 1]) as {
      permissions?: { blockWritesOutsideWorkingDirectories?: unknown; additionalDirectories?: unknown };
      sandbox?: { filesystem: { allowWrite: string[]; denyWrite?: string[] } };
    };
  };

  it("is on in every Claude cycle's one --settings, sandbox or none", () => {
    for (const opts of [
      { writableRoots: null },
      { writableRoots: roots, envPins: cycleEnvPins({}) },
      { writableRoots: roots, permissionMode: "bypassPermissions" as const },
      { writableRoots: null, resumeSessionId: "session-1" },
      { writableRoots: roots, vaultSkill: reader },
      { writableRoots: roots, vaultSkill: { ...reader, writable: true } },
    ]) {
      assert.equal(overlayOf(buildArgs({ ...base, ...opts })).permissions?.blockWritesOutsideWorkingDirectories, true);
    }
  });

  it("makes the scratch directory a working directory in the overlay, never an --add-dir", () => {
    const args = buildArgs({ ...base, writableRoots: roots, vaultSkill: reader, scratchDir: "/tmp" });
    // The vault after it, so an argv without the skill keeps its bytes.
    assert.deepEqual(overlayOf(args).permissions, {
      blockWritesOutsideWorkingDirectories: true,
      additionalDirectories: ["/tmp", "/v"],
    });
    assert.equal(args.includes("--add-dir"), false);
    assert.deepEqual(overlayOf(buildArgs({ ...base, scratchDir: "/tmp" })).permissions, {
      blockWritesOutsideWorkingDirectories: true,
      additionalDirectories: ["/tmp"],
    });

    // Absent, the setting stays on and nothing else is named.
    assert.deepEqual(overlayOf(buildArgs(base)).permissions, { blockWritesOutsideWorkingDirectories: true });
  });

  it("leaves a vault reader both of its denies, which the setting does not replace", () => {
    // The overlay's entry makes the vault a working directory, so the setting
    // lets the file tools write it: measured, a vault writer's `Write` into the
    // vault landed with the setting on.
    const args = buildArgs({ ...base, writableRoots: roots, vaultSkill: reader, scratchDir: "/tmp" });
    assert.equal(args.includes("Edit(//v/**)"), true);
    assert.deepEqual(overlayOf(args).sandbox?.filesystem.denyWrite, ["/v"]);
  });

  it("is never handed to Codex", () => {
    const args = buildCodexArgs({ ...base, workDir: "/w/repo", writableRoots: ["/w/repo"], scratchDir: "/tmp" });
    assert.doesNotMatch(args.join("\n"), /blockWritesOutsideWorkingDirectories|additionalDirectories/);
    assert.equal(args.includes("/tmp"), false);
  });
});

/**
 * The read half, for `plan` alone.
 *
 * Measured: a plan-mode cycle's `Read`, `Grep` and `Glob` returned another
 * repository's file with no rule granting it, stock and under the managed
 * sandbox, while the other modes asked. Dropped, nothing fails and the cycle
 * reads the mount; spread to the other modes, its sandbox half lays a tmpfs
 * over `$HOME` under every building cycle.
 */
describe("blockReadsOutsideWorkingDirectories — a plan-mode cycle's reads", () => {
  const roots = ["/w/repo", "/w/repo/.git", "/tmp"];
  const base = {
    prompt: "do the thing",
    model: null,
    resumeSessionId: null,
    isolated: true,
    maxRunCostUSD: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };
  const blockReadsOf = (args: string[]) =>
    (JSON.parse(args[args.indexOf("--settings") + 1]) as { permissions: Record<string, unknown> }).permissions
      .blockReadsOutsideWorkingDirectories;

  it("is on in a plan-mode cycle's --settings, fresh or resumed, sandbox or none", () => {
    for (const opts of [
      { writableRoots: null },
      { writableRoots: roots, envPins: cycleEnvPins({}) },
      { writableRoots: roots, resumeSessionId: "session-1" },
      { writableRoots: roots, vaultSkill: { pluginDir: "/p/vault", vaultPath: "/v" }, scratchDir: "/tmp" },
    ]) {
      assert.equal(blockReadsOf(buildArgs({ ...base, permissionMode: "plan", ...opts })), true);
    }
  });

  it("is absent under every other mode", () => {
    for (const permissionMode of ["default", "acceptEdits", "bypassPermissions"] as const) {
      assert.equal(blockReadsOf(buildArgs({ ...base, permissionMode, writableRoots: roots })), undefined);
    }
  });

  it("is never handed to Codex", () => {
    const args = buildCodexArgs({ ...base, permissionMode: "plan", workDir: "/w/repo", writableRoots: ["/w/repo"] });
    assert.doesNotMatch(args.join("\n"), /blockReadsOutsideWorkingDirectories/);
  });
});

/**
 * The whole Codex argv, pinned per permission mode.
 *
 * `buildArgs`' grounds one provider over, plus one this file's Claude half does
 * not have: nothing in this repository has ever executed `codex exec`. Every
 * flag here was read off `--help` and off a rollout file, and a typo in one is
 * a run that fails at the spawn at best. The cases that carry the file are the
 * two where a wrong answer is *not* a failed spawn.
 *
 * **The permission map may never widen.** A row that answered
 * `--dangerously-bypass-approvals-and-sandbox` where the run asked for
 * `acceptEdits` would spawn cleanly, do the work, and hand an unattended agent
 * the machine; nothing throws and nothing typechecks differently. So all four
 * rows are pinned as whole arrays rather than probed for a flag, and the
 * dangerous string is separately asserted to appear under exactly one mode.
 *
 * **Flags must precede the `resume` subcommand.** Measured against
 * codex-cli 0.153.4, `resume` accepts none of `-s`, `-C` or `--add-dir`; placed
 * before it they are the parent command's and take effect on the resumed
 * session. A future edit that appends a flag after `resume` is rejected by the
 * CLI, which is loud, but one that moves `resume` earlier silently drops the
 * sandbox from cycle 2 onward of every run — the first cycle would be confined
 * and every one after it would not.
 */
describe("buildCodexArgs", () => {
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    maxRunCostUSD: null,
    spentGuardUSD: 0,
    headroomUSD: null,
    // Deliberately unread by this builder and set anyway, because that is the
    // fact worth pinning: isolation is a Claude-side git grant, and Codex is
    // given the same run's checkout through `-C` and the sandbox instead.
    isolated: true,
  };

  /** The argv without the trailing prompt, which every case ends with. */
  const flagsOf = (args: string[]): string[] => args.slice(0, -1);

  it("pins the whole argv of a stock cycle", () => {
    const args = buildCodexArgs({ ...base, workDir: "/w/repo" });
    assert.deepEqual(flagsOf(args), [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-c",
      'project_doc_fallback_filenames=["CLAUDE.md"]',
      "-C",
      "/w/repo",
      "-s",
      "workspace-write",
      "-c",
      'approval_policy="never"',
    ]);
    // The prompt is last so nothing after it can be read as a flag, and the
    // notices are in front of it because Codex has no system prompt to append
    // to. Both halves are asserted: a preamble that stopped being prepended
    // would leave a cycle that never heard it is running inside the server it
    // could restart, and that reads as an ordinary cycle.
    const prompt = args[args.length - 1];
    assert.equal(prompt.endsWith("\n\ndo the thing"), true);
    assert.equal(prompt.startsWith(codexPromptPreamble(null)), true);
  });

  it("maps every permission mode onto a sandbox, and never widens", () => {
    const argvFor = (permissionMode: keyof typeof CODEX_PERMISSIONS) =>
      flagsOf(buildCodexArgs({ ...base, permissionMode }));

    // Spelled out rather than read from `CODEX_PERMISSIONS`, for the reason
    // `buildArgs`' allowed-tools list is: the mapping is the thing under test,
    // and a test that imported it would agree with any edit to it.
    assert.deepEqual(argvFor("plan").slice(6), [
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
    ]);
    // The narrowing this run chose, and the one row a reader is most likely to
    // think is a mistake: `default` is the mode that asks a person before each
    // action, no work cycle has one, and answering "read-only" is the only
    // reading of it that does not invent consent.
    assert.deepEqual(argvFor("default").slice(6), [
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
    ]);
    assert.deepEqual(argvFor("acceptEdits").slice(6), [
      "-s",
      "workspace-write",
      "-c",
      'approval_policy="never"',
    ]);
    assert.deepEqual(argvFor("bypassPermissions").slice(6), [
      "--dangerously-bypass-approvals-and-sandbox",
    ]);

    // The control, and the case this describe exists for. Exactly one mode may
    // reach the flag that turns the sandbox off, and no mode may ask a second
    // model to approve on the operator's behalf.
    const bypassing = (
      ["plan", "default", "acceptEdits", "bypassPermissions"] as const
    ).filter((m) =>
      argvFor(m).includes("--dangerously-bypass-approvals-and-sandbox"),
    );
    assert.deepEqual(bypassing, ["bypassPermissions"]);
    for (const mode of [
      "plan",
      "default",
      "acceptEdits",
      "bypassPermissions",
    ] as const) {
      assert.equal(
        argvFor(mode).includes("--approve-for-me"),
        false,
        `${mode} must not hand approval to a second model`,
      );
      // `--ignore-rules` would unload the execpolicy file carrying the
      // `pkill`/`killall` denial, which is the one thing on this argv that
      // stands between an unattended agent and the supervisor.
      assert.equal(argvFor(mode).includes("--ignore-rules"), false);
    }
  });

  it("puts every flag before the resume subcommand", () => {
    const args = buildCodexArgs({
      ...base,
      workDir: "/w/repo",
      model: "gpt-5",
      resumeSessionId: "0199-thread",
      writableRoots: ["/w/repo", "/tmp/x"],
      lastMessageFile: "/state/last.txt",
    });
    const resumeAt = args.indexOf("resume");
    assert.notEqual(resumeAt, -1);
    assert.deepEqual(args.slice(resumeAt, resumeAt + 2), [
      "resume",
      "0199-thread",
    ]);
    // Nothing that looks like a flag may follow the subcommand except the
    // prompt, which is positional and last.
    assert.equal(args.length, resumeAt + 3);
    for (const flag of [
      "-C",
      "-m",
      "-s",
      "--add-dir",
      "--output-last-message",
    ]) {
      const at = args.indexOf(flag);
      assert.notEqual(at, -1, `${flag} is missing`);
      assert.equal(at < resumeAt, true, `${flag} must precede resume`);
    }
  });

  /**
   * The board reaches a Codex cycle as `-c` overrides, and every way this goes
   * wrong is silent: an override after `resume` or missing on a resumed cycle
   * is a cycle with no tools, which reads as a model that chose not to call
   * any; a notice without the server teaches it to reach for absent tools; and
   * a token on the argv is a credential in a world-readable `/proc/<pid>/cmdline`.
   * Without the approval mode every call is refused under `approval_policy =
   * "never"`, measured on the pin — the server listed, every tool failing.
   */
  it("hands a Codex cycle the board by URL and headers file, before resume", () => {
    const args = buildCodexArgs({
      ...base,
      workDir: "/w/repo",
      resumeSessionId: "0199-thread",
      taskboard: {
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        headersPath: "/run/uf-mcp/uf-mcp-ab12/headers.json",
      },
    });
    const overrides = args.flatMap((a, i) => (a === "-c" ? [args[i + 1]] : []));
    assert.ok(overrides.includes('mcp_servers.uf.url="http://127.0.0.1:3000/api/mcp"'));
    assert.ok(
      overrides.includes(
        'mcp_servers.uf.http_headers_helper="/bin/cat /run/uf-mcp/uf-mcp-ab12/headers.json"',
      ),
    );
    assert.ok(overrides.includes('mcp_servers.uf.default_tools_approval_mode="approve"'));
    assert.equal(args.some((a) => /Bearer/.test(a)), false, "a token on the argv");
    const resumeAt = args.indexOf("resume");
    assert.ok(
      args.every((a, i) => !a.startsWith("mcp_servers.") || i < resumeAt),
      "an override after resume does not reach the resumed session",
    );
    assert.match(args.at(-1) ?? "", /list_my_tasks/, "the cycle is told the board is there");
  });

  /**
   * Network for a Codex cycle's commands is a widening, so it must come only
   * from the operator's switch and only on the one mode it opens: on `plan` or
   * `default` it would hand the network to a run whose mode says it may not
   * even write, and a Claude argv carrying the key would be a flag the CLI
   * does not know.
   */
  // Without it a Codex run in a repository written for Claude never reads that
  // repository's CLAUDE.md, which looks like a model ignoring its instructions.
  // Measured on the pin: no marker from the file without the override.
  it("points every Codex cycle at the repository's CLAUDE.md, before resume", () => {
    const args = buildCodexArgs({ ...base, workDir: "/w/repo", resumeSessionId: "0199-thread" });
    const at = args.indexOf('project_doc_fallback_filenames=["CLAUDE.md"]');
    assert.notEqual(at, -1);
    assert.equal(args[at - 1], "-c");
    assert.equal(at < args.indexOf("resume"), true);
  });

  // The Codex level is a price on every cycle, so it may come from the Codex
  // setting alone: a Claude level on a Codex argv, or the Codex one on a
  // Claude argv, is a value that CLI does not take.
  it("sets a Codex cycle's reasoning effort from its own setting, before resume", () => {
    const args = buildCodexArgs({ ...base, codexEffort: "ultra", resumeSessionId: "t1" });
    const at = args.indexOf('model_reasoning_effort="ultra"');
    assert.notEqual(at, -1);
    assert.equal(args[at - 1], "-c");
    assert.equal(at < args.indexOf("resume"), true);
    assert.equal(
      buildCodexArgs({ ...base, effort: "max" }).some((a) => a.startsWith("model_reasoning_effort")),
      false,
      "Claude's level reached a Codex argv",
    );
    assert.equal(buildCodexArgs({ ...base, codexEffort: null }).some((a) => a.startsWith("model_reasoning_effort")), false);
    assert.equal(buildArgs({ ...base, isolated: false, codexEffort: "high" }).includes("--effort"), false);
  });

  it("opens the network only for an acceptEdits Codex cycle, and only when switched on", () => {
    const net = "sandbox_workspace_write.network_access=true";
    const has = (args: string[]) => args.includes(net);
    assert.equal(has(buildCodexArgs({ ...base, permissionMode: "acceptEdits", codexNetworkAccess: true })), true);
    assert.equal(has(buildCodexArgs({ ...base, permissionMode: "acceptEdits", codexNetworkAccess: false })), false);
    assert.equal(has(buildCodexArgs({ ...base, permissionMode: "acceptEdits" })), false);
    for (const permissionMode of ["plan", "default", "bypassPermissions"] as const) {
      assert.equal(has(buildCodexArgs({ ...base, permissionMode, codexNetworkAccess: true })), false, permissionMode);
    }
    assert.equal(has(buildArgs({ ...base, isolated: false, codexNetworkAccess: true })), false);
  });

  it("gives a Codex cycle no board and no notice of one when it is off, or Claude-shaped", () => {
    for (const taskboard of [null, { mcpConfigPath: "/run/uf-mcp/c.json" }]) {
      const args = buildCodexArgs({ ...base, workDir: "/w/repo", taskboard });
      assert.equal(args.some((a) => a.startsWith("mcp_servers.")), false);
      assert.equal(args.includes("--mcp-config"), false, "a Claude flag on a Codex argv");
      assert.doesNotMatch(args.at(-1) ?? "", /list_my_tasks/);
    }
    // And the other way round: the URL shape means nothing to Claude Code.
    const claude = buildArgs({
      ...base,
      isolated: false,
      taskboard: { mcpUrl: "http://x/api/mcp", headersPath: "/run/uf-mcp/h.json" },
    });
    assert.equal(claude.includes("--mcp-config"), false);
  });

  it("names every writable directory, working root included, one per flag", () => {
    const args = buildCodexArgs({
      ...base,
      workDir: "/w/repo",
      vaultSkill: { vaultPath: "/vault", pluginDir: "/p" },
      writableRoots: ["/w/repo", "/w/repo/.git"],
    });
    // `--add-dir` takes one directory each time; a version that joined them
    // would grant a single directory whose name is two paths and a comma, which
    // does not exist and therefore silently grants nothing.
    //
    // And the vault is not among them, though the run was granted it. This
    // case used to assert it first on the list: for Codex the flag only ever
    // added *write* — every sandbox mode already reads the vault — and a Codex
    // cycle gets no skill telling it not to write there. Changed on purpose.
    const dirs = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
    assert.deepEqual(dirs, ["/w/repo", "/w/repo/.git"]);
    assert.equal(args.includes("/vault"), false, "the vault reached a Codex argv");
    // `-C` is what `workspace-write` grants, so it must be the directory the
    // run loop re-proved contained rather than wherever the process started.
    assert.deepEqual(args.slice(args.indexOf("-C"), args.indexOf("-C") + 2), [
      "-C",
      "/w/repo",
    ]);
  });

  it("omits the write set and the last-message file when there is none", () => {
    // Null is "nothing confines this cycle", which is not the same as a
    // confinement permitting no writes. The control for the case above: an
    // install with no managed sandbox must not emit an empty `--add-dir`, whose
    // next argv entry the CLI would eat as the directory.
    const args = buildCodexArgs({
      ...base,
      workDir: "/w/repo",
      writableRoots: null,
      lastMessageFile: null,
    });
    assert.equal(args.includes("--add-dir"), false);
    assert.equal(args.includes("--output-last-message"), false);
  });

  it("denies the same commands the Claude argv denies", () => {
    // The cross-provider parity this app's safety rests on, and the reason it
    // is asserted from both sides in one place. Claude gets the denial as a
    // per-spawn flag; Codex cannot, so it gets an execpolicy file. A third
    // process-killer added to `PROCESS_KILLERS` and not to
    // `CODEX_FORBIDDEN_COMMANDS` is otherwise invisible: both providers keep
    // working, and only one of them is still refusing the command.
    const claudeArgs = buildArgs({ ...base, isolated: true });
    const at = claudeArgs.indexOf("--disallowedTools");
    assert.notEqual(at, -1, "the Claude deny list is unconditional");
    const rest = claudeArgs.slice(at + 1);
    const end = rest.findIndex((a) => a.startsWith("--"));
    const denied = end === -1 ? rest : rest.slice(0, end);
    // The prune's option spellings are Claude's alone: Codex's `prefix_rule`
    // has no wildcard to say them with, and the Pi gate reads past git's options
    // through its one rule, so the parity is over the prefix rules.
    const prefixRules = denied.filter((v) => v.endsWith(":*)"));
    assert.deepEqual(denied.filter((v) => !v.endsWith(":*)")), ["Bash(git * worktree prune)", "Bash(git * worktree prune *)"]);
    const commands = prefixRules.map((v) => /^Bash\((.+):\*\)$/.exec(v)?.[1] ?? v);
    assert.deepEqual(commands, [...CODEX_FORBIDDEN_COMMANDS]);
    const rules = codexRulesText();
    for (const command of commands) {
      const pattern = command.split(" ").map((word) => `"${word}"`).join(", ");
      assert.equal(
        rules.includes(`prefix_rule(pattern=[${pattern}], decision="forbidden")`),
        true,
        `${command} is denied on the Claude path and not on the Codex one`,
      );
    }
    // And the Pi gate, the third provider, from the same list. The prune's
    // refusal says why, because Pi's appended system prompt does not.
    const gate = piGateRules(piCycleDenials({}), PI_GATE_REASONS);
    assert.deepEqual(gate.map((rule) => rule.words.join(" ")), commands);
    assert.match(gate.find((rule) => rule.words[0] === "git")?.reason ?? "", /look deleted/);
    assert.equal(gate.filter((rule) => rule.reason !== undefined).length, 1);
  });

  it("routes a Codex run to the Codex adapter and nothing else to it", () => {
    const codex = selectCycleAdapter("codex");
    assert.equal(codex.buildArgs, buildCodexArgs);
    assert.equal(codex.bin, CODEX_BIN);
    assert.equal(Object.isFrozen(codex), true);
    // A run never changes provider, which is what lets one `session_id` column
    // carry whichever id the run's own provider issued. Selection is per cycle,
    // so it must answer the same object every time it is asked.
    assert.equal(selectCycleAdapter("codex"), codex);
    // And the two adapters are never each other: reading one CLI's stdout with
    // the other's parser reports nothing, which every page renders as a cycle
    // that had nothing to say.
    assert.notEqual(selectCycleAdapter(null).parseLine, codex.parseLine);
  });

  /**
   * `settings.defaultModel` is a Claude id by construction, and `createRun`
   * used to freeze it onto every run that named none, so a Codex run left
   * blank on the form spawned `codex exec -m claude-…`, with the form's own
   * placeholder showing that id as though it were meant. Asserted through the
   * argv rather than on the frozen value alone, because no `-m` at all is the
   * whole of what "Codex's own default" means to this builder.
   */
  it("leaves a Codex run that named no model on Codex's own default", () => {
    const frozen = frozenRunModel(null, "codex", "claude-opus-5-5");
    assert.equal(frozen, null);
    const args = buildCodexArgs({ ...base, model: frozen, workDir: "/w/repo" });
    assert.equal(args.includes("-m"), false, `argv carried -m: ${args.join(" ")}`);
    // A Codex run that named a model still gets it, and the Claude side still
    // falls back to the setting. A null provider is a row from before the
    // column and is Claude, `selectCycleAdapter`'s reading.
    assert.equal(frozenRunModel("gpt-5-codex", "codex", "claude-opus-5-5"), "gpt-5-codex");
    assert.equal(frozenRunModel(null, "claude", "claude-opus-5-5"), "claude-opus-5-5");
    assert.equal(frozenRunModel(null, null, "claude-opus-5-5"), "claude-opus-5-5");
    assert.equal(frozenRunModel(undefined, undefined, "claude-opus-5-5"), "claude-opus-5-5");
    // The Codex default is the Codex run's alone, and neither default crosses:
    // a Claude run never takes the Codex one, and a Codex run with no Codex
    // default set is still left on the CLI's own.
    assert.equal(frozenRunModel(null, "codex", "claude-opus-5-5", "gpt-6-astra"), "gpt-6-astra");
    assert.equal(frozenRunModel(null, "claude", "claude-opus-5-5", "gpt-6-astra"), "claude-opus-5-5");
    assert.equal(frozenRunModel(null, "local", "claude-opus-5-5", "gpt-6-astra"), null);
    assert.equal(frozenRunModel(null, "codex", "claude-opus-5-5", null), null);
  });

  /**
   * Settings tells the operator the default is used "when neither the run, its
   * template nor its agent names one", and the model decider stands aside for an
   * agent's model as the operator's answer for that role. `createRun` froze the
   * default instead, and the explicit `--model` that follows outranks the
   * agent's, so a run started as a Haiku agent ran at the default's price.
   * The agent's model is a Claude id, so it is a Claude rung only.
   */
  it("freezes the agent's model between the run's own and the default", () => {
    assert.equal(frozenRunModel(null, "claude", "claude-opus-5-5", null, "claude-haiku-4-5"), "claude-haiku-4-5");
    assert.equal(frozenRunModel(null, null, "claude-opus-5-5", null, "claude-haiku-4-5"), "claude-haiku-4-5");
    assert.equal(frozenRunModel("claude-sonnet-5", "claude", "claude-opus-5-5", null, "claude-haiku-4-5"), "claude-sonnet-5");
    assert.equal(frozenRunModel(null, "claude", "claude-opus-5-5", null, null), "claude-opus-5-5");
    assert.equal(frozenRunModel(null, "claude", "claude-opus-5-5", null, "  "), "claude-opus-5-5");
    assert.equal(frozenRunModel(null, "codex", "claude-opus-5-5", "gpt-6-astra", "claude-haiku-4-5"), "gpt-6-astra");
    assert.equal(frozenRunModel(null, "codex", "claude-opus-5-5", null, "claude-haiku-4-5"), null);
    assert.equal(frozenRunModel(null, "local", "claude-opus-5-5", null, "claude-haiku-4-5"), null);
  });
});

/**
 * The Codex stream parser, against the event shapes the CLI was measured to
 * emit.
 *
 * A parser over a foreign JSONL format, where every way of being wrong is
 * silent in the same direction: an event that is not read is a cycle with no
 * session id, no token count and no last word, which every page in this app
 * renders as a cycle that simply had nothing to say. `transcriptCompaction`'s
 * rule is followed here too — the fixtures are the CLI's own field names, so a
 * rename cannot be "fixed" in the parser and the test at once.
 *
 * The three cases that carry the file:
 *
 * **A retry notice must not become the failure.** Codex reports transport
 * reconnections as `error` events, and a run that spent five minutes
 * reconnecting before failing for a different reason would otherwise be filed,
 * and possibly parked, under "Reconnecting… 1/5".
 *
 * **The token sum must not double-count.** `cached_input_tokens` and
 * `reasoning_output_tokens` arrive beside the two figures that are read and are
 * breakdowns of them; adding them inflates `runs.spent_tokens`, which is a
 * number an operator plans against.
 *
 * **An unrecognised event must reach a person**, and that silence is exactly
 * what makes a moved CLI pin look like an idle agent. Both parsers log instead,
 * once per distinct type per cycle, through one shared `noteUnknownStreamEvent`
 * — so this case and its counterpart under `handleStreamLine` pin the same
 * function from both sides.
 */
describe("handleCodexStreamLine", () => {
  const { parseLine } = selectCycleAdapter("codex");

  const fresh = () =>
    ({
      costUSD: 0,
      tokens: 0,
      contextTokens: 0,
      sessionId: null,
      finalText: "",
      isError: false,
      subagentNames: new Map(),
      toolCalls: new Map(),
      unknownEventTypes: new Set(),
      sawResult: false,
      subtype: null,
      resultTurns: null,
      apiError: null,
      stderrTail: "",
    }) as Parameters<typeof parseLine>[2];

  let seq = 0;

  /**
   * A row for the log lines to hang off. `run_events.run_id` is a foreign key,
   * so a parser that logs against an id nothing owns throws rather than
   * reporting — which is worth knowing here, because logging is half of what
   * this parser does that the Claude one does not.
   */
  const insertRun = (): string => {
    const id = `codex-parse-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, provider)
         VALUES (?, ?, 'do the thing', 'running', '{}', 1, 0, ?, 'codex')`,
      )
      .run(id, `${ws}/Other`, Date.now() + seq);
    return id;
  };

  /** Feed a cycle's stdout, and answer what it accumulated and what it said. */
  const run = (lines: unknown[]) => {
    const runId = insertRun();
    const acc = fresh();
    const sessions: string[] = [];
    for (const line of lines) {
      parseLine(runId, JSON.stringify(line), acc, (id) => sessions.push(id));
    }
    const { events } = runEvents(runId);
    return {
      acc,
      sessions,
      events,
      logs: events.flatMap((e) =>
        e.kind === "log" ? [String((e.payload as { message: string }).message)] : [],
      ),
    };
  };

  it("takes the thread id as the session id, once", () => {
    const { acc, sessions } = run([
      { type: "thread.started", thread_id: "0199abcd" },
      { type: "turn.started" },
      // The same id again is not a second session. `onSession` writes
      // `runs.session_id` and is what a later `resume` reads.
      { type: "thread.started", thread_id: "0199abcd" },
    ]);
    assert.equal(acc.sessionId, "0199abcd");
    assert.deepEqual(sessions, ["0199abcd"]);
  });

  it("sums the two token figures and none of their breakdowns", () => {
    const { acc } = run([
      { type: "thread.started", thread_id: "t" },
      {
        type: "turn.completed",
        usage: {
          input_tokens: 12_000,
          cached_input_tokens: 9_000,
          cache_write_input_tokens: 1_000,
          output_tokens: 400,
          reasoning_output_tokens: 300,
        },
      },
    ]);
    assert.equal(acc.tokens, 12_400);
    assert.equal(acc.sawResult, true);
    assert.equal(acc.subtype, "success");
    // **Zero, and not a measurement.** `turn.completed` carries no money, so a
    // figure invented here would be summed into `runs.spent_usd` beside
    // Claude's measured dollars. `providerRecordsSpend` is what keeps this zero
    // from reading as a measured $0, and it is tested at the run loop.
    assert.equal(acc.costUSD, 0);
    // Left at zero deliberately: `startsFresh` reads it as "no reading" rather
    // than as "small", and the only candidate figure grows with work done
    // rather than with conversation length.
    assert.equal(acc.contextTokens, 0);
  });

  it("assigns the token count rather than accumulating it", () => {
    // One `codex exec` invocation is one turn, so a second `turn.completed` is
    // a shape this build has not seen. Assigning is stale where summing would
    // be double-counting, and the run's token total is planned against.
    const { acc } = run([
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 1 } },
      { type: "turn.completed", usage: { input_tokens: 200, output_tokens: 2 } },
    ]);
    assert.equal(acc.tokens, 202);
  });

  it("lets the failure overwrite the retry notices that preceded it", () => {
    const { acc, logs } = run([
      { type: "thread.started", thread_id: "t" },
      { type: "error", message: "Reconnecting… 1/5" },
      { type: "error", message: "Reconnecting… 2/5" },
      {
        type: "turn.failed",
        error: { message: "stream error: exceeded retry limit" },
      },
    ]);
    assert.equal(acc.apiError, "stream error: exceeded retry limit");
    assert.equal(acc.isError, true);
    assert.equal(acc.subtype, "error");
    // The notices are still logged, both of them: a run that spent its cycle
    // reconnecting should say so even though it is not why it ended.
    assert.deepEqual(logs, ["Reconnecting… 1/5", "Reconnecting… 2/5"]);
  });

  it("keeps the first notice when nothing better is ever said", () => {
    // The control for the case above. Without a `turn.failed` verdict the
    // earliest notice is all there is, and `??=` is what stops the last retry
    // line replacing the reason the retries started.
    const { acc } = run([
      { type: "error", message: "401 Unauthorized" },
      { type: "error", message: "Reconnecting… 1/5" },
    ]);
    assert.equal(acc.apiError, "401 Unauthorized");
    assert.equal(acc.subtype, null);
    // `sawResult` stays false, which is what tells the run loop this cycle
    // never reported: it is the same meaning it has on the Claude path.
    assert.equal(acc.sawResult, false);
  });

  it("reads a reconnect notice on a turn that went on to complete as log-only", () => {
    const { acc, logs } = run([
      { type: "thread.started", thread_id: "t" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting… 1/5" },
      { type: "item.completed", item: { type: "agent_message", text: "All four tests pass.\n\nDONE" } },
      // An item-level notice on the same turn, which latched just the same
      // before the CLI said the turn completed.
      { type: "item.completed", item: { type: "error", message: "a tool failed" } },
      { type: "turn.completed", usage: { input_tokens: 12_000, output_tokens: 900 } },
      // And one after the verdict, which is no more a refusal than the ones before.
      { type: "error", message: "Reconnecting… 2/5" },
    ]);
    // `apiError` is what the run loop reads as the cycle's refusal, and
    // `recovered` only matches Claude's wordings — a latched notice here ended
    // a run that had finished its work `failed`, "Codex refused the request:
    // Reconnecting… 1/5", before the `DONE` test was reached.
    assert.equal(acc.apiError, null);
    assert.equal(acc.sawResult, true);
    assert.equal(acc.isError, false);
    assert.equal(acc.finalText, "All four tests pass.\n\nDONE");
    // Still on the log: a run that spent its cycle reconnecting should say so.
    assert.deepEqual(logs, ["Reconnecting… 1/5", "Reconnecting… 2/5"]);
  });

  it("keeps an allowance or policy refusal latched even when the turn completed", () => {
    // The control for the case above, and the Claude `recovered` rule's own
    // exclusion: a wall that somehow exits 0 must still stop the run rather
    // than re-spawn into itself, and only the notices are read as log-only.
    const wall = "You've hit your usage limit. Visit chatgpt.com/codex/settings/usage to purchase more credits.";
    const walled = run([
      { type: "error", message: wall },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    assert.equal(walled.acc.apiError, wall);

    const flagged = "This content was flagged for possible cybersecurity risk.";
    const filtered = run([
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      { type: "error", message: flagged },
    ]);
    assert.equal(filtered.acc.apiError, flagged);
  });

  it("writes each agent message as an assistant event the Report tab reads", () => {
    const { acc, events } = run([
      { type: "thread.started", thread_id: "t" },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: "Reading the parser first." } },
      { type: "item.completed", item: { id: "i2", type: "reasoning", text: "not the agent's words" } },
      { type: "item.completed", item: { id: "i3", type: "agent_message", text: "Fixed it; all tests pass.\n\nDONE" } },
      { type: "item.completed", item: { id: "i4", type: "agent_message", text: "" } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    const said = events.filter((e) => e.kind === "assistant");
    // One per non-empty message, in the Claude parser's shape: the words in
    // `payload.text` and no `parentToolUseId`, which is what `cycleOutputs`
    // checks to tell the main thread from a delegated turn.
    assert.deepEqual(
      said.map((e) => e.payload),
      [{ text: "Reading the parser first." }, { text: "Fixed it; all tests pass.\n\nDONE" }],
    );
    assert.equal(acc.finalText, "Fixed it; all tests pass.\n\nDONE");

    const cycles = cycleOutputs([
      { runId: "r", ts: 1, kind: "iteration", payload: { n: 1, prompt: "go", resuming: null } },
      ...events,
    ]);
    assert.deepEqual(
      cycles.map((c) => [c.n, c.text]),
      [[1, "Fixed it; all tests pass.\n\nDONE"]],
    );
  });

  it("takes the last agent message as the cycle's last word", () => {
    const { acc } = run([
      { type: "item.completed", item: { type: "agent_message", text: "thinking" } },
      { type: "item.completed", item: { type: "reasoning", text: "ignored" } },
      { type: "item.completed", item: { type: "agent_message", text: "DONE" } },
      { type: "item.completed", item: { type: "error", message: "a tool failed" } },
    ]);
    // Last write wins: the `DONE` contract is read against the last thing the
    // agent said, and an earlier message winning would end a run mid-thought.
    assert.equal(acc.finalText, "DONE");
    // An item-level error is a notice, not a verdict, so it latches only where
    // nothing has been said and never sets `isError`.
    assert.equal(acc.apiError, "a tool failed");
    assert.equal(acc.isError, false);
  });

  it("reports an unrecognised event once per type, not once per line", () => {
    const { acc, logs } = run([
      { type: "turn.started" },
      { type: "item.updated" },
      { type: "thread.compacted", detail: 1 },
      { type: "thread.compacted", detail: 2 },
      { type: "thread.compacted", detail: 3 },
      { type: "turn.interrupted" },
    ]);
    // The known-and-ignored types are named in the parser rather than left to
    // the default, so they do not drown the log the moment one arrives.
    assert.deepEqual([...acc.unknownEventTypes].sort(), [
      "thread.compacted",
      "turn.interrupted",
    ]);
    assert.equal(logs.length, 2);
    assert.equal(logs.every((l) => l.includes("does not recognise")), true);
    assert.equal(
      logs.some((l) => l.includes('"thread.compacted"')),
      true,
    );
  });

  /**
   * A Codex cycle's tool items reach the log and the touched-files scan in the
   * Claude vocabulary those readers were written against. Every miss is
   * silent: a Codex run's log reads as an agent that did nothing, its Files tab
   * is empty beside a diff, and a stack's invocation count stays at zero.
   *
   * The items are the ones the pinned 0.153.4 printed on 2026-10-07 for a
   * file edit, a passing and a failing command and a passing and a failing
   * MCP call, with only the ids shortened.
   */
  const MEASURED = {
    addA: {
      id: "item_1",
      type: "file_change",
      changes: [{ path: "/w/repo/a.txt", kind: "add" }],
      status: "completed",
    },
    editAndAdd: {
      id: "item_2",
      type: "file_change",
      changes: [
        { path: "/w/repo/a.txt", kind: "update" },
        { path: "/w/repo/b.txt", kind: "add" },
      ],
      status: "completed",
    },
    lsStarted: {
      id: "item_3",
      type: "command_execution",
      command: "/bin/bash -lc ls",
      aggregated_output: "",
      exit_code: null,
      status: "in_progress",
    },
    ls: {
      id: "item_3",
      type: "command_execution",
      command: "/bin/bash -lc ls",
      aggregated_output: "a.txt\nb.txt\n",
      exit_code: 0,
      status: "completed",
    },
    catMissing: {
      id: "item_4",
      type: "command_execution",
      command: "/bin/bash -lc 'cat does-not-exist.txt'",
      aggregated_output: "cat: does-not-exist.txt: No such file or directory\n",
      exit_code: 1,
      status: "failed",
    },
    echo: {
      id: "item_5",
      type: "mcp_tool_call",
      server: "probe",
      tool: "echo",
      arguments: { text: "hi" },
      result: { content: [{ type: "text", text: "echo: hi" }], structured_content: null },
      error: null,
      status: "completed",
    },
    boom: {
      id: "item_6",
      type: "mcp_tool_call",
      server: "probe",
      tool: "boom",
      arguments: {},
      result: {
        content: [{ type: "text", text: "boom failed on purpose" }],
        structured_content: null,
      },
      error: null,
      status: "failed",
    },
  };

  it("reads each measured item in the Claude log's tool names", () => {
    assert.deepEqual(readCodexItem(MEASURED.addA, true), {
      kind: "tool",
      calls: [{ name: "Write", input: { file_path: "/w/repo/a.txt" } }],
      failure: null,
    });
    // One patch over two files is two calls, so each path is a touched file.
    const multi = readCodexItem(MEASURED.editAndAdd, true);
    assert.equal(multi.kind, "tool");
    assert.deepEqual(multi.kind === "tool" && multi.calls, [
      { name: "Edit", input: { file_path: "/w/repo/a.txt" } },
      { name: "Write", input: { file_path: "/w/repo/b.txt" } },
    ]);
    assert.deepEqual(readCodexItem(MEASURED.ls, true), {
      kind: "tool",
      calls: [{ name: "Bash", input: { command: "ls" } }],
      failure: null,
    });
    assert.deepEqual(readCodexItem(MEASURED.echo, true), {
      kind: "tool",
      calls: [{ name: "mcp__probe__echo", input: { text: "hi" } }],
      failure: null,
    });
    assert.deepEqual(readCodexItem({ type: "reasoning", text: "x" }, true), { kind: "ignored" });
    assert.deepEqual(readCodexItem({ type: "patch_preview" }, true), { kind: "unknown" });
  });

  it("reads a failed command and a failed MCP call as failures, and a started item as none", () => {
    const cat = readCodexItem(MEASURED.catMissing, true);
    assert.deepEqual(cat.kind === "tool" && cat.failure, {
      name: "Bash",
      command: "cat does-not-exist.txt",
      text: "cat: does-not-exist.txt: No such file or directory",
    });
    // `error` is null on the measured failure, and the words are in the result.
    const boom = readCodexItem(MEASURED.boom, true);
    // `toolArgs` says nothing for a call with no arguments, as it does for a
    // Claude tool called with none.
    assert.deepEqual(boom.kind === "tool" && boom.failure, {
      name: "mcp__probe__boom",
      command: "",
      text: "boom failed on purpose",
    });
    // A non-zero exit fails a command even under a status this build does not
    // know, and an MCP error fails a call whatever its status says.
    const exitOnly = readCodexItem({ ...MEASURED.catMissing, status: "done", aggregated_output: "" }, true);
    assert.equal(exitOnly.kind === "tool" && exitOnly.failure?.text, "exit code 1");
    const errored = readCodexItem(
      { ...MEASURED.echo, error: { message: "requires approval" } },
      true,
    );
    assert.equal(errored.kind === "tool" && errored.failure?.text, "requires approval");
    // Only a completed item can have failed.
    assert.equal(readCodexItem(MEASURED.lsStarted, false).kind === "tool", true);
    const started = readCodexItem({ ...MEASURED.catMissing, status: "in_progress" }, false);
    assert.equal(started.kind === "tool" && started.failure, null);
  });

  it("unwraps the shell the CLI puts round a command, and keeps one it cannot read", () => {
    assert.equal(unwrapCodexShell("/bin/bash -lc ls"), "ls");
    assert.equal(unwrapCodexShell("/bin/bash -lc 'cat does-not-exist.txt'"), "cat does-not-exist.txt");
    // The quoting a POSIX shell uses for a single quote inside single quotes.
    assert.equal(unwrapCodexShell(`/bin/bash -lc 'echo '"'"'hi'"'"''`), "echo 'hi'");
    assert.equal(unwrapCodexShell('bash -lc "echo \\"x\\""'), 'echo "x"');
    // Not one word, an unclosed quote, or no wrapper at all: left as it was.
    assert.equal(unwrapCodexShell("/bin/bash -lc ls -la"), "ls -la");
    assert.equal(unwrapCodexShell("/bin/bash -lc 'unclosed"), "'unclosed");
    assert.equal(unwrapCodexShell("npm test"), "npm test");
  });

  it("writes each call once, at first sight, and each failure on completion", () => {
    const runId = insertRun();
    const acc = fresh();
    const lines = [
      { type: "item.started", item: { ...MEASURED.addA, status: "in_progress" } },
      { type: "item.completed", item: MEASURED.addA },
      { type: "item.completed", item: MEASURED.editAndAdd },
      { type: "item.started", item: MEASURED.lsStarted },
      { type: "item.completed", item: MEASURED.ls },
      { type: "item.started", item: { ...MEASURED.catMissing, status: "in_progress", exit_code: null } },
      { type: "item.completed", item: MEASURED.catMissing },
      { type: "item.completed", item: MEASURED.echo },
      { type: "item.completed", item: MEASURED.boom },
      { type: "item.completed", item: { id: "item_9", type: "agent_message", text: "DONE" } },
    ];
    for (const line of lines) parseLine(runId, JSON.stringify(line), acc, () => {});
    const events = runEvents(runId).events;
    const tools = events
      .filter((e) => e.kind === "tool")
      .map((e) => {
        const p = e.payload as { name: string; input: Record<string, unknown> };
        return `${p.name} ${String(p.input.file_path ?? p.input.command ?? JSON.stringify(p.input))}`;
      });
    // Started-then-completed is one call, not two; a two-file patch is two.
    assert.deepEqual(tools, [
      "Write /w/repo/a.txt",
      "Edit /w/repo/a.txt",
      "Write /w/repo/b.txt",
      "Bash ls",
      "Bash cat does-not-exist.txt",
      'mcp__probe__echo {"text":"hi"}',
      "mcp__probe__boom {}",
    ]);
    const failures = events
      .filter((e) => e.kind === "tool_error")
      .map((e) => (e.payload as { name: string; toolUseId: string }).name);
    assert.deepEqual(failures, ["Bash", "mcp__probe__boom"]);
    // The agent's words are still the cycle's last word, untouched by the rest.
    assert.equal(acc.finalText, "DONE");
    assert.equal(acc.apiError, null);
  });

  it("reports an item type it cannot read once per cycle, and reads the rest", () => {
    const runId = insertRun();
    const acc = fresh();
    for (const line of [
      { type: "item.started", item: { id: "x1", type: "patch_preview" } },
      { type: "item.completed", item: { id: "x1", type: "patch_preview" } },
      { type: "item.completed", item: MEASURED.ls },
    ]) {
      parseLine(runId, JSON.stringify(line), acc, () => {});
    }
    assert.deepEqual([...acc.unknownEventTypes], ["item:patch_preview"]);
    const events = runEvents(runId).events;
    assert.equal(events.filter((e) => e.kind === "log").length, 1);
    assert.equal(events.filter((e) => e.kind === "tool").length, 1);
  });

  it("logs a line that is not JSON as itself", () => {
    // Stdout under `--json` was measured to be pure JSONL, so this branch means
    // the format changed rather than that a log line got mixed in. The bytes
    // are the only evidence there is, which is why they are logged verbatim
    // rather than summarised.
    const runId = insertRun();
    const acc = fresh();
    parseLine(runId, "Reading additional input from stdin", acc, () => {});
    const logs = runEvents(runId).events.map(
      (e) => (e.payload as { message: string }).message,
    );
    assert.deepEqual(logs, ["Reading additional input from stdin"]);
    assert.equal(acc.sawResult, false);
  });
});

/**
 * The Claude parser, on the one shape it has no branch for.
 *
 * `handleStreamLine` tests `assistant`, `user`, `result` and `system` and used
 * to let a fifth type fall off the end of the function — no log line, no
 * counter, no `raw` payload kept. That is the parser on nearly every cycle this
 * app runs: `runs.provider` is written only by `POST /api/runs`, so a workflow
 * node, a chat proposal and a reopened run all arrive here as `null`, and
 * `selectCycleAdapter` answers Claude for `null`.
 *
 * Two cases, because the failure has two halves and fixing one badly creates
 * the other:
 *
 * **The drop must be visible.** A pinned CLI that renames a top-level type
 * takes with it whatever that event carried, and a cycle with no cost, no
 * session id and no stop reason renders on every page in this app as a cycle
 * that simply had nothing to say.
 *
 * **Visible must not mean fatal, or a flood.** An unrecognised type can arrive
 * on every chunk of every concurrent run, so it is bounded to one line per
 * distinct type per cycle — and the events around it must still parse, because
 * a parser that threw on a rename would turn a cosmetic provider change into
 * every run on the box failing.
 */
describe("handleStreamLine on an unrecognised event type", () => {
  const { parseLine } = selectCycleAdapter(null);

  const fresh = () =>
    ({
      costUSD: 0,
      resumedLedger: null,
      tokens: 0,
      contextTokens: 0,
      sessionId: null,
      finalText: "",
      isError: false,
      subagentNames: new Map(),
      toolCalls: new Map(),
      unknownEventTypes: new Set(),
      sawResult: false,
      subtype: null,
      resultTurns: null,
      apiError: null,
      stderrTail: "",
    }) as Parameters<typeof parseLine>[2];

  let seq = 0;

  const insertRun = (): string => {
    const id = `claude-parse-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at)
         VALUES (?, ?, 'do the thing', 'running', '{}', 1, 0, ?)`,
      )
      .run(id, `${ws}/Other`, Date.now() + seq);
    return id;
  };

  const run = (lines: unknown[]) => {
    const runId = insertRun();
    const acc = fresh();
    for (const line of lines) {
      parseLine(runId, JSON.stringify(line), acc, () => {});
    }
    return {
      acc,
      logs: runEvents(runId).events.flatMap((e) =>
        e.kind === "log" ? [String((e.payload as { message: string }).message)] : [],
      ),
    };
  };

  it("reports an unrecognised event once per type, not once per line", () => {
    const { acc, logs } = run([
      { type: "stream_event", event: 1 },
      { type: "stream_event", event: 2 },
      { type: "stream_event", event: 3 },
      { type: "control_response" },
    ]);
    assert.deepEqual([...acc.unknownEventTypes].sort(), [
      "control_response",
      "stream_event",
    ]);
    assert.equal(logs.length, 2);
    assert.equal(
      logs.every((l) => l.includes("does not recognise")),
      true,
    );
    assert.equal(
      logs.some((l) => l.includes('"stream_event"')),
      true,
    );
    // The CLI it names is the one that was actually spawned. The Codex parser
    // says "Codex" from the same function; an operator holding one of these
    // lines has to be able to tell which pin moved.
    assert.equal(
      logs.every((l) => l.includes("Claude Code")),
      true,
    );
  });

  it("keeps parsing the types it does know around one it does not", () => {
    const { acc, logs } = run([
      { type: "system", subtype: "init", session_id: "sess-1" },
      { type: "tool_permission_request", session_id: "sess-1" },
      {
        type: "result",
        subtype: "success",
        session_id: "sess-1",
        total_cost_usd: 0.25,
        usage: { input_tokens: 100, output_tokens: 10 },
        result: "all done",
      },
    ]);
    // Nothing threw, and every figure the cycle is accounted by still landed.
    assert.equal(acc.sessionId, "sess-1");
    assert.equal(acc.sawResult, true);
    assert.equal(acc.costUSD, 0.25);
    assert.equal(acc.tokens, 110);
    assert.equal(acc.subtype, "success");
    assert.equal(acc.finalText, "all done");
    assert.equal(acc.isError, false);
    assert.deepEqual([...acc.unknownEventTypes], ["tool_permission_request"]);
    assert.equal(
      logs.filter((l) => l.includes("does not recognise")).length,
      1,
    );
  });

  it("files one durable ops event per distinct type, not one per cycle", () => {
    // The run's log answers "what went wrong with *this* run"; it cannot answer
    // "when did this start", because `run_events` cascades with the run and
    // expires at 30 days. That is what the `ops_events` row is for — and why it
    // is bounded per *process* rather than per cycle: the table is capped at 500
    // rows, so a per-cycle writer would evict every restart record on the box.
    run([{ type: "uf_test_novel_event" }]);
    run([{ type: "uf_test_novel_event" }]);
    run([{ type: "uf_test_novel_event" }]);

    const filed = recentOpsEvents(50, "stream.unknown_event").filter(
      (e) => e.detail.type === "uf_test_novel_event",
    );
    assert.equal(filed.length, 1);
    assert.equal(filed[0].level, "warn");
    assert.equal(filed[0].detail.cli, "Claude Code");
  });

  // `rate_limit_event` has no consumer since the provider-reported card was
  // removed, but the provider still emits it on most turns — so the branch that
  // ignores it is what this pins. Delete that branch and every run files a
  // routine event as a vocabulary the app has lost, silently and repeatedly.
  it("does not file the rate-limit event as a vocabulary it has lost", () => {
    // Reset instants relative to now, in epoch *seconds* as the wire carries
    // them, so the shape is the one the provider actually sends.
    const inAnHour = Math.floor(Date.now() / 1000) + 3600;
    const { acc, logs } = run([
      {
        type: "rate_limit_event",
        session_id: "sess-rl",
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          unifiedWindows: {
            five_hour: { utilization: 0.15, resetsAt: inAnHour },
            seven_day: { utilization: 0.06, resetsAt: inAnHour + 86_400 },
          },
        },
      },
    ]);
    assert.deepEqual([...acc.unknownEventTypes], []);
    assert.equal(logs.filter((l) => l.includes("does not recognise")).length, 0);
  });

  // The lines are 2.1.319's own, off a `--resume` of a session whose deferred
  // tool call can run again (scripts/cli-capture plan e4, cycle D4, driven with
  // `--include-hook-events` as `buildArgs` passes it): the `hook_response` the
  // app stores, then the same hook's result a second time as a top-level
  // `attachment`, bracketed by `command_lifecycle` frames. Only the
  // `command` path is shortened.
  const DEFERRED_SESSION = "6f856e2a-112b-4f9c-b6e9-87acb12d3862";
  const hookResponse = {
    type: "system",
    subtype: "hook_response",
    hook_id: "ee046b36-cfdb-4bf2-89eb-83a06cb63f03",
    hook_name: "PreToolUse:mcp__dsrv__ping",
    hook_event: "PreToolUse",
    output: "hook stderr line\n",
    stdout: "",
    stderr: "hook stderr line\n",
    exit_code: 0,
    outcome: "success",
    uuid: "aee9c4b4-ff37-45ad-b6d5-1f1f6b6ff40a",
    session_id: DEFERRED_SESSION,
  };
  const hookAttachment = {
    attachment: {
      type: "hook_success",
      hookName: "PreToolUse:mcp__dsrv__ping",
      toolUseID: "toolu_stub_1",
      hookEvent: "PreToolUse",
      content: "",
      stdout: "",
      stderr: "hook stderr line\n",
      exitCode: 0,
      command: "/scripts/cli-capture/defer-hook.sh",
      durationMs: 7,
    },
    type: "attachment",
    uuid: "62ca8448-b017-411f-9efe-09983c1b35f6",
    timestamp: "2026-11-09T00:52:58.126Z",
    session_id: DEFERRED_SESSION,
    parent_tool_use_id: null,
  };
  const lifecycle = (state: string) => ({
    type: "command_lifecycle",
    command_uuid: "e87b21c4-3eb3-4ab3-b20e-303e1fa090b0",
    state,
    uuid: "837fb77e-3c48-4cb4-8fbb-cc7e3025f273",
    session_id: DEFERRED_SESSION,
  });

  // Two frames that carry no cost, no session change and no stop reason and
  // arrive on every resume that retries a deferred call. Delete either branch
  // and each such cycle logs an "unrecognised event" naming the CLI's own
  // framing, and files an `ops_events` row for it once per boot — a warning
  // that cries wolf is how the real one is missed.
  it("does not file a command_lifecycle frame or a hook_success attachment as a vocabulary it has lost", () => {
    const { acc, logs } = run([
      lifecycle("started"),
      hookResponse,
      hookAttachment,
      lifecycle("completed"),
      lifecycle("cancelled"),
    ]);
    assert.deepEqual([...acc.unknownEventTypes], []);
    assert.equal(logs.filter((l) => l.includes("does not recognise")).length, 0);
  });

  // The attachment's `stdout` and `stderr` are nested, where `clipHookEvent`
  // reads only a hook event's own top-level fields, so storing it would keep a
  // second, unclipped copy of what the `hook_response` already holds clipped.
  // What is pinned is that the one record of the hook is still there.
  it("still stores the hook_response the attachment repeats, and nothing for the attachment", () => {
    const runId = insertRun();
    const acc = fresh();
    for (const line of [lifecycle("started"), hookResponse, hookAttachment]) {
      parseLine(runId, JSON.stringify(line), acc, () => {});
    }
    const messages = runEvents(runId).events.map(
      (e) => (e.payload as { message?: string }).message,
    );
    assert.deepEqual(messages, ["system:hook_response"]);
  });

  // Dropped by the one subtype measured, not by the type: the CLI describes
  // `attachment` as an internal union with its wire shape still pending, and a
  // subtype nobody has looked at — a hook that blocked, an at-mentioned file —
  // is exactly what the unrecognised-event line exists to surface.
  it("still files an attachment of a subtype nobody has measured", () => {
    const { acc, logs } = run([
      { ...hookAttachment, attachment: { type: "queued_command", prompt: "x" } },
      { ...hookAttachment, attachment: "not an object" },
    ]);
    assert.deepEqual([...acc.unknownEventTypes], ["attachment"]);
    assert.equal(logs.filter((l) => l.includes("does not recognise")).length, 1);
  });

  // The sentence a failed `result` gives for itself, which the stop reason of a
  // cycle that failed on its exit code quotes. `errors` is an array of strings
  // on the error variants of the 2.1.319 result schema and the refused resume
  // is the one measured carrier: `scripts/cli-capture` plan e5, cycle 2.
  describe("the sentence off a result that says it failed", () => {
    const refusedResume = {
      type: "result",
      subtype: "error_during_execution",
      duration_ms: 0,
      duration_api_ms: 0,
      is_error: true,
      num_turns: 0,
      stop_reason: null,
      session_id: "00000000-0000-4000-8000-000000000000",
      total_cost_usd: 0,
      permission_denials: [],
      errors: ["No conversation found with session ID: 00000000-0000-4000-8000-000000000000"],
      result_index: 0,
    };

    it("reads it from errors when the result has no result string", () => {
      const { acc } = run([refusedResume]);
      assert.equal(
        acc.errorText,
        "No conversation found with session ID: 00000000-0000-4000-8000-000000000000",
      );
      // Only the text is taken: whether the cycle failed is still the subtype's
      // and the exit code's to say, as before.
      assert.equal(acc.isError, true);
      assert.equal(acc.resultTurns, 0);
    });

    it("prefers a result string, as the deferred-call refusal carries", () => {
      const { acc } = run([
        {
          ...refusedResume,
          subtype: "success",
          result: "mcp__dsrv__ping isn't available, so its deferred call didn't run.",
          errors: ["ignored"],
        },
      ]);
      assert.equal(acc.errorText, "mcp__dsrv__ping isn't available, so its deferred call didn't run.");
    });

    // More than one entry is unmeasured, so what is pinned is that none is lost
    // and that a build which moves the field cannot break the cycle that carried it.
    it("joins several entries, skips what is not a string, and clips what is long", () => {
      assert.equal(
        run([{ ...refusedResume, errors: ["first", 7, null, "  ", "second\nline"] }]).acc.errorText,
        "first second line",
      );
      const long = run([{ ...refusedResume, errors: ["x".repeat(5_000)] }]).acc.errorText;
      assert.ok(long !== null && long.length < 1_000 && long.endsWith("…"), String(long?.length));
      for (const errors of [[], "not an array", null, [42]]) {
        assert.equal(run([{ ...refusedResume, errors }]).acc.errorText ?? null, null);
      }
    });

    it("reads nothing off a result that does not say it failed", () => {
      const { acc } = run([{ ...refusedResume, is_error: false }]);
      assert.equal(acc.errorText ?? null, null);
    });
  });
});

/**
 * Each of the three parsers, on a line that is JSON and not an event.
 *
 * `JSON.parse` answers `null`, a number, a string or an array for such a line,
 * and every parser read `ev.type` off the answer next. That throws on `null`, in
 * the stdout handler, where nothing caught it: the rest of the chunk went
 * unread, the cycle's `result` with it when they shared one. The others did not
 * throw and were filed as an event type with no name. All three parsers are
 * pinned, because the guard is one shared function and a parser that stops
 * calling it reopens the fault for its own provider alone. The line is kept as
 * the bytes it is, the way a line that is not JSON is.
 */
describe("a stream line that is JSON but not an event", () => {
  let seq = 0;
  for (const provider of [null, "codex", "local"] as const) {
    it(`is logged as it is and skipped by the ${provider ?? "Claude"} parser`, () => {
      const { parseLine } = selectCycleAdapter(provider);
      const runId = `not-an-event-${provider ?? "claude"}-${++seq}`;
      db()
        .prepare(
          `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at)
           VALUES (?, ?, 'do the thing', 'running', '{}', 1, 0, ?)`,
        )
        .run(runId, `${ws}/Other`, Date.now() + seq);
      const acc = {
        costUSD: 0,
        resumedLedger: null,
        tokens: 0,
        contextTokens: 0,
        sessionId: null,
        finalText: "",
        isError: false,
        subagentNames: new Map(),
        toolCalls: new Map(),
        unknownEventTypes: new Set(),
        sawResult: false,
        subtype: null,
        resultTurns: null,
        apiError: null,
        errorText: null,
        stderrTail: "",
      } as Parameters<typeof parseLine>[2];
      const lines = ["null", "42", '"text"', "[1,2]"];
      for (const line of lines) {
        assert.doesNotThrow(() => parseLine(runId, line, acc, () => {}), `the line ${line} threw`);
      }
      const logged = runEvents(runId).events.flatMap((e) =>
        e.kind === "log" ? [String((e.payload as { message: string }).message)] : [],
      );
      assert.deepEqual(logged, lines, "each line is on the log as the bytes it was, and nothing else");
      assert.deepEqual([...acc.unknownEventTypes], [], "a line that is not an event is not an event type");
    });
  }
});

/**
 * What the next cycle is told about the last one's background tasks, end to end:
 * the CLI's own stream lines through `handleStreamLine` into the log, and the
 * log back out through `previousCycleStoppedTasksNotice`.
 *
 * The unit cases for the note's wording are in `backgroundWork.test.ts` over
 * hand-built events. What only a database can get wrong is the boundary — which
 * rows count as "the previous cycle" — and both ways of getting it wrong are
 * silent. Too wide and every later cycle is told again about tasks from three
 * cycles ago, which reads as work that keeps dying; too narrow and the one cycle
 * that needed the note never gets it. The lines are the stub-server measurement's
 * (`docs/verification/run-lifecycle-background-work.md`), the CLI's own shapes.
 */
describe("the previous cycle's stopped background tasks, read back from the log", () => {
  const { parseLine } = selectCycleAdapter(null);
  const fresh = () =>
    ({
      costUSD: 0,
      resumedLedger: null,
      tokens: 0,
      contextTokens: 0,
      sessionId: null,
      finalText: "",
      isError: false,
      subagentNames: new Map(),
      toolCalls: new Map(),
      unknownEventTypes: new Set(),
      sawResult: false,
      subtype: null,
      resultTurns: null,
      apiError: null,
      stderrTail: "",
    }) as Parameters<typeof parseLine>[2];

  let seq = 0;
  const insertRun = (): string => {
    const id = `bg-notice-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at)
         VALUES (?, ?, 'do the thing', 'running', '{}', 1, 0, ?)`,
      )
      .run(id, `${ws}/Other`, Date.now() + seq);
    return id;
  };

  /** What `startRun` writes when it builds a cycle's prompt, before the spawn. */
  const startCycle = (runId: string) =>
    db()
      .prepare(
        "INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, 'iteration', '{}')",
      )
      .run(runId, Date.now());

  const feed = (runId: string, lines: unknown[]) => {
    const acc = fresh();
    for (const line of lines) parseLine(runId, JSON.stringify(line), acc, () => {});
  };

  const sub = (id: string, description: string) => [
    {
      type: "system",
      subtype: "task_started",
      task_id: id,
      tool_use_id: `toolu_${id}`,
      description,
      subagent_type: "general-purpose",
      is_backgrounded: true,
      task_type: "local_agent",
    },
  ];
  const killedAtCeiling = (id: string, description: string) => [
    { type: "system", subtype: "task_updated", task_id: id, patch: { status: "killed", end_time: 1 } },
    {
      type: "system",
      subtype: "task_notification",
      task_id: id,
      tool_use_id: `toolu_${id}`,
      status: "stopped",
      output_file: `/tmp/tasks/${id}.output`,
      summary: description,
    },
  ];

  it("names a sub-agent the CLI killed at its ceiling", () => {
    const runId = insertRun();
    startCycle(runId);
    feed(runId, [...sub("a1", "bg sleeper"), ...killedAtCeiling("a1", "bg sleeper")]);
    const note = previousCycleStoppedTasksNotice(runId);
    assert.ok(note, "a sub-agent killed at the ceiling produced no note");
    assert.match(note, /bg sleeper/);
    assert.match(note, /\/tmp\/tasks\/a1\.output/);
  });

  it("says nothing about a run with no iteration yet, or no background task", () => {
    assert.equal(previousCycleStoppedTasksNotice(insertRun()), null);
    const runId = insertRun();
    startCycle(runId);
    feed(runId, [{ type: "system", subtype: "init", session_id: "s" }]);
    assert.equal(previousCycleStoppedTasksNotice(runId), null);
  });

  it("says nothing about a task that completed", () => {
    const runId = insertRun();
    startCycle(runId);
    feed(runId, [
      ...sub("b1", "finished fine"),
      { type: "system", subtype: "task_updated", task_id: "b1", patch: { status: "completed", end_time: 1 } },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "b1",
        status: "completed",
        output_file: "/tmp/tasks/b1.output",
        summary: "done",
      },
    ]);
    assert.equal(previousCycleStoppedTasksNotice(runId), null);
  });

  it("reads the cycle that just ended, and not the one before it", () => {
    const runId = insertRun();
    startCycle(runId);
    feed(runId, [...sub("c1", "first cycle's task"), ...killedAtCeiling("c1", "first cycle's task")]);
    // The next cycle's prompt is built here, and is told about c1 …
    assert.match(previousCycleStoppedTasksNotice(runId) ?? "", /first cycle's task/);
    // … and its own `iteration` event moves the boundary, so the cycle after
    // that one is not told again about work that was never its predecessor's.
    startCycle(runId);
    feed(runId, [{ type: "system", subtype: "init", session_id: "s" }]);
    assert.equal(previousCycleStoppedTasksNotice(runId), null);
    // And a task that dies in the second cycle is reported for the second alone.
    feed(runId, [...sub("c2", "second cycle's task"), ...killedAtCeiling("c2", "second cycle's task")]);
    const note = previousCycleStoppedTasksNotice(runId) ?? "";
    assert.match(note, /second cycle's task/);
    assert.doesNotMatch(note, /first cycle's task/);
  });

  it("never reads another run's tasks", () => {
    const other = insertRun();
    startCycle(other);
    feed(other, [...sub("d1", "somebody else's"), ...killedAtCeiling("d1", "somebody else's")]);
    const runId = insertRun();
    startCycle(runId);
    assert.equal(previousCycleStoppedTasksNotice(runId), null);
  });

  /**
   * A follow-up is sent alone, so whatever writes one decides whether the note
   * reaches the cycle it was for — and the next `iteration` event moves the
   * boundary, so a note that cycle does not carry is never given at all. Each
   * case writes the row through the real door and builds the prompt the way the
   * loop does, from `runs.follow_up` and the log.
   */
  describe("handed to a pick-up nobody typed", () => {
    /** A run whose one cycle ended with a sub-agent the CLI killed at its ceiling. */
    const endedWith = (status: RunStatus, extra: Record<string, number> = {}): string => {
      const runId = insertRun();
      startCycle(runId);
      feed(runId, [...sub("p1", "bg sleeper"), ...killedAtCeiling("p1", "bg sleeper")]);
      db()
        .prepare(
          `UPDATE runs SET status = ?, session_id = 'sess-1', iterations = 1, max_iterations = 5,
                           budget = '{"maxIterations":5}', reported_done = ?, restart_closed = ?,
                           work_dir = folder, finished_at = ?
           WHERE id = ?`,
        )
        .run(status, extra.reportedDone ?? 0, extra.restartClosed ?? 0, Date.now(), runId);
      // `insertRun` leaves its rows `running` in this folder, so the
      // `promoteQueued` a pick-up ends in has nothing to start; this one makes
      // that true whatever ran before.
      insertRun();
      return runId;
    };

    /** The next cycle's prompt, from the row and the log, as `startRun` builds it. */
    const nextCycleOf = (runId: string): string => {
      const row = getRun(runId)!;
      return nextPrompt({
        sessionId: row.session_id,
        followUp: row.follow_up,
        justRetriggered: false,
        task: row.prompt,
        isolationPreamble: null,
        priorCycles: row.iterations,
        worktreeBranch: null,
        continuedFrom: null,
        continuedWork: "READ-FIRST",
        priorReads: null,
        vaultPointer: null,
        projectNote: null,
        continuation: "CONTINUE",
        donePushback: "PUSHBACK",
        validation: null,
        secondGuess: null,
        backgroundNotice: previousCycleStoppedTasksNotice(runId),
        endsOnDone: false,
      });
    };

    const pickedUp = (runId: string, note?: string): string => {
      const outcome = reopenRun(runId, { maxIterations: 5 }, note);
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.equal(getRun(runId)!.status, "queued", "the fixture's folder was free, so it ran");
      const prompt = nextCycleOf(runId);
      stopRun(runId);
      return prompt;
    };

    const namesTheTaskOnce = (prompt: string) => {
      assert.match(prompt, /bg sleeper/, `the prompt sent was:\n${prompt.slice(0, 300)}`);
      assert.equal(prompt.split("bg sleeper").length - 1, 1, "the note was given twice");
    };

    it("goes ahead of the needs-review pick-up notice", () => {
      const prompt = pickedUp(endedWith("needs-review"));
      namesTheTaskOnce(prompt);
      assert.match(prompt, /picked this run back up/);
    });

    it("goes ahead of the notice that a restart cut the cycle", () => {
      const prompt = pickedUp(endedWith("failed", { restartClosed: 1 }));
      namesTheTaskOnce(prompt);
      assert.match(prompt, /server restarted/);
    });

    it("goes ahead of the pushback a DONE run is picked up with", () => {
      const runId = endedWith("completed", { reportedDone: 1 });
      const prompt = pickedUp(runId);
      namesTheTaskOnce(prompt);
      assert.ok(
        prompt.endsWith(getSettings().donePushbackPrompt),
        `the pushback is not the instruction the turn ends on:\n${prompt}`,
      );
    });

    it("goes ahead of what a run resumed from a stack wait is told", () => {
      const runId = endedWith("waiting-for-stack");
      // Attached to no request, which the release resumes rather than keeping
      // waiting for ever: what it writes is the subject here, not the decision.
      assert.deepEqual(releaseStackWaits([]), { released: 1, waiting: 0 });
      assert.equal(getRun(runId)!.status, "queued");
      const prompt = nextCycleOf(runId);
      stopRun(runId);
      namesTheTaskOnce(prompt);
      assert.match(prompt, /no longer on record/);
    });

    it("leaves a note the operator typed verbatim", () => {
      const runId = endedWith("needs-review");
      const prompt = pickedUp(runId, "  Only touch README.md  ");
      assert.equal(prompt, "Only touch README.md");
    });
  });
});

/**
 * Which context-shaping variables reached the agent.
 *
 * `18-implementation-sketch.md` costed this phase as "a `log()` call beside an
 * existing one" and said it earned no test on that basis. It grew one branch
 * that changes the answer, so it earns the two cases that pin the branch and
 * nothing else.
 *
 * **Blank is unset**, and getting it wrong is silent in the direction the
 * environment doc warns about: compose renders every optional variable as
 * `${VAR:-}`, so a blank string counted as "set" would put a line naming seven
 * empty variables on every run of every stock install — a permanent notice
 * about a configuration nobody made, which is how a real one stops being read.
 */
describe("contextShapingEnv", () => {
  it("treats a blank value as unset, the way compose renders one", () => {
    assert.deepEqual(
      contextShapingEnv({ DISABLE_AUTO_COMPACT: "", MAX_THINKING_TOKENS: undefined }),
      [],
    );
  });

  it("names what an operator actually set, and only that", () => {
    assert.deepEqual(
      contextShapingEnv({
        MAX_THINKING_TOKENS: "31999",
        PATH: "/usr/bin",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      }),
      [
        { key: "MAX_THINKING_TOKENS", value: "31999" },
        { key: "CLAUDE_CODE_MAX_CONTEXT_TOKENS", value: "200000" },
      ],
    );
  });
});

/**
 * What a compaction took, classified off the argv that put it there.
 *
 * It earns a test on `agentSpend`'s grounds — a pure classifier whose every
 * failure is silent — and the failures point three different ways.
 *
 * **Drift** is the one this file is the right home for, and the reason these
 * cases run `buildArgs` rather than hand-written argv. The classification is a
 * reading of `buildArgs`' output, so the first flag added there that carries
 * text into the window would otherwise fall out of the record silently: the
 * compaction line would go on listing four things while the run injected five,
 * and nothing throws, nothing fails to typecheck, and the log reads complete.
 * The assertion that no real argv produces an `unclassified` row is what makes
 * that a failed test instead.
 *
 * **A fabricated row** is the opposite and worse. Every `note` here is
 * Anthropic's own documentation, pinned to a CLI version, carrying no
 * measurement — and an operator who reads it as a reading of their own install
 * will trust a row nobody tested. `compactionNotice` is the only thing that says
 * so, so the wording is pinned rather than left to a later edit to soften.
 *
 * **A row in the wrong direction** is the quiet one: the skill *listing* is lost
 * where the skill *bodies* are re-injected, and swapping those two would tell an
 * operator their vault skill survived a compaction when the entry saying it
 * exists did not.
 */
describe("injectionFates", () => {
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    maxRunCostUSD: null,
    maxRunCostFactor: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };

  const fatesOf = (argv: string[]) =>
    Object.fromEntries(injectionFates(argv).map((i) => [i.what, i.fate]));

  /**
   * The anti-drift assertion, run over the widest argv this app emits — every
   * optional flag present at once, so nothing is missed by being absent.
   */
  it("classifies every flag a real spawn emits", () => {
    const args = buildArgs({
      ...base,
      model: "claude-opus-5",
      resumeSessionId: "sess-1",
      isolated: true,
      forwardSubAgentText: true,
      maxRunCostUSD: 10,
      spentGuardUSD: 1,
      effort: "xhigh",
      pluginDirs: ["/workspace/plug"],
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/workspace2" },
      taskboard: { mcpConfigPath: "/run/uf-mcp/run-1/config.json" },
      fileCostNotice: "src/lib/orchestrator.ts — 116k",
      agent: {
        name: "reviewer",
        description: "reviews",
        prompt: "You review.",
        model: null,
      },
      // The sandbox's write set, which the run loop used to push after
      // `buildArgs` returned and which now has to sit before the prompt.
      writableRoots: ["/tmp"],
    });

    const unclassified = injectionFates(args).filter((i) => i.fate === "unclassified");
    assert.deepEqual(
      unclassified.map((i) => i.via),
      [],
      "a flag on a real argv with no row means the compaction record is short by one",
    );
  });

  it("reports a flag it has never been taught rather than dropping it", () => {
    const rows = injectionFates(["--append-user-prompt", "some text"]);
    assert.equal(rows.length, 1, "the unknown flag's own value must not add a second row");
    assert.equal(rows[0].fate, "unclassified");
    assert.equal(rows[0].via, "--append-user-prompt");
  });

  /**
   * The other way `ARGV_ARITY` goes wrong, and the quieter one: a flag it knows
   * but records as taking fewer values than the argv carries. The extra value is
   * then read as a token in its own right — which is how a value became a flag
   * in the first place — so it is reported against the flag it belongs to.
   */
  it("reports a value a known flag's recorded arity did not account for", () => {
    const rows = injectionFates(["--model", "opus", "an-extra-value"]);
    const stray = rows.filter((r) => r.fate === "unclassified");
    assert.equal(stray.length, 1);
    assert.equal(stray[0].via, "--model");
    assert.match(stray[0].what, /an-extra-value/);
  });

  /**
   * Unclassified first, because `log()` cuts at `MAX_LOG_CHARS` and the row that
   * asks somebody to do something is the row that must survive the cut.
   */
  it("puts an unclassified flag ahead of the rows it does know", () => {
    const rows = injectionFates(["-p", "--brand-new-flag", "x", "--", "go"]);
    assert.equal(rows[0].fate, "unclassified");
  });

  it("splits a plugin directory's skill bodies from the listing that names them", () => {
    const args = buildArgs({
      ...base,
      isolated: false,
      vaultSkill: { pluginDir: "/run/uf-skills/vault", vaultPath: "/workspace2" },
    });
    const fates = fatesOf(args);
    assert.equal(fates["skill bodies from /run/uf-skills/vault"], "reinjected");
    assert.equal(
      fates["the listing that told this cycle those skills exist (/run/uf-skills/vault)"],
      "lost",
    );
  });

  it("reports no skills for a cycle spawned without any", () => {
    const rows = injectionFates(buildArgs({ ...base, isolated: false }));
    assert.equal(
      rows.some((i) => i.via === "--plugin-dir"),
      false,
    );
  });

  /**
   * The two notices ride one `--append-system-prompt`, which the vendor table
   * puts in the row that survives unchanged — and the prompt they are *not* on
   * has no row at all, because message history is the thing being summarised.
   * Collapsing those two into one answer is how an operator comes to believe the
   * ending contract is safe.
   */
  it("separates the appended system prompt from the message history", () => {
    const args = buildArgs({ ...base, isolated: true });
    const rows = injectionFates(args);
    const system = rows.find((i) => i.via === "--append-system-prompt");
    const prompt = rows.find((i) => i.via === "-p");
    assert.equal(system?.fate, "survives");
    assert.equal(prompt?.fate, "unknown");
  });

  it("does not mistake the prompt for a variadic tool value", () => {
    // `--disallowedTools` is variadic and the separator is all that stands
    // between its last tool and the prompt, which begins with a dash here as an
    // operator's bullet list does. A scan that ran past `--` would record it as
    // a tool; one that took `-p` for a valued flag would read `--` as the prompt.
    const rows = injectionFates(["-p", "--disallowedTools", "Bash(pkill:*)", "--", "- go"]);
    const prompt = rows.find((i) => i.via === "-p");
    assert.equal(prompt?.fate, "unknown");
    assert.match(prompt?.what ?? "", /\(4 characters\)/);
    assert.equal(
      rows.some((i) => i.fate === "unclassified"),
      false,
    );
  });

  /**
   * The one way the separator goes wrong: a flag pushed after `promptArgs`. The
   * CLI reads it as a second operand and ignores it, so the flag is silently
   * off every cycle — and this record is the only place that can say so.
   */
  it("reports a token after the prompt rather than reading it as a flag", () => {
    const rows = injectionFates(["-p", "--", "go", "--mcp-config", "/run/c.json"]);
    assert.deepEqual(
      rows.filter((i) => i.fate === "unclassified").map((i) => [i.via, i.what]),
      [
        ["--", "a value this function did not expect: --mcp-config"],
        ["--", "a value this function did not expect: /run/c.json"],
      ],
    );
    assert.equal(rows.some((i) => i.via === "--mcp-config"), false);
    assert.match(rows.find((i) => i.via === "-p")?.what ?? "", /\(2 characters\)/);
  });

  it("says a compaction happened, and says the classification is not measured", () => {
    const boundary = {
      sessionId: "sess-1",
      ts: 1,
      trigger: "auto",
      preTokens: 180694,
      postTokens: 17456,
      durationMs: 140432,
      cliVersion: "2.1.226",
    };
    const notice = compactionNotice(boundary, injectionFates(["-p", "--", "go"]));
    assert.match(notice, /compacted this run's conversation \(auto\)/);
    assert.match(notice, /180,694 tokens summarised down to 17,456/);
    assert.match(notice, /140s/);
    // The pin, both versions named, and the word that keeps it a claim about
    // documentation rather than about this install.
    assert.match(notice, new RegExp(`CLI ${SURVIVAL_TABLE_CLI_VERSION}`));
    assert.match(notice, /compacted by 2\.1\.226/);
    assert.match(notice, /hypothesis/);
  });

  /**
   * The one case where the table's own pin is the version that ran. Still
   * documentation and still unmeasured, so the notice must say that too — the
   * matching version removes the version caveat, not the evidence one.
   */
  it("still refuses to call the table a measurement when the versions match", () => {
    const notice = compactionNotice(
      {
        sessionId: "s",
        ts: 1,
        trigger: "auto",
        preTokens: 1,
        postTokens: 1,
        durationMs: 1000,
        cliVersion: SURVIVAL_TABLE_CLI_VERSION,
      },
      [],
    );
    assert.match(notice, /documentation and not a measurement/);
  });
});

/**
 * Covers the per-child write set, and only that.
 *
 * It earns a test on the same grounds `buildArgs` does, and the two ways of
 * being wrong point opposite ways and are both silent. **Too narrow** fails
 * inside a tool call the run loop does not read: a policy denial comes back out
 * of a mount namespace as an ordinary `EACCES` — which is why `sandboxRefusal`
 * deliberately does not match those words — so the whole symptom is a cycle that
 * spent money and wrote nothing. **Too wide** is a boundary that is not there,
 * which is the entire thing this function exists to be, and it reads identically
 * on every page.
 *
 * So the assertions are the three `09-implementation-sketch.md` names, and the
 * middle one is the point of the exercise: the run's own checkout is writable,
 * a **sibling run's** is not, and `CLAUDE_CONFIG_DIR` is, because that is the
 * metering path and forgetting it produces a dashboard of zeros rather than an
 * error.
 *
 * Written against a set, not against a string: an entry is a directory, so
 * "writable" is containment. Asserting `!allowWrite.includes(sibling)` would
 * pass for a set naming the checkout store itself, which holds every concurrent
 * run's worktree and is the exact failure this is about.
 *
 * None of it has been executed against a sandbox. Nothing in this environment
 * can start one (`docs/verification.md`), so what this pins is the set this app
 * asks for — not that the CLI honours it, and not that the confinement covers
 * anything but Bash.
 */
describe("sandboxSettings — what one child may write", () => {
  const repo = `${ws}/RepoOne`;
  const own = `${ws}/.uf-worktrees/repoone-1`;
  const sibling = `${ws}/.uf-worktrees/repoone-2`;
  const store = `${ws}/.uf-worktrees`;

  /** Whether a path falls inside the set, which is what "writable" means here. */
  const writable = (
    policy: ReturnType<typeof sandboxSettings>,
    target: string,
  ): boolean =>
    policy.kind === "confined" &&
    policy.allowWrite.some((p) => target === p || target.startsWith(`${p}${path.sep}`));

  const isolated = sandboxSettings({ kind: "run", workDir: own, repoRoot: repo });

  it("gives an isolated run its own checkout", () => {
    assert.equal(writable(isolated, own), true);
    assert.equal(writable(isolated, `${own}/src/index.ts`), true);
  });

  it("does not give it a concurrent run's checkout", () => {
    // The gap the whole exercise was reached for: measured today, `test -w` on
    // a sibling's worktree passes from inside a run, on a branch somebody will
    // land.
    assert.equal(writable(isolated, sibling), false);
    assert.equal(writable(isolated, `${sibling}/src/index.ts`), false);
    // And not by naming the store either, which would contain every sibling
    // while still not being the sibling's own path.
    assert.equal(writable(isolated, store), false);
  });

  it("keeps the paths a tool call writes without being told to", () => {
    // The two ways this set is wrong are opposite and both silent, and this is
    // the narrow one: a write config of any kind makes the CLI bind `/`
    // read-only, so a path nobody named fails inside a tool call the run loop
    // never reads. `/tmp` is where the CLI puts its own shell snapshots — the
    // first `Bash` call is where that shows up — and the caches are where a
    // first `npm install` or `go build` writes.
    assert.equal(writable(isolated, os.tmpdir()), true);
    assert.equal(writable(isolated, path.join(os.tmpdir(), "cc-socks")), true);
    assert.equal(writable(isolated, path.join(os.homedir(), ".npm")), true);
    // The pinned GOPATH above, not the fallback: this asserts that the variable
    // is what the set follows, which is the half a developer's own `$HOME/go`
    // would otherwise hide.
    assert.equal(
      writable(isolated, path.join(process.env.GOPATH as string, "pkg", "mod")),
      true,
    );
    // And the XDG cache, which uv, pip, node-gyp and swiftc's clang module
    // cache all default to. Named at a depth a real tool writes, since the
    // failure this pins was `.cache/clang/ModuleCache/…` refused on EROFS.
    const xdgCache = path.join(os.homedir(), ".cache");
    assert.equal(writable(isolated, path.join(xdgCache, "uv")), true);
    assert.equal(writable(isolated, path.join(xdgCache, "clang", "ModuleCache")), true);

    // And the resolver gets them too: it is the other child an operator can
    // point at a build command, through `settings.resolveAllowedTools`.
    const resolver = sandboxSettings({
      kind: "assist",
      cwd: own,
      permissionMode: "acceptEdits",
    });
    assert.equal(writable(resolver, os.tmpdir()), true);
    assert.equal(writable(resolver, path.join(os.homedir(), ".npm")), true);
    assert.equal(writable(resolver, path.join(xdgCache, "pip")), true);
  });

  it("keeps CLAUDE_CONFIG_DIR writable, which is the metering path", () => {
    // Every window, every meter and every guard but one is derived from the
    // transcripts under it. A set that forgets it reports zeros rather than
    // failing, which is the sharpest way to get this wrong.
    assert.equal(writable(isolated, CLAUDE_CONFIG_DIR), true);
    assert.equal(writable(isolated, `${CLAUDE_CONFIG_DIR}/projects/x.jsonl`), true);
    // Every child, not only a work cycle: the reviewer and the chat write
    // transcripts that the same scan bills against.
    for (const scope of [
      { kind: "assist", cwd: own, permissionMode: "plan" },
      { kind: "chat", dirs: [ws] },
    ] as const) {
      assert.equal(writable(sandboxSettings(scope), CLAUDE_CONFIG_DIR), true);
    }
  });

  it("names the repository's git directory, which widens the boundary", () => {
    // Not an oversight and not narrower than it looks. A worktree's `.git` is a
    // pointer into `<repo>/.git/worktrees/<slug>`, so an isolated run cannot
    // make the commit the isolation preamble orders it to make unless the
    // repository's own git directory is writable — which means two runs on one
    // repository can still rewrite each other's refs.
    assert.equal(writable(isolated, `${repo}/.git`), true);
    assert.equal(writable(isolated, `${repo}/.git/worktrees/repoone-1`), true);
    // The working tree beside it is still not writable: the operator's own
    // checkout is not this run's to edit.
    assert.equal(writable(isolated, `${repo}/src/index.ts`), false);
  });

  it("gives a run in the operator's own folder that folder and no repository", () => {
    const plain = sandboxSettings({ kind: "run", workDir: repo, repoRoot: null });
    assert.equal(writable(plain, repo), true);
    assert.equal(writable(plain, sibling), false);
  });

  it("gives the reviewer a read-only set and the resolver its checkout", () => {
    // One spawn site, two children. `plan` writes nothing of its own, so its
    // set is the transcript directory and the CLI's own scratch and nothing
    // else — the repository it is reading a diff out of is not in it, and
    // neither is a toolchain cache, since it installs nothing.
    //
    // Still an exact set rather than a containment check: "a read-only child,
    // spelled as one" is the claim, and `/tmp` is in it because a `plan` child
    // still runs read-only shell and the CLI writes a shell snapshot for every
    // one of those.
    const reviewer = sandboxSettings({
      kind: "assist",
      cwd: own,
      permissionMode: "plan",
    });
    assert.deepEqual(
      reviewer.kind === "confined" ? reviewer.allowWrite : null,
      [CLAUDE_CONFIG_DIR, os.tmpdir()],
    );

    // The conflict resolver edits markers in a throwaway checkout and is
    // deliberately not the thing that commits — this server makes the merge
    // commit after checking the result — so it gets that checkout and no `.git`.
    const resolver = sandboxSettings({
      kind: "assist",
      cwd: own,
      permissionMode: "acceptEdits",
    });
    assert.equal(writable(resolver, own), true);
    assert.equal(writable(resolver, `${repo}/.git`), false);
    assert.equal(writable(resolver, sibling), false);
  });

  it("gives the chat every directory it was already handed", () => {
    // Deliberately the widest of the three: the chat passes `--add-dir` for
    // every mount and runs `bypassPermissions`, so a narrower write set would be
    // this app refusing, inside a tool call, a directory it put on the argv one
    // line earlier. The same array feeds both.
    const chat = sandboxSettings({ kind: "chat", dirs: [ws, `${tmp}/alias`] });
    assert.equal(writable(chat, `${ws}/Other`), true);
    assert.equal(writable(chat, `${tmp}/alias`), true);
    // Which does include a sibling's checkout, and says so rather than
    // pretending the chat is confined by its filesystem.
    assert.equal(writable(chat, sibling), true);
  });

  it("refuses a set it cannot spell rather than emitting one with a hole", () => {
    // `sandbox.filesystem` entries carrying a glob pattern are silently dropped
    // on Linux, so a folder whose name contains one arrives here as a literal
    // path and leaves the CLI as nothing. The entry that would go missing is the
    // run's own checkout, which is the one place a hole is fatal.
    const globbed = sandboxSettings({
      kind: "run",
      workDir: `${ws}/.uf-worktrees/repo[1]-1`,
      repoRoot: repo,
    });
    assert.equal(globbed.kind, "unconfined");
    assert.match(globbed.kind === "unconfined" ? globbed.reason : "", /glob/);

    // A relative path is the same failure arriving from a caller rather than
    // from an operator: it would confine some other tree, not this one.
    assert.equal(
      sandboxSettings({ kind: "run", workDir: "checkout", repoRoot: null }).kind,
      "unconfined",
    );
  });

  it("emits nothing at all rather than an empty policy", () => {
    // The quietest failure available here: the CLI hands a command back
    // unwrapped when the whole policy resolves to nothing, and
    // `failIfUnavailable` does not catch it, because a sandbox nothing was asked
    // of is not one that failed.
    assert.deepEqual(sandboxArgs({ kind: "unconfined", reason: "why" }, "on"), []);

    // And nothing on a stock install, which is every install today: naming
    // paths against a sandbox that is not enabled configures nothing, and the
    // argv stays byte-identical to what it was.
    assert.deepEqual(sandboxArgs(isolated, "none"), []);
  });

  it("names the paths as settings, and never switches a sandbox on", () => {
    for (const state of ["on", "empty", "unknown"] as const) {
      const args = sandboxArgs(isolated, state);
      assert.equal(args[0], "--settings");
      const overlay = JSON.parse(args[1]) as {
        sandbox: { enabled?: unknown; filesystem: { allowWrite: string[] } };
      };
      assert.deepEqual(
        overlay.sandbox.filesystem.allowWrite,
        isolated.kind === "confined" ? isolated.allowWrite : null,
      );
      // The one key it must never carry. Enabling a sandbox from an argv would
      // default `failIfUnavailable` to true inside the CLI, so an install
      // without bubblewrap would have every `claude` invocation exit non-zero
      // with no off switch an operator can reach.
      assert.equal("enabled" in overlay.sandbox, false);
    }
  });
});

/**
 * What a work cycle's sandboxed `Bash` may not read.
 *
 * `sandboxSettings`' grounds for the read side: under the managed sandbox the
 * CLI's auto-allow approved a cycle's `cat` of another repository on the mount
 * and printed it, so an entry missing here is a reach nothing reports, and one
 * too many is a build failing inside a tool call nothing reads. The case that
 * withholds the boundary is the one measured to fail every command.
 */
describe("cycleReadBoundary — what a cycle's Bash may not read", () => {
  const ws2 = path.join(tmp, "ws2");
  const repo = `${ws}/RepoOne`;
  const own = `${ws}/.uf-worktrees/repoone-1`;
  const isolatedSet = [own, `${repo}/.git`, "/tmp"];
  const base = { workspaceRoots: [ws, ws2], vaultPath: null, folderRepo: null };

  it("denies every slot and gives an isolated run back its worktree and .git, never the main checkout", () => {
    const boundary = cycleReadBoundary({ ...base, writableRoots: isolatedSet, workDir: own, repoRoot: repo, folderRepo: repo });
    assert.deepEqual(boundary, { denyRead: [ws, ws2], allowRead: [own, `${repo}/.git`] });
  });

  it("gives a folder run its folder and the vault, and drops a slot that is inside them", () => {
    const vault = `${ws}/Notes`;
    assert.deepEqual(
      cycleReadBoundary({ ...base, writableRoots: [repo], workDir: repo, repoRoot: null, folderRepo: repo, vaultPath: vault }),
      { denyRead: [ws, ws2], allowRead: [repo, vault] },
    );
    // A run on the whole slot reads it all: nothing on that slot is outside it.
    assert.deepEqual(
      cycleReadBoundary({ ...base, writableRoots: [ws], workDir: ws, repoRoot: null }),
      { denyRead: [ws2], allowRead: [ws] },
    );
    assert.equal(cycleReadBoundary({ ...base, workspaceRoots: [ws], writableRoots: [ws], workDir: ws, repoRoot: null }), null);
  });

  it("without a listing, withholds it where an entry read back would land on a path the cycle writes", () => {
    // Measured: a run on a subdirectory given its repository back had its own
    // folder bound read-only over, and bwrap failed every command.
    const sub = `${repo}/packages/a`;
    assert.equal(cycleReadBoundary({ ...base, writableRoots: [sub], workDir: sub, repoRoot: null, folderRepo: repo }), null);
    // A vault writer working inside the vault, and an isolated one whose `.git` is.
    assert.equal(
      cycleReadBoundary({ ...base, writableRoots: [sub], workDir: sub, repoRoot: null, folderRepo: null, vaultPath: repo }),
      null,
    );
    assert.equal(cycleReadBoundary({ ...base, writableRoots: isolatedSet, workDir: own, repoRoot: repo, vaultPath: repo }), null);
    // An entry inside a writable one is never bound read-only, so it hides nothing.
    assert.deepEqual(
      cycleReadBoundary({ ...base, writableRoots: [repo], workDir: repo, repoRoot: null, vaultPath: `${repo}/notes` }),
      { denyRead: [ws, ws2], allowRead: [repo, `${repo}/notes`] },
    );
  });

  /** A listing of the given directories only, so a directory off the way down fails the case. */
  const listing =
    (tree: Record<string, string[]>, links: readonly string[] = []) =>
    (dir: string) => {
      const names = tree[dir];
      if (names === undefined) throw new Error(`listed ${dir}, which is not on the way down to what is given back`);
      return names.map((name) => ({ name, isSymbolicLink: () => links.includes(name) }));
    };

  it("denies a subdirectory run's slot sibling by sibling, keeping its repository whole", () => {
    // Measured: a run on `repo/sub` denied this way ran `git status`, `npm
    // test` and `go run ..` against its repository's root and wrote in its
    // folder, and was refused another repository and a sibling worktree.
    const sub = `${repo}/packages/a`;
    const tree = { [ws]: ["RepoOne", "Other", ".uf-worktrees", "notes.txt", "link"] };
    assert.deepEqual(
      cycleReadBoundary({
        ...base,
        writableRoots: [sub, "/tmp"],
        workDir: sub,
        repoRoot: null,
        folderRepo: repo,
        listDirectory: listing(tree, ["link"]),
      }),
      { denyRead: [ws2, `${ws}/.uf-worktrees`, `${ws}/Other`, `${ws}/notes.txt`], allowRead: [] },
    );
    // Deeper down, every directory on the way is listed and only its way down kept.
    const deep = `${ws}/group/RepoTwo`;
    assert.deepEqual(
      cycleReadBoundary({
        ...base,
        writableRoots: [`${deep}/src`],
        workDir: `${deep}/src`,
        repoRoot: null,
        folderRepo: deep,
        listDirectory: listing({ [ws]: ["group", "RepoOne"], [`${ws}/group`]: ["RepoTwo", "Shared"] }),
      }),
      { denyRead: [ws2, `${ws}/RepoOne`, `${ws}/group/Shared`], allowRead: [] },
    );
  });

  it("denies a vault writer's slot sibling by sibling, and leaves the vault on another slot given back", () => {
    const sub = `${repo}/packages/a`;
    assert.deepEqual(
      cycleReadBoundary({
        ...base,
        writableRoots: [sub],
        workDir: sub,
        repoRoot: null,
        vaultPath: repo,
        listDirectory: listing({ [ws]: ["RepoOne", "Other"] }),
      }),
      { denyRead: [ws2, `${ws}/Other`], allowRead: [] },
    );
    // An isolated run whose `.git` is in the vault keeps its worktree and the
    // vault, and is refused the other worktrees.
    assert.deepEqual(
      cycleReadBoundary({
        ...base,
        writableRoots: isolatedSet,
        workDir: own,
        repoRoot: repo,
        vaultPath: repo,
        listDirectory: listing({ [ws]: ["RepoOne", ".uf-worktrees", "Other"], [`${ws}/.uf-worktrees`]: ["repoone-1", "repoone-2"] }),
      }),
      { denyRead: [ws2, `${ws}/.uf-worktrees/repoone-2`, `${ws}/Other`], allowRead: [] },
    );
    const vault = `${ws2}/Notes`;
    assert.deepEqual(
      cycleReadBoundary({
        ...base,
        writableRoots: [sub],
        workDir: sub,
        repoRoot: null,
        folderRepo: repo,
        vaultPath: vault,
        listDirectory: listing({ [ws]: ["RepoOne", "Other"] }),
      }),
      { denyRead: [ws2, `${ws}/Other`], allowRead: [vault] },
    );
  });

  it("never lists for a boundary it could already give, so those answers are unchanged", () => {
    const listDirectory = listing({});
    assert.deepEqual(
      cycleReadBoundary({ ...base, writableRoots: isolatedSet, workDir: own, repoRoot: repo, folderRepo: repo, listDirectory }),
      { denyRead: [ws, ws2], allowRead: [own, `${repo}/.git`] },
    );
    assert.deepEqual(
      cycleReadBoundary({ ...base, writableRoots: [repo], workDir: repo, repoRoot: null, folderRepo: repo, listDirectory }),
      { denyRead: [ws, ws2], allowRead: [repo] },
    );
  });

  it("withholds a sibling-by-sibling boundary past its budget, or with a sibling the CLI reads as a glob", () => {
    const sub = `${repo}/packages/a`;
    const run = (names: string[]) =>
      cycleReadBoundary({
        ...base,
        writableRoots: [sub],
        workDir: sub,
        repoRoot: null,
        folderRepo: repo,
        listDirectory: listing({ [ws]: ["RepoOne", ...names] }),
      });
    // Measured: 1,400 denies of 80-byte paths took a cycle's profile past
    // where the CLI moves it into a file, and every command failed.
    const named = (count: number) => Array.from({ length: count }, (_, i) => `repository-${String(i).padStart(60, "0")}`);
    assert.equal(run(named(100))?.denyRead.length, 101);
    assert.equal(run(named(1400)), null);
    assert.equal(run(["Other", "notes[1].txt"]), null);
  });

  it("is withheld with the write set, and for a path the CLI reads as a glob", () => {
    assert.equal(cycleReadBoundary({ ...base, writableRoots: null, workDir: repo, repoRoot: null }), null);
    assert.equal(cycleReadBoundary({ ...base, writableRoots: [], workDir: repo, repoRoot: null }), null);
    assert.equal(
      cycleReadBoundary({ ...base, workspaceRoots: [ws, `${tmp}/w[2]`], writableRoots: [repo], workDir: repo, repoRoot: null }),
      null,
    );
  });

  it("rides the cycle's one --settings beside the write set, and never without it", () => {
    const opts = {
      prompt: "do the thing",
      model: null,
      permissionMode: "acceptEdits" as const,
      resumeSessionId: null,
      isolated: true,
      maxRunCostUSD: null,
      spentGuardUSD: 0,
      headroomUSD: null,
    };
    const readBoundary = { denyRead: [ws], allowRead: [own] };
    const filesystemOf = (args: string[]) =>
      (JSON.parse(args[args.indexOf("--settings") + 1]) as { sandbox?: { filesystem: Record<string, unknown> } })
        .sandbox?.filesystem;
    for (const resumeSessionId of [null, "session-1"]) {
      assert.deepEqual(filesystemOf(buildArgs({ ...opts, resumeSessionId, writableRoots: isolatedSet, readBoundary })), {
        allowWrite: isolatedSet,
        denyRead: [ws],
        allowRead: [own],
      });
    }
    assert.equal(filesystemOf(buildArgs({ ...opts, writableRoots: null, readBoundary })), undefined);
    assert.deepEqual(filesystemOf(buildArgs({ ...opts, writableRoots: isolatedSet, readBoundary: null })), {
      allowWrite: isolatedSet,
    });
  });
});

/**
 * A Codex cycle's write set, which is the run's but cannot be handed over as
 * Claude Code takes it. Measured on the first real Codex run: a root the agent
 * uid cannot create entries in fails *every* sandboxed command of the cycle,
 * because Codex's bwrap makes `.git`, `.agents` and `.codex` mount points in
 * each one — `STACKS_STATE_DIR` is root-owned by design, and the cycle could not
 * write a file.
 */
describe("codexWritableRoots — the run's write set, as Codex's sandbox can build it", () => {
  const own = `${ws}/.uf-worktrees/repoone-1`;
  const isolated = sandboxSettings({ kind: "run", workDir: own, repoRoot: `${ws}/RepoOne` });
  const stackDirs = [`${STACKS_STATE_DIR}/go`, `${STACKS_STATE_DIR}/swift`];

  it("hands over the stacks' own directories in place of the root-owned one holding them", () => {
    const roots = codexWritableRoots(isolated, stackDirs);
    assert.equal(roots.includes(STACKS_STATE_DIR), false);
    for (const dir of stackDirs) assert.equal(roots.includes(dir), true, `${dir} was dropped`);
    // No stack installed is no stack directory, not the root back again.
    assert.equal(codexWritableRoots(isolated, []).includes(STACKS_STATE_DIR), false);
  });

  it("drops the Claude transcript directory and the temporary directory, and nothing else", () => {
    const roots = codexWritableRoots(isolated, stackDirs);
    assert.equal(roots.includes(CLAUDE_CONFIG_DIR), false);
    assert.equal(roots.includes(os.tmpdir()), false);
    // The narrow direction is the one that fails inside a tool call: the
    // checkout, the repository's git directory an isolated run commits into, and
    // the build caches all survive, in the order the run's set names them.
    assert.equal(isolated.kind, "confined");
    const kept =
      isolated.kind === "confined"
        ? isolated.allowWrite.filter(
            (p) => p !== CLAUDE_CONFIG_DIR && p !== os.tmpdir() && p !== STACKS_STATE_DIR,
          )
        : [];
    assert.deepEqual(roots, [...kept, ...stackDirs]);
    assert.equal(roots[0], own);
    assert.equal(roots.includes(`${ws}/RepoOne/.git`), true);
  });

  it("names nothing extra for a set this app could not spell", () => {
    assert.deepEqual(codexWritableRoots({ kind: "unconfined", reason: "x" }, stackDirs), []);
  });
});

describe("agentCanCreateIn — read as root, for a different uid", () => {
  const dir = (uid: number, gid: number, mode: number) => ({
    isDirectory: () => true,
    uid,
    gid,
    mode: 0o040000 | mode,
  });
  const agent = { uid: 1000, gid: 1000 };

  it("refuses the root-owned 0755 directory that broke every Codex command", () => {
    assert.equal(agentCanCreateIn(dir(0, 0, 0o755), agent), false);
  });

  it("allows a directory the agent owns, shares a writable group with, or anyone may write", () => {
    assert.equal(agentCanCreateIn(dir(1000, 1000, 0o755), agent), true);
    assert.equal(agentCanCreateIn(dir(0, 1000, 0o775), agent), true);
    assert.equal(agentCanCreateIn(dir(0, 0, 0o1777), agent), true);
  });

  it("consults only the first class that matches, as the kernel does", () => {
    // Owner without write is refused even though "other" may write.
    assert.equal(agentCanCreateIn(dir(1000, 0, 0o557), agent), false);
    // Write without search is not enough to create anything.
    assert.equal(agentCanCreateIn(dir(1000, 1000, 0o655), agent), false);
  });

  it("refuses anything that is not a directory, and allows any directory without separation", () => {
    assert.equal(
      agentCanCreateIn({ ...dir(1000, 1000, 0o777), isDirectory: () => false }, agent),
      false,
    );
    assert.equal(agentCanCreateIn(dir(0, 0, 0o755), {}), true);
  });
});

describe("knowledgeEnv", () => {
  // The no-knowledge half of a comparison that kept its auto-memory would make
  // the comparison measure nothing, and nothing on the run would say so.
  it("keeps the CLI's auto-memory out unless the setting lets it in, and always for a run with knowledge off", () => {
    const off = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    assert.deepEqual(knowledgeEnv(null, false), off);
    assert.deepEqual(knowledgeEnv("none", true), off);
    assert.deepEqual(knowledgeEnv(null, true), {});
    assert.deepEqual(knowledgeEnv("default", true), {});
  });
});

describe("pythonCacheEnv", () => {
  // Pointed anywhere another run can write, the cache is a place to plant bytecode this run imports; dropped,
  // every Python process in a cycle compiles the python stack's standard library again (69 s against 51 s).
  it("puts a cycle's bytecode in its own checkout's git directory, and nowhere for a folder that is no checkout", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-pycache-"));
    try {
      const repo = path.join(root, "repo");
      fs.mkdirSync(path.join(repo, ".git", "worktrees", "slot-1"), { recursive: true });
      assert.deepEqual(pythonCacheEnv(repo), { PYTHONPYCACHEPREFIX: path.join(repo, ".git", "uf-pycache") });

      const slot = path.join(root, "slot-1");
      fs.mkdirSync(slot);
      fs.writeFileSync(path.join(slot, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "slot-1")}\n`);
      assert.deepEqual(pythonCacheEnv(slot), {
        PYTHONPYCACHEPREFIX: path.join(repo, ".git", "worktrees", "slot-1", "uf-pycache"),
      });

      const plain = path.join(root, "plain");
      fs.mkdirSync(plain);
      assert.deepEqual(pythonCacheEnv(plain), {});
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("childEnv — a credential class the app has no use for", () => {
  // A denylist fails open, and these three are the shape it fails open on today:
  // an operator running a second provider's CLI on the same server sets one,
  // and every child this app spawns, `CLAUDE_BIN` or `CODEX_BIN`, inherits it
  // inside a session that has `Bash`, where `env` is read-only shell
  // `acceptEdits` approves without asking. Nothing in the app reads them, so
  // nothing in the app would report it if they came back; that is what this
  // pins. `proposals/ProviderFallback/13-recommendation.md` has the finding, and
  // `14-validation.md` §1f names the third, which the first strip missed.
  const planted = {
    OPENAI_API_KEY: "sk-openai-that-nothing-here-bills-against",
    CODEX_API_KEY: "codex-key",
    CODEX_ACCESS_TOKEN: "codex-access-token",
  };
  const previous = Object.fromEntries(
    Object.keys(planted).map((k) => [k, process.env[k]]),
  );
  after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("withholds a second provider's key from the agent's own environment", () => {
    // Set on this process rather than passed in: reading `process.env` is the
    // whole of what this function does, so a version handed a copy to scrub
    // would pass a test that supplied one. `gitEnv`'s test says the same.
    for (const [k, v] of Object.entries(planted)) process.env[k] = v;
    const env = childEnv();
    for (const [k, v] of Object.entries(planted)) {
      assert.equal(env[k], undefined, `${k} reached a work cycle`);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(
          value?.includes(v),
          false,
          `${key} carries ${k}'s value under another name`,
        );
      }
    }
  });

  it("still carries ANTHROPIC_API_KEY, which is what a cycle bills against", () => {
    // The omission is deliberate and `claudeAuth.ts` answers for it on the auth
    // panel; a strip that took this one would sign every run out.
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    try {
      assert.equal(childEnv().ANTHROPIC_API_KEY, "sk-ant-x");
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });
});

describe("every child env — a GitHub token only agentGitEnv hands out", () => {
  // `gh` documents `GH_TOKEN`, so it is the name an operator reaches for first,
  // and in the server's own environment it used to pass every strip: a
  // repository configured to get none got one anyway, and the run log said it
  // got none. Nothing in the app reads the ambient name, so nothing would report
  // it coming back; the per-repository "none" and the blank `UF_GITHUB_TOKEN`
  // are the levers that silently stop holding.
  const planted = { GH_TOKEN: "ambient-gh", GITHUB_TOKEN: "ambient-github" };
  const previous = Object.fromEntries(
    Object.keys(planted).map((k) => [k, process.env[k]]),
  );
  before(() => {
    // Set on this process rather than passed in, for the reason the siblings
    // give: reading `process.env` is the whole of what these functions do.
    for (const [k, v] of Object.entries(planted)) process.env[k] = v;
  });
  after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Every key carrying a planted value, under its own name or another: a strip
  // that deleted the variable and merged it back under a new name would pass a
  // key check alone.
  const ambientIn = (env: NodeJS.ProcessEnv): string[] =>
    Object.entries(env)
      .filter(([, value]) => Object.values(planted).some((v) => value?.includes(v)))
      .map(([key]) => key);

  it("withholds the ambient token from every builder", () => {
    // `chatEnv` with an empty token is the blank-`UF_GITHUB_TOKEN` lever.
    const builders: Record<string, () => NodeJS.ProcessEnv> = {
      childEnv: () => childEnv(),
      reviewEnv,
      'chatEnv(null, "")': () => chatEnv(null, ""),
      verifyEnv,
      gitEnv,
      authEnv,
    };
    const leaks = Object.entries(builders).flatMap(([name, build]) =>
      ambientIn(build()).map((key) => `${name}: ${key}`),
    );
    assert.deepEqual(leaks, [], "the server's GitHub token reached these children");
  });

  it("gives a work cycle neither variable when its repository is configured to get none", () => {
    const repo = path.join(WORKSPACE_MOUNTS[0].path, "configured-none");
    const chosen = selectGithubToken(
      repo,
      new Map([[repo, ""]]),
      "install-wide",
      WORKSPACE_MOUNTS,
    );
    assert.equal(chosen.scope, "none");
    // The cycle's own composition: `agentGitEnv` as an extra over the strip.
    assert.deepEqual(ambientIn(childEnv({ ...agentGitEnv(chosen.token, null) })), []);
  });

  it("still hands a configured repository its own token, over the ambient one", () => {
    // The control: the strip runs before the extras, so the deliberate hand-out
    // is untouched — and it is the repository's token, not the server's.
    const repo = path.join(WORKSPACE_MOUNTS[0].path, "configured-own");
    const chosen = selectGithubToken(
      repo,
      new Map([[repo, "repo-token"]]),
      "install-wide",
      WORKSPACE_MOUNTS,
    );
    assert.equal(chosen.scope, "repository");
    const cycle = childEnv({ ...agentGitEnv(chosen.token, null) });
    assert.equal(cycle.GH_TOKEN, "repo-token");
    assert.equal(cycle.GITHUB_TOKEN, "repo-token");
    assert.equal(chatEnv(null, "chat-token").GH_TOKEN, "chat-token");
  });
});

describe("every env that spawns claude — no session may reach another", () => {
  // The pinned CLI gives every session `ListAgents` and a unix-socket inbox
  // unless this variable turns them off, and the scope is the container: every
  // run, chat turn, reviewer and interactive session on the same uid. A
  // message that arrives mid-cycle extends the cycle, and the receiver's log
  // carries nothing. Nothing in the app reads the variable, so a builder that
  // lost it reopens the channel with every run still working and nothing on
  // any page changing. `proposals/CrossSessionCommunication/` has the finding.
  const KEY = "CLAUDE_CODE_HARBOR_KITE";
  const previous = process.env[KEY];
  after(() => {
    if (previous === undefined) delete process.env[KEY];
    else process.env[KEY] = previous;
  });

  it("turns peer messaging off over an inherited value that turns it on", () => {
    // Set on this process rather than passed in, for the reason the siblings
    // give: reading `process.env` is the whole of what these functions do.
    process.env[KEY] = "1";
    const builders: Record<string, () => NodeJS.ProcessEnv> = {
      childEnv: () => childEnv(),
      // `childEnv`'s extras land after its strip and win every key they name,
      // which is why this one key has to land after them.
      "childEnv with an extra naming the key": () => childEnv({ [KEY]: "1" }),
      chatEnv,
      reviewEnv,
      authEnv,
    };
    for (const [name, build] of Object.entries(builders)) {
      assert.equal(build()[KEY], "0", `${name} lets a session list and message its peers`);
    }
  });
});

describe("childEnv — how long a work cycle waits for its background tasks", () => {
  // Claude Code's own ten-minute wait killed four sub-agents' worth of work in
  // run 350ef202, and the variable that moves it is set per cycle by
  // `runIteration`, as an extra. Three things here fail silently: the extra
  // being stripped (every cycle back on ten minutes), a local cycle's env
  // dropping it (the same, for the one provider whose runs are slowest), and
  // it leaking into the three children that start no sub-agents and have a
  // pipe-lifetime problem of their own, where a ceiling of 0 would make a chat
  // turn wait for ever.
  const KEY = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";
  const previous = process.env[KEY];
  after(() => {
    if (previous === undefined) delete process.env[KEY];
    else process.env[KEY] = previous;
  });

  it("reaches a Claude cycle, and not a Pi cycle, which has no background sub-agents", () => {
    delete process.env[KEY];
    assert.equal(childEnv({ [KEY]: "90000" })[KEY], "90000");
    assert.equal(piCycleEnv(childEnv({ [KEY]: "0" }))[KEY], undefined);
  });

  it("is not set by childEnv itself, which every child shares", () => {
    delete process.env[KEY];
    assert.equal(childEnv()[KEY], undefined);
    for (const [name, build] of Object.entries({ chatEnv, reviewEnv, authEnv })) {
      assert.equal(build()[KEY], undefined, `${name} sets the ceiling`);
    }
  });

  it("lets the server's own value through when the cycle names none", () => {
    process.env[KEY] = "120000";
    assert.equal(childEnv()[KEY], "120000");
  });
});

describe("childEnv — the agent's home, which is not its checkout", () => {
  // A work cycle leaves eleven empty `0444` files at the root of its checkout —
  // `.bashrc`, `.profile`, `.zshrc`, `.gitconfig` — and the obvious reading of
  // that list is that this app hands the child a `HOME` pointing at the
  // worktree. It does not, and never did: they are the paths Claude Code's
  // sandbox binds `/dev/null` over, `sandboxMountPoints.ts` has the measurement
  // and the sweep that clears them.
  //
  // Pinned because the obvious *fix* for that symptom is a `HOME` set here, and
  // that would be much worse than the symptom: the agent's credentials, its
  // transcripts and its whole configuration directory would then be written
  // inside the tree it is told to commit, on a branch the merge queue lands.
  const previous = process.env.HOME;
  after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });

  it("passes this server's HOME through rather than the working directory", () => {
    // Set on this process rather than passed in, for the reason the siblings
    // above give: reading `process.env` is the whole of what the function does.
    process.env.HOME = "/home/node";
    const env = childEnv();
    assert.equal(env.HOME, "/home/node");

    for (const cwd of [
      "/workspace/repo",
      "/workspace/.uf-worktrees/repo-1",
      "/workspace/.uf-worktrees/usagefoundry-721638d11c0b-3",
    ]) {
      assert.notEqual(env.HOME, cwd, "HOME points at a run's checkout");
    }
  });
});

describe("childEnv — the PATH a tool is resolved on", () => {
  // The agents' PATH and not this server's. The image puts the stacks' `bin/`
  // and the agent-owned pytools launchers on `UF_AGENT_PATH` and keeps them off
  // root's own `PATH` (board task `aff25da4`), so a builder that copied
  // `process.env.PATH` the way every one of them used to would hand an agent
  // root's PATH: every stack tool present, correct, and `command not found`.
  // And `toolInventory.ts` resolves every row of the Tools section against
  // `agentPath()` on the strength of this being true, so the page would go on
  // reporting what the agents could no longer run, with nothing raised anywhere.
  const previous = { PATH: process.env.PATH, UF_AGENT_PATH: process.env.UF_AGENT_PATH };
  after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const TOOLBOX = "/var/lib/uf-stacks/bin";
  const ROOT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const AGENT_PATH = `${TOOLBOX}:/home/node/pytools/bin:${ROOT_PATH}`;

  it("hands the agent the agents' PATH, not the server's", () => {
    process.env.PATH = ROOT_PATH;
    process.env.UF_AGENT_PATH = AGENT_PATH;
    assert.equal(childEnv().PATH, AGENT_PATH);
  });

  it("falls back to the server's PATH where nothing sets the agents', as outside the image", () => {
    process.env.PATH = ROOT_PATH;
    delete process.env.UF_AGENT_PATH;
    assert.equal(childEnv().PATH, ROOT_PATH);
  });

  // The lines above are over `childEnv()` with no arguments, and no spawn site
  // in this app calls it that way. The run loop's is
  // `childEnv({ ...telemetryEnv(…), ...agentGitEnv(…) })`, and `childEnv`
  // returns `{ ...env, ...extra }` — the extras land **after** the strip and win
  // every key they name. That is deliberate and load-bearing (`telemetryEnv`
  // puts back the `OTEL_*` the strip has just removed), which is exactly why it
  // is the half worth pinning: the reach `PATH` has is a property of the
  // composition, not of `childEnv` alone, and an extra that grew a `PATH` would
  // take it with nothing in the app saying so.
  //
  // `proposals/CustomStacks/01c-reach-and-permission.md` §2 is what needs this
  // to hold: a toolbox the `Dockerfile` puts on the agents' `PATH` reaches
  // every agent child. So the assertion is over a planted directory rather than
  // over equality alone — what §2 claims is that a directory on that `PATH`
  // arrives in the position it was put at, not merely that some `PATH` arrives.
  describe("with the extras every run-loop spawn actually composes", () => {
    // Both a run with no GitHub token and one with: `agentGitEnv` returns `{}`
    // for the first and eight `GIT_CONFIG_*` keys for the second, so they are
    // different compositions and only the larger one has anything to collide
    // with.
    for (const [label, token] of [
      ["no GitHub token", ""],
      ["a GitHub token", "ghp_" + "x".repeat(36)],
    ] as const) {
      it(`carries a planted toolbox directory through, with ${label}`, () => {
        process.env.PATH = ROOT_PATH;
        process.env.UF_AGENT_PATH = AGENT_PATH;
        const env = childEnv({
          // `required`, so this does not depend on the telemetry setting: what
          // is being pinned is the composition, and the larger of the two
          // shapes is the one that can collide.
          ...telemetryEnv("run-path-reach", true),
          ...agentGitEnv(token, "/run/uf-sandbox/excludes"),
        });
        assert.equal(env.PATH, AGENT_PATH);
        assert.equal(
          env.PATH?.split(path.delimiter)[0],
          TOOLBOX,
          "a directory first on the agents' PATH did not reach the cycle first",
        );
      });
    }
  });
});

describe("childEnv — Next's private channel to its own children", () => {
  // This process is a Next standalone server, so `__NEXT_PRIVATE_STANDALONE_CONFIG`
  // is set on it in production and carries *this* app's resolved config.
  // Inherited, `loadConfig()` in the child returns that JSON verbatim instead
  // of reading the repository's `next.config.ts`, and `next build` dies on the
  // `generateBuildId` a JSON round trip could not carry — in every Next
  // repository an agent is given, wearing an error that names none of this.
  // Pinned because nothing in this app reads the variable: if the strip goes,
  // the only thing that reports it is an agent losing an hour to a build.
  const previous = process.env.__NEXT_PRIVATE_STANDALONE_CONFIG;
  after(() => {
    if (previous === undefined) delete process.env.__NEXT_PRIVATE_STANDALONE_CONFIG;
    else process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = previous;
  });

  it("withholds this server's own Next config from a work cycle", () => {
    // Set on this process rather than passed in, for the reason the sibling
    // above gives: reading `process.env` is the whole of what the function does.
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify({
      output: "standalone",
      outputFileTracingRoot: "/app",
    });
    const env = childEnv();
    assert.equal(env.__NEXT_PRIVATE_STANDALONE_CONFIG, undefined);
    for (const [key, value] of Object.entries(env)) {
      assert.equal(
        value?.includes("outputFileTracingRoot"),
        false,
        `${key} carries this server's Next config under another name`,
      );
    }
  });
});

describe("telemetryEnv — what the exporter authenticates with", () => {
  // The app's master credential used to be here, as
  // `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer $UF_AUTH_TOKEN`, merged
  // into the child's environment *after* `childEnv` had stripped every `UF_*`
  // out of it. The child is a Claude Code session with `Bash`; `env` is
  // read-only shell, which `acceptEdits` auto-approves; and that token opens
  // `POST /api/runs`, `PUT /api/settings`, every other run's diff and the
  // approval route. Nothing about the app changes if it comes back — telemetry
  // works either way — which is why this is pinned rather than left to review.
  const previous = process.env.UF_AUTH_TOKEN;
  after(() => {
    if (previous === undefined) delete process.env.UF_AUTH_TOKEN;
    else process.env.UF_AUTH_TOKEN = previous;
  });

  it("never carries UF_AUTH_TOKEN, however it is set", () => {
    process.env.UF_AUTH_TOKEN = "master-token-that-opens-everything";
    // `required` so the settings table is not consulted: this is about the
    // values, and the branch that reads `telemetryForRuns` is one line above.
    const env = telemetryEnv("run-a", true);
    for (const [key, value] of Object.entries(env)) {
      assert.equal(
        value.includes("master-token-that-opens-everything"),
        false,
        `${key} carries UF_AUTH_TOKEN into the agent's own environment`,
      );
    }
  });

  it("authenticates with a per-run capability that resolves to that run", () => {
    process.env.UF_AUTH_TOKEN = "";
    const env = telemetryEnv("run-b", true);
    const header = env.OTEL_EXPORTER_OTLP_HEADERS ?? "";
    assert.match(
      header,
      /^Authorization=Bearer .+/,
      "the exporter is now unauthenticated, and `middleware.ts` exempts the " +
        "ingest path — so the route would be the only gate and it would refuse.",
    );
    const token = header.slice("Authorization=Bearer ".length);
    assert.equal(runForIngestToken(token), "run-b");

    // Stable across the cycles of one run: every cycle exports for the same run
    // id, and a token per cycle would be one more thing to revoke on each of
    // the paths a cycle can end on.
    assert.equal(telemetryEnv("run-b", true).OTEL_EXPORTER_OTLP_HEADERS, header);

    // And not another run's. The route takes the run id from the token, so this
    // is what stops a record claiming a `uf.run_id` it does not hold.
    const other = (telemetryEnv("run-c", true).OTEL_EXPORTER_OTLP_HEADERS ?? "")
      .slice("Authorization=Bearer ".length);
    assert.notEqual(other, token);
    assert.equal(runForIngestToken(other), "run-c");
  });

  it("stops ingesting once the run has ended and its grace has passed", () => {
    const token = (telemetryEnv("run-d", true).OTEL_EXPORTER_OTLP_HEADERS ?? "")
      .slice("Authorization=Bearer ".length);
    assert.equal(runForIngestToken(token), "run-d");

    revokeIngestTokens("run-d");
    // Still believed for the grace window: the exporter batches on a
    // one-second timer, so revoking on the instant drops the tail of the last
    // cycle and understates what the run spent.
    assert.equal(runForIngestToken(token), "run-d");

    const clock = Date.now;
    try {
      Date.now = () => clock() + 60_000;
      assert.equal(runForIngestToken(token), null);
    } finally {
      Date.now = clock;
    }
    // Swept on the way past, so the map is bounded by live runs.
    assert.equal(runForIngestToken(token), null);
  });

  it("is not handed to a Codex cycle, which exports nothing this app ingests", () => {
    // `required` so the settings table is not consulted, as above. A Codex run
    // never gets `required`, but `settings.telemetryForRuns` would hand it the
    // capability all the same, and its only use there is posting forged records.
    assert.deepEqual(cycleTelemetryEnv("run-codex", selectCycleAdapter("codex"), true), {});
    // Nor to a Pi cycle, whose agent could print the capability and post with it.
    assert.deepEqual(cycleTelemetryEnv("run-local", selectCycleAdapter("local"), true), {});
    for (const provider of [null, "claude"] as const) {
      assert.match(
        cycleTelemetryEnv("run-claude", selectCycleAdapter(provider), true)
          .OTEL_EXPORTER_OTLP_HEADERS ?? "",
        /^Authorization=Bearer .+/,
        `a ${provider} cycle lost its exporter, and with it the live spending guard's input`,
      );
    }
  });

  it("refuses an empty or unknown bearer", () => {
    // `middleware.ts` no longer gates this path, so "no token" must not read as
    // "no check". An empty string is the shape a missing header arrives in.
    assert.equal(runForIngestToken(""), null);
    assert.equal(runForIngestToken("not-a-token"), null);
  });
});

describe("needsLiveSpendTelemetry", () => {
  // Every wrong answer here is silent. False when it should be true leaves the
  // spend guard reading a number frozen for the whole cycle, so a run asked to
  // stop mid-cycle at $5 keeps working — the exact overshoot live enforcement
  // was chosen to avoid, and nothing in the log says the guard was inert.
  const policy = (over: Partial<BudgetPolicy>): BudgetPolicy => ({
    maxWeeklyFraction: null,
    maxSessionFraction: null,
    maxRunCostUSD: null,
    maxRunCostFactor: null,
    maxRunTokens: null,
    maxIterations: 5,
    maxDurationMinutes: null,
    enforcement: "between-cycles",
    continueAfterDone: false,
    ...over,
  });

  it("is needed by a live run with a spending limit", () => {
    for (const enforcement of ["live", "live-resume"] as const) {
      assert.equal(
        needsLiveSpendTelemetry(policy({ enforcement, maxRunCostUSD: 5 })),
        true,
      );
      assert.equal(
        needsLiveSpendTelemetry(policy({ enforcement, maxRunTokens: 1_000 })),
        true,
      );
    }
  });

  it("is not needed between cycles, where the result event is in time", () => {
    // The whole point of the default mode: every cycle reports its own cost
    // before the next guard check, so there is nothing for telemetry to add.
    assert.equal(
      needsLiveSpendTelemetry(
        policy({ enforcement: "between-cycles", maxRunCostUSD: 5, maxRunTokens: 1_000 }),
      ),
      false,
    );
  });

  it("is not needed by a live run guarding only on windows or the clock", () => {
    // Those move on every tick already — the fractions off a fresh snapshot,
    // the duration off the wall clock — so forcing an export would collect
    // records nothing reads.
    assert.equal(
      needsLiveSpendTelemetry(
        policy({
          enforcement: "live",
          maxSessionFraction: 0.5,
          maxWeeklyFraction: 0.8,
          maxDurationMinutes: 30,
        }),
      ),
      false,
    );
  });

  it("treats a zeroed limit as no limit, the way normalizePolicy does", () => {
    // `normalizePolicy` maps 0 to null, so a policy that reaches the loop can
    // only carry null or a real limit; going by truthiness here would then
    // disagree with the guard about whether one exists.
    assert.equal(
      needsLiveSpendTelemetry(
        normalizePolicy({
          enforcement: "live",
          maxRunCostUSD: 0,
          maxRunCostFactor: null,
          maxIterations: 5,
        }),
      ),
      false,
    );
    assert.equal(
      needsLiveSpendTelemetry(
        normalizePolicy({
          enforcement: "live",
          maxRunCostUSD: 5,
          maxRunCostFactor: null,
          maxIterations: 5,
        }),
      ),
      true,
    );
  });
});

/**
 * Covers how long a work cycle may be silent before it is ended.
 *
 * `PUT /api/settings` already floors what it is sent, so what this pins is the
 * other door: the value is JSON in a settings row that outlives the build which
 * wrote it and can be edited by hand, and both ways of reading a bad one are
 * silent. A zero taken at face value switches the deadline off, which is the
 * defect the whole mechanism exists to end; a zero read as "the smallest
 * allowed" kills healthy cycles, because the stream goes quiet for the whole of
 * one model turn and the whole of one tool call.
 */
describe("how long a work cycle may be silent", () => {
  it("takes the default for a value that is not a request", () => {
    // Off, negative and corrupt are all "this row says nothing usable", not
    // "the operator asked for the shortest possible deadline".
    assert.equal(cycleSilenceMs(0), 120 * 60_000);
    assert.equal(cycleSilenceMs(-30), 120 * 60_000);
    assert.equal(cycleSilenceMs(NaN), 120 * 60_000);
  });

  it("floors a request that is too short, and honours one that is not", () => {
    assert.equal(cycleSilenceMs(1), 5 * 60_000);
    assert.equal(cycleSilenceMs(45), 45 * 60_000);
  });
});

/**
 * What the deadline is while the CLI has background sub-agents running.
 *
 * A sub-agent's tool call prints nothing, so the configured deadline taken at
 * face value files a healthy 15-minute build as a hang (measured in
 * `docs/verification/run-lifecycle-background-work.md`); and raised without
 * limit it would never end a sub-agent that is itself hung. Both are silent
 * until a run is lost, so the number each case lands on is the claim.
 */
describe("how long a work cycle may be silent while sub-agents run in the background", () => {
  it("leaves the configured deadline alone when none is running", () => {
    assert.equal(quietDeadlineMs(cycleSilenceMs(5), 0), 5 * 60_000);
  });

  it("raises a short deadline to the default while one is running", () => {
    assert.equal(quietDeadlineMs(cycleSilenceMs(5), 1), 120 * 60_000);
    assert.equal(quietDeadlineMs(cycleSilenceMs(5), 4), 120 * 60_000);
  });

  it("never lowers a deadline the operator set longer than the default", () => {
    assert.equal(quietDeadlineMs(cycleSilenceMs(300), 1), 300 * 60_000);
  });

  it("is still a deadline: a hung sub-agent ends the cycle at the default", () => {
    assert.ok(Number.isFinite(quietDeadlineMs(cycleSilenceMs(5), 1)));
    assert.equal(quietDeadlineMs(cycleSilenceMs(5), 1), cycleSilenceMs(0));
  });
});

/**
 * Covers what a run ends as, given why it was interrupted.
 *
 * A cycle killed on its deadline reaches the loop's post-cycle checkpoint in
 * exactly the shape an operator's Stop does — a dead child, a null exit code,
 * no `result` event — so this mapping is the whole of what tells them apart on
 * the runs list, and every way of collapsing it typechecks and reads like an
 * ordinary ending.
 */
describe("what an interrupt makes of a run", () => {
  const at = 1_700_000_000_000;

  it("files a deadline as a failure and a decision as a stop", () => {
    assert.deepEqual(
      interruptOutcome({ kind: "deadline", reason: "no output", pause: false, at }),
      { status: "failed", reason: "no output", resumeAt: null, ending: "deadline" },
    );
    // Nobody decided the one above; somebody decided both of these.
    assert.deepEqual(
      interruptOutcome({ kind: "operator", reason: "Stopped.", pause: false, at }),
      { status: "stopped", reason: "Stopped.", resumeAt: null, ending: "operator_stop" },
    );
    assert.deepEqual(
      interruptOutcome({
        kind: "guard",
        reason: "over budget",
        code: "run_cost",
        pause: false,
        at,
      }),
      { status: "stopped", reason: "over budget", resumeAt: null, ending: "guard:run_cost" },
    );
  });

  /**
   * `runs.ending_code` off the same interrupt. The status alone says `stopped`
   * for a person, a workflow's guard and a restart, so this is the half that
   * tells them apart across runs — and each wrong answer is a plausible code.
   */
  it("names who ended the run, and names nobody it cannot know", () => {
    const ending = (it: Omit<Parameters<typeof interruptOutcome>[0], "at">) =>
      interruptOutcome({ ...it, at }).ending;
    assert.equal(
      ending({ kind: "shutdown", reason: "Restarting.", pause: false }),
      "restart",
    );
    // A workflow taking its members down comes through `stopRun` as an
    // operator stop, and says it was not one.
    assert.equal(
      ending({ kind: "operator", reason: "Halted.", ending: "workflow_guard", pause: false }),
      "workflow_guard",
    );
    // The cycle cap is the run having used what it was given, not a guard.
    assert.equal(
      ending({ kind: "guard", reason: "cap", code: "iterations", pause: false }),
      "cycle_cap",
    );
    // A guard that does not say which: unknown, rather than a guess.
    assert.equal(ending({ kind: "guard", reason: "over", pause: false }), null);
  });

  it("still parks a live-resume step-aside, which ends nothing", () => {
    assert.deepEqual(
      interruptOutcome({
        kind: "guard",
        reason: "window full",
        code: "session_fraction",
        pause: true,
        resumeAt: at + 60_000,
        at,
      }),
      { status: "paused", reason: "window full", resumeAt: at + 60_000, ending: null },
    );
  });
});

/**
 * Covers what a hook is logged as having put in front of the agent.
 *
 * The outputs are the `hook_response` shapes the pinned CLI wrote when it was
 * driven against a stub API, and the expectations are what that stub saw reach
 * the model: a reader that took `output` at its word would log a tool hook's
 * plain stdout as context on every tool call, and one that only read plain text
 * would miss every structured injection.
 */
describe("hookInjection", () => {
  const context = (event: string, text: string) =>
    `${JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: text },
    })}\n`;
  const injected = (event: string, stdout?: string) =>
    hookInjection({ hook_event: event, stdout, outcome: "success" });

  it("reads a structured injection off any event", () => {
    assert.equal(
      injected("PostToolUse", context("PostToolUse", "Run the tests.")),
      "Run the tests.",
    );
    assert.equal(
      injected("SessionStart", context("SessionStart", "Branch is main.")),
      "Branch is main.",
    );
  });

  it("counts plain text only where the CLI injects it", () => {
    assert.equal(
      injected("SessionStart", "winnow: guard active\n"),
      "winnow: guard active",
    );
    assert.equal(
      injected("UserPromptSubmit", "Today is Friday.\n"),
      "Today is Friday.",
    );
    // Measured not to reach the model.
    assert.equal(injected("PostToolUse", "checked\n"), null);
  });

  it("finds nothing in a reply that injects nothing", () => {
    assert.equal(injected("PostToolUse", ""), null);
    assert.equal(injected("PostToolUse"), null);
    // A JSON reply that only steers is not plain text, whatever the event.
    assert.equal(injected("SessionStart", '{"continue":true}'), null);
    assert.equal(injected("PostToolUse", context("PostToolUse", "  ")), null);
  });

  // `output` is stderr and stdout together; only stdout reached the model,
  // and nothing a failing hook printed did.
  it("reads stdout alone, and only from a hook that succeeded", () => {
    assert.equal(
      hookInjection({
        hook_event: "SessionStart",
        output: "a warning\nBranch is main.\n",
        stdout: "Branch is main.\n",
        outcome: "success",
      }),
      "Branch is main.",
    );
    const reply = context("PostToolUse", "Run the tests.");
    assert.equal(
      hookInjection({
        hook_event: "PostToolUse",
        output: `${reply}a warning\n`,
        stdout: reply,
        outcome: "success",
      }),
      "Run the tests.",
    );
    assert.equal(
      hookInjection({
        hook_event: "SessionStart",
        output: "Branch is main.\n",
        stdout: "Branch is main.\n",
        outcome: "error",
      }),
      null,
    );
  });

  it("reads a brace that is not JSON as plain text", () => {
    assert.equal(
      injected("SessionStart", "{draft} is stale"),
      "{draft} is stale",
    );
  });

  // A refusal reached the model, but as a refusal, and `hookRefusal` words it.
  // Logging it here too would tell an operator the hook "added this to the
  // agent's context" about the very line that said it had been blocked.
  it("does not read a refusal as context", () => {
    const deny = `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Read that file already.",
      },
    })}\n`;
    assert.equal(injected("PreToolUse", deny), null);
    assert.equal(
      injected("PostToolUse", '{"decision":"block","reason":"Run the tests."}\n'),
      null,
    );
    assert.equal(
      hookInjection({
        hook_event: "PreToolUse",
        output: "Read that file already.\n",
        stdout: "",
        outcome: "error",
      }),
      null,
    );
  });
});

/**
 * Covers what a hook that refused something is logged as having told the agent.
 *
 * The fixtures are the `hook_response` shapes CLI 2.1.280 wrote against a stub
 * API, with a `stderr` line beside every one because `output` carries it, and
 * the expectations are what the stub saw in the next request: a `PreToolUse`
 * deny and a `PostToolUse` or `Stop` block through stdout, an exit 2 through
 * stderr, and not an exit 1, a `SessionStart` exit 2 or a blocked prompt.
 */
describe("hookRefusal", () => {
  const response = (
    event: string,
    over: {
      stdout?: string;
      stderr?: string;
      outcome?: string;
      exit_code?: number;
    },
  ) => ({
    hook_event: event,
    hook_name: event === "Stop" ? "Stop" : `${event}:Read`,
    outcome: "success",
    exit_code: 0,
    stdout: "",
    stderr: "",
    ...over,
    output: `${over.stderr ?? ""}${over.stdout ?? ""}`,
  });
  const deny = (reason?: string) =>
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
      },
    })}\n`;
  const block = (reason?: string) =>
    `${JSON.stringify({ decision: "block", ...(reason === undefined ? {} : { reason }) })}\n`;

  it("words a PreToolUse deny with its reason, which is how readGuard refuses", () => {
    assert.equal(
      hookRefusal(
        response("PreToolUse", {
          stdout: deny("Already read this turn."),
          stderr: "guard: matched\n",
        }),
      ),
      "PreToolUse:Read hook refused the tool call. The agent was told:\nAlready read this turn.",
    );
  });

  it("says when a deny gave no reason, which the CLI covers with its own words", () => {
    assert.equal(
      hookRefusal(response("PreToolUse", { stdout: deny() })),
      "PreToolUse:Read hook refused the tool call, giving no reason.",
    );
    assert.equal(
      hookRefusal(response("PreToolUse", { stdout: deny("  ") })),
      "PreToolUse:Read hook refused the tool call, giving no reason.",
    );
  });

  it("reads the older top-level block on a PreToolUse as a refusal too", () => {
    assert.equal(
      hookRefusal(response("PreToolUse", { stdout: block("Not on this branch.") })),
      "PreToolUse:Read hook refused the tool call. The agent was told:\nNot on this branch.",
    );
  });

  it("words a PostToolUse and a Stop block by what they did", () => {
    assert.equal(
      hookRefusal(response("PostToolUse", { stdout: block("Run the tests.") })),
      "PostToolUse:Read hook objected to the tool call after it ran. The agent was told:\nRun the tests.",
    );
    assert.equal(
      hookRefusal(response("Stop", { stdout: block("Commit first.") })),
      "Stop hook refused to let the agent stop. The agent was told:\nCommit first.",
    );
  });

  // The whole of stderr reached the model, the hook's own chatter included.
  it("reads an exit 2 from stderr, whole", () => {
    assert.equal(
      hookRefusal(
        response("PreToolUse", {
          outcome: "error",
          exit_code: 2,
          stderr: "guard: matched\nNo secrets.\n",
        }),
      ),
      "PreToolUse:Read hook exited 2 and refused the tool call. The agent was told:\nguard: matched\nNo secrets.",
    );
    assert.equal(
      hookRefusal(response("Stop", { outcome: "error", exit_code: 2, stderr: "Commit first.\n" })),
      "Stop hook exited 2 and refused to let the agent stop. The agent was told:\nCommit first.",
    );
    assert.equal(
      hookRefusal(response("PostToolUse", { outcome: "error", exit_code: 2 })),
      "PostToolUse:Read hook exited 2 and objected to the tool call after it ran, printing nothing.",
    );
  });

  it("finds nothing in a hook the model was not told anything by", () => {
    // Measured: an exit 1's stderr never reached the model.
    assert.equal(
      hookRefusal(response("PostToolUse", { outcome: "error", exit_code: 1, stderr: "oops\n" })),
      null,
    );
    // A crash or a timeout has no exit code to speak of.
    assert.equal(
      hookRefusal(response("PreToolUse", { outcome: "error", stderr: "oops\n" })),
      null,
    );
    // Events whose refusal did not reach the model.
    assert.equal(
      hookRefusal(response("SessionStart", { outcome: "error", exit_code: 2, stderr: "no\n" })),
      null,
    );
    assert.equal(
      hookRefusal(response("UserPromptSubmit", { stdout: block("no") })),
      null,
    );
    // Replies that say nothing against anything.
    assert.equal(hookRefusal(response("PreToolUse", {})), null);
    assert.equal(
      hookRefusal(
        response("PostToolUse", {
          stdout: '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"x"}}',
        }),
      ),
      null,
    );
    assert.equal(
      hookRefusal(response("PreToolUse", { stdout: '{"decision":"approve","reason":"fine"}' })),
      null,
    );
    // `deny` is a PreToolUse word.
    assert.equal(hookRefusal(response("PostToolUse", { stdout: deny("x") })), null);
  });

  it("cuts a long reason at the line's cap and marks it", () => {
    const line = hookRefusal(
      response("PreToolUse", { stdout: deny("x".repeat(5_000)) }),
    );
    assert.ok(line?.endsWith(`${"x".repeat(2_000)}…`));
  });
});

describe("permissionDenials", () => {
  it("names the command, because every denial's tool_name is Bash", () => {
    // The shape is copied from a real `result` event: tool_name is the tool,
    // and what was actually refused is in tool_input.command.
    assert.deepEqual(
      permissionDenials([
        {
          tool_name: "Bash",
          tool_use_id: "toolu_01",
          tool_input: { command: "git push", description: "Run git push" },
        },
      ]),
      ["Bash (git push)"],
    );
  });

  it("groups a refusal the agent retried, which is how they arrive", () => {
    const denials = permissionDenials([
      { tool_name: "Bash", tool_input: { command: "git commit -am 'x'" } },
      { tool_name: "Bash", tool_input: { command: "git commit -am 'x'" } },
      { tool_name: "WebFetch" },
    ]);
    assert.deepEqual(denials, ["Bash (git commit -am 'x') ×2", "WebFetch"]);
  });

  it("is empty for a build that stops sending the field", () => {
    // Read defensively on purpose: this shape was captured from one CLI build,
    // and a cycle must not fail to finish because its result event changed.
    for (const raw of [undefined, null, "nope", [], [{}], [{ tool_name: "" }]]) {
      assert.deepEqual(permissionDenials(raw), []);
    }
  });
});

/**
 * A tool's outcome, which is the half of a `stream-json` cycle this app used to
 * drop whole.
 *
 * The failure it exists for is silent by construction: a `git push` the one
 * configured token does not reach answers 403 *inside* the tool call, the agent
 * carries on, the cycle emits `result`, and the run is written `completed` —
 * with a `tool` row on the log saying the command was attempted and nothing
 * after it. Nothing on any page in this app tells that run from one that
 * pushed. So every case below is either "the failure is recorded, named" or
 * "nothing else changed", and the second is the longer list.
 *
 * The shapes are quoted from real transcripts written by the pinned CLI
 * (2.1.226), not invented: a string `content` for an ordinary tool, an array of
 * blocks for one that answers with several.
 */
describe("failed tool results", () => {
  const push = "git push -u origin uf/acme-web-1-1a2b3c4d";
  const calls = new Map([
    ["toolu_01", { name: "Bash", command: push }],
    ["toolu_02", { name: "Read", command: "/repo/src/index.ts" }],
  ]);
  const acc = { toolCalls: calls, subagentNames: new Map<string, string>() };

  /** One `user` event carrying one block, which is how they arrive. */
  const userEvent = (
    block: Record<string, unknown>,
    envelope: Record<string, unknown> = {},
  ) => ({
    type: "user",
    message: { role: "user", content: [block] },
    session_id: "s1",
    ...envelope,
  });

  it("names the tool and the command the result answers", () => {
    // The whole point: a `tool_result` carries the id of its call and no name,
    // so a failure that does not reach back for the command is a danger row
    // reading "tool failed — remote: Permission … denied", which does not say
    // which of a cycle's commands it was.
    const failures = toolResultFailures(
      userEvent({
        type: "tool_result",
        tool_use_id: "toolu_01",
        content:
          "remote: Permission to acme/web.git denied to uf-bot.\nfatal: unable to access 'https://github.com/acme/web.git/': The requested URL returned error: 403",
        is_error: true,
      }),
      acc,
    );

    assert.equal(failures.length, 1);
    assert.equal(failures[0].name, "Bash");
    assert.equal(failures[0].command, push);
    assert.equal(failures[0].toolUseId, "toolu_01");
    assert.match(failures[0].text, /error: 403$/);
    // Flattened, because no row in the log renders a stored newline: left in,
    // the second half of the message is a line the reader never sees.
    assert.equal(failures[0].text.includes("\n"), false);
  });

  it("records a result whose call it never saw, rather than dropping it", () => {
    // A stream this app joined mid-conversation, or a call whose block carried
    // no id. The text is the half an operator acts on, so "some tool failed
    // with this" beats silence.
    const [failure] = toolResultFailures(
      userEvent({
        type: "tool_result",
        tool_use_id: "toolu_99",
        content: "Exit code 1",
        is_error: true,
      }),
      acc,
    );

    assert.equal(failure.name, "tool");
    assert.equal(failure.command, "");
    assert.equal(failure.text, "Exit code 1");
  });

  it("reads the array shape a tool that answers in blocks uses", () => {
    const [failure] = toolResultFailures(
      userEvent({
        type: "tool_result",
        tool_use_id: "toolu_02",
        content: [
          { type: "text", text: "File does not exist." },
          { type: "text", text: "Did you mean src/index.tsx?" },
        ],
        is_error: true,
      }),
      acc,
    );

    assert.equal(failure.name, "Read");
    assert.equal(failure.text, "File does not exist. Did you mean src/index.tsx?");
  });

  it("keeps a sub-agent's failure the sub-agent's", () => {
    // Same routing as a forwarded turn's text, and for the same reason: a
    // failed `Bash` between two of the main thread's lines reads as the main
    // thread's, which sends the operator to the wrong place for the cause.
    const delegated = {
      toolCalls: calls,
      subagentNames: new Map([["toolu_task", "reviewer"]]),
    };
    const block = {
      type: "tool_result",
      tool_use_id: "toolu_01",
      content: "denied",
      is_error: true,
    };

    const [onEnvelope] = toolResultFailures(
      userEvent(block, { parent_tool_use_id: "toolu_task" }),
      delegated,
    );
    assert.equal(onEnvelope.parentToolUseId, "toolu_task");
    assert.equal(onEnvelope.subagent, "reviewer");

    // The message as a fallback, because a key that moved must fail *towards*
    // treating a delegated call as delegated.
    const [onMessage] = toolResultFailures(
      {
        type: "user",
        message: {
          role: "user",
          content: [block],
          parent_tool_use_id: "toolu_task",
        },
      },
      delegated,
    );
    assert.equal(onMessage.parentToolUseId, "toolu_task");

    // The main thread's own failure carries neither key, so nothing downstream
    // can attribute it to a sub-agent that was never asked.
    const [own] = toolResultFailures(userEvent(block), delegated);
    assert.equal(own.parentToolUseId, undefined);
    assert.equal(own.subagent, undefined);
  });

  it("records nothing for a result that worked, or a shape that moved", () => {
    // `run_events` grows without bound and this branch sees every tool result
    // in the cycle, so anything short of `is_error === true` records nothing.
    // The direction matters: a renamed field costs the failures, where a
    // truthiness test on a field that changed meaning costs the whole log.
    const shapes: Array<Record<string, unknown>> = [
      { type: "tool_result", tool_use_id: "toolu_01", content: "ok" },
      {
        type: "tool_result",
        tool_use_id: "toolu_01",
        content: "ok",
        is_error: false,
      },
      {
        type: "tool_result",
        tool_use_id: "toolu_01",
        content: "ok",
        is_error: "true",
      },
      { type: "text", text: "not a tool result at all" },
    ];
    for (const block of shapes) {
      assert.deepEqual(toolResultFailures(userEvent(block), acc), []);
    }
  });

  it("survives a build that stops sending the shape", () => {
    // `permissionDenials`' rule: every field here was captured from one CLI
    // build, and a cycle must not fail to finish because one of them moved.
    const events: Array<Record<string, unknown>> = [
      { type: "user" },
      { type: "user", message: {} },
      { type: "user", message: { content: "a string now" } },
      { type: "user", message: { content: [null, 7, "text"] } },
    ];
    for (const ev of events) {
      assert.deepEqual(toolResultFailures(ev, acc), []);
    }
  });

  it("clips the output, because this is a log line and not the output", () => {
    const [failure] = toolResultFailures(
      userEvent({
        type: "tool_result",
        tool_use_id: "toolu_01",
        content: "x".repeat(5_000),
        is_error: true,
      }),
      acc,
    );

    assert.equal(failure.text.length, 600);
    assert.equal(failure.text.endsWith("…"), true);
  });
});

/**
 * `tool_progress`, which is the only thing this app has that says a cycle is
 * working rather than wedged.
 *
 * Every failure here is silent and reads as a healthy run: a strip that says a
 * twelve-minute build started eleven seconds ago, a duration that walks
 * backwards every half minute, or a row per heartbeat where there should be one
 * row per call. The shapes below were measured against Claude Code 2.1.266 —
 * a 95-second foreground `Bash` produced heartbeats at 30, 60 and 90 seconds,
 * each carrying the call's own id under `parent_tool_use_id` and a fresh
 * `<id>-heartbeat-<n>` of its own.
 */
describe("tool heartbeats", () => {
  const calls = new Map([
    ["toolu_01", { name: "Bash", command: "npm run build" }],
    // What a `Task` call is recorded as. The heartbeat for the same call names
    // it `Agent`, which is why the reading prefers this one.
    ["toolu_02", { name: "Task", command: "typescript: fix the failing test" }],
  ]);

  const heartbeat = (
    id: string,
    elapsed: number,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "tool_progress",
    tool_use_id: `${id}-heartbeat-0`,
    tool_name: "Bash",
    parent_tool_use_id: id,
    elapsed_time_seconds: elapsed,
    heartbeat: true,
    session_id: "s1",
    uuid: "u1",
    ...extra,
  });

  it("dates the start from the CLI's own elapsed figure", () => {
    // The whole point. The frame says how long the tool has been running and
    // the strip counts up from when it started, so a page that joins a build
    // eight minutes in must show eight minutes and not zero.
    const now = 1_700_000_000_000;
    const entry = toolProgressReading(
      heartbeat("toolu_01", 480),
      calls,
      new Map(),
      now,
    );

    assert.notEqual(entry, null);
    assert.equal(entry?.startedAt, now - 480_000);
    assert.equal(entry?.seenAt, now);
  });

  it("keys on the call and not on the heartbeat's own id", () => {
    // A new `tool_use_id` arrives every 30 seconds. Keyed on that, a
    // twenty-minute build is forty rows on a strip that has room for two.
    const entry = toolProgressReading(
      heartbeat("toolu_01", 30),
      calls,
      new Map(),
      1_700_000_000_000,
    );

    assert.equal(entry?.toolUseId, "toolu_01");
  });

  it("holds the first start against every later heartbeat", () => {
    // `elapsed_time_seconds` is whole seconds off the CLI's clock and each
    // frame crosses a pipe, so a start recomputed every 30 seconds walks the
    // operator's duration backwards and forwards for as long as the tool runs.
    const now = 1_700_000_000_000;
    const first = toolProgressReading(
      heartbeat("toolu_01", 30),
      calls,
      new Map(),
      now,
    );
    const live = new Map([[first!.toolUseId, first!]]);

    // 30 seconds later, and the CLI's own figure has drifted by a second.
    const second = toolProgressReading(
      heartbeat("toolu_01", 59),
      calls,
      live,
      now + 30_000,
    );

    assert.equal(second?.startedAt, first?.startedAt);
    assert.equal(second?.seenAt, now + 30_000);
  });

  it("takes the name the log already gave the call", () => {
    // The CLI calls the `Task` tool `Agent` on the heartbeat. One page must not
    // have two names for one call — the strip would name a delegation the log
    // four lines above does not mention.
    const entry = toolProgressReading(
      heartbeat("toolu_02", 30, { tool_name: "Agent" }),
      calls,
      new Map(),
      1_700_000_000_000,
    );

    assert.equal(entry?.name, "Task");
    assert.equal(entry?.command, "typescript: fix the failing test");
  });

  it("falls back to the CLI's name for a call it never saw", () => {
    // A stream joined mid-conversation. The name is still worth drawing; the
    // command is not available and says so with null rather than an empty
    // string, which the strip would render as a call with no arguments.
    const entry = toolProgressReading(
      heartbeat("toolu_99", 30, { tool_name: "WebFetch" }),
      calls,
      new Map(),
      1_700_000_000_000,
    );

    assert.equal(entry?.name, "WebFetch");
    assert.equal(entry?.command, null);
  });

  it("reads a sub-agent retry as a retry and an ordinary frame as neither", () => {
    // The one variant that is not "still working": the CLI is waiting out an
    // API error rather than running a tool, and a run whose sub-agent is on its
    // third attempt may be about to park.
    const retrying = toolProgressReading(
      heartbeat("toolu_02", 0, {
        heartbeat: undefined,
        subagent_type: "typescript",
        subagent_retry: {
          agent_id: "a1",
          attempt: 2,
          max_retries: 3,
          retry_delay_ms: 4_000,
          error_status: 529,
          error_category: "overloaded",
        },
      }),
      calls,
      new Map(),
      1_700_000_000_000,
    );

    assert.deepEqual(retrying?.retry, { attempt: 2, maxRetries: 3 });
    assert.equal(
      toolProgressReading(
        heartbeat("toolu_01", 30),
        calls,
        new Map(),
        1_700_000_000_000,
      )?.retry,
      null,
    );
  });

  it("refuses a frame with no call to key on", () => {
    // An entry under an empty id is a row per heartbeat, each of them
    // anonymous — worse than drawing nothing, which is what this returns.
    assert.equal(
      toolProgressReading(
        { type: "tool_progress", elapsed_time_seconds: 30 },
        calls,
        new Map(),
        1_700_000_000_000,
      ),
      null,
    );
  });

  it("dates an unreadable elapsed figure from now rather than from 1970", () => {
    // The direction matters: a missing figure costs the strip the minutes
    // before this page joined, where `Number(undefined)` taken at face value
    // would say the tool has been running since the epoch.
    const now = 1_700_000_000_000;
    for (const elapsed of [undefined, null, -5, "soon", Number.NaN]) {
      const entry = toolProgressReading(
        { ...heartbeat("toolu_01", 0), elapsed_time_seconds: elapsed },
        calls,
        new Map(),
        now,
      );
      assert.equal(entry?.startedAt, now);
    }

    // A figure that arrives as a string is still a figure, and losing eight
    // minutes of a build's age to a field that changed type would be silent.
    assert.equal(
      toolProgressReading(
        { ...heartbeat("toolu_01", 0), elapsed_time_seconds: "480" },
        calls,
        new Map(),
        now,
      )?.startedAt,
      now - 480_000,
    );
  });
});

describe("cycleCostAfterResult", () => {
  // The failure this is written against is silent and it is money: nothing
  // throws, the cycle exits 0, the log reads like an ordinary run, and the only
  // evidence is a figure on the run page that no other reading agrees with —
  // including the one `maxRunCostUSD` is compared against.

  it("takes a second result's total whole, because it already contains the first", () => {
    // Run 075f7959, verbatim. One child, two terminal `result` events in the
    // same millisecond: the agent's turn ended while a background `Explore`
    // sub-agent was still running, and the same session was woken again when it
    // answered. `total_cost_usd` is the session's running total, so $9.330155
    // *is* the whole cycle — telemetry recorded exactly that across all 110 of
    // the session's requests. Summing them stored $16.355574, 75% over.
    const first = cycleCostAfterResult(0, 7.025419);
    assert.equal(first, 7.025419);
    assert.equal(cycleCostAfterResult(first, 9.330155), 9.330155);
  });

  it("leaves a figure already reported standing when the next reading is missing", () => {
    // The whole risk of assigning rather than accumulating. A `result` whose
    // cost field is absent, unparseable or zero says nothing about the session,
    // and must not be able to erase what an earlier one measured — that would
    // trade a cycle overstated by 75% for one silently reported at $0.
    for (const absent of [undefined, null, "", "n/a", NaN, 0, -1]) {
      assert.equal(cycleCostAfterResult(7.025419, absent), 7.025419);
    }
    // …and a first reading of nothing is still nothing, rather than a NaN that
    // would poison `spent_usd` for the rest of the run.
    assert.equal(cycleCostAfterResult(0, undefined), 0);
  });

  it("does not go backwards on an out-of-order reading", () => {
    // A running total is monotone, so the larger and the last agree on every
    // well-formed stream. Where they could differ the stream is already wrong,
    // and understating spend is the direction a budget guard cannot recover
    // from.
    assert.equal(cycleCostAfterResult(9.330155, 7.025419), 9.330155);
  });

  it("is scoped to one child, so a new session's lower total is not swallowed", () => {
    // Not a property of this function but of where it is called. Each child
    // folds its own results from zero, and what a child adds to the run is
    // `cycleSpendOf`'s question. A fold carried across the run would answer it
    // wrongly for a child that opened a fresh session, whose running total
    // starts again below the last one's.
    const before = cycleCostAfterResult(0, 7.025419);
    const fresh = cycleCostAfterResult(0, 2.5);
    assert.equal(fresh, 2.5);
    assert.equal(
      cycleSpendOf({
        sessionCostUSD: before,
        resumedSessionId: null,
        reportedSessionId: "fresh",
        reportedUSD: fresh,
      }).costUSD,
      2.5,
    );
  });
});

describe("cycleSpendOf", () => {
  // Both ways of getting this wrong are silent and both are money: too much
  // and a run is stopped at a fraction of its limit, too little and it runs
  // past one. The premise — a resumed child reports its session's running
  // total — was read off the pinned binary, not run.
  const bank = (
    sessionCostUSD: number | null,
    resumedSessionId: string | null,
    reportedSessionId: string | null,
    reportedUSD: number,
  ) => cycleSpendOf({ sessionCostUSD, resumedSessionId, reportedSessionId, reportedUSD });

  it("banks each resumed cycle's increase, and measures the next from its total", () => {
    // The `cost-state` records of one UsageFoundry run, three work cycles on
    // one session. Added whole they came to $30.73 for $11.97 of work.
    let baseline: number | null = null;
    let resumed: string | null = null;
    const banked = [8.415, 10.34, 11.97].map((reported) => {
      const cycle = bank(baseline, resumed, "s", reported);
      baseline = cycle.sessionCostUSD;
      resumed = "s";
      return Number(cycle.costUSD.toFixed(6));
    });
    assert.deepEqual(banked, [8.415, 1.925, 1.63]);
    assert.equal(baseline, 11.97);
  });

  it("banks the whole figure when the cycle resumed nothing", () => {
    // The first cycle, a fresh start, or a pick-up whose session has expired:
    // a new ledger starts at zero, so the old one's total is not in it.
    assert.deepEqual(bank(8, null, "t", 6), { costUSD: 6, sessionCostUSD: 6 });
  });

  it("banks the whole figure when the CLI answered under another session", () => {
    assert.deepEqual(bank(8, "s", "t", 6), { costUSD: 6, sessionCostUSD: 6 });
  });

  it("banks the whole figure when there is nothing to subtract", () => {
    // A run whose row predates the column: the old over-count, once.
    assert.deepEqual(bank(null, "s", "s", 6), { costUSD: 6, sessionCostUSD: 6 });
  });

  it("banks the whole figure when the running total went down", () => {
    // A ledger that was not restored — the one way `turnCostOf`'s rule can see
    // it — and the difference would bank nothing for a cycle that cost $3.
    assert.deepEqual(bank(8, "s", "s", 3), { costUSD: 3, sessionCostUSD: 3 });
  });

  it("measures nothing from a figure no session was named for", () => {
    assert.deepEqual(bank(8, "s", null, 9), { costUSD: 9, sessionCostUSD: null });
  });

  it("keeps the baseline across a cycle that reported nothing on the same ledger", () => {
    // Killed before `result`: the estimate goes to its own column, and the
    // next resume restores this same ledger.
    assert.deepEqual(bank(8, "s", "s", 0), { costUSD: 0, sessionCostUSD: 8 });
    assert.deepEqual(bank(8, "s", null, 0), { costUSD: 0, sessionCostUSD: 8 });
  });

  it("clears the baseline when a cycle that reported nothing opened another ledger", () => {
    // Nobody saw that ledger's total, so the next figure is banked whole
    // rather than measured from a total that belongs to another session.
    assert.deepEqual(bank(8, null, "t", 0), { costUSD: 0, sessionCostUSD: null });
    assert.deepEqual(bank(8, "s", "t", 0), { costUSD: 0, sessionCostUSD: null });
  });
});

describe("matchesCopyGlobs", () => {
  // Every one of these is a file `seedWorktree` either copies into a fresh
  // checkout or leaves out, and both mistakes surface inside a tool call: an
  // agent whose first command wants an env file that is not there, or a secret
  // the operator named in an exclusion sitting in a worktree anyway.

  it("reads * as any run of characters", () => {
    assert.equal(matchesCopyGlobs(".env.local", [".env.*"]), true);
    assert.equal(matchesCopyGlobs(".env", [".env.*"]), false);
    assert.equal(matchesCopyGlobs("env.local", [".env.*"]), false);
  });

  it("reads ? as exactly one character, not as a quantifier", () => {
    // The whole of the defect: `?` used to reach the regex unescaped and
    // untranslated, making the preceding token optional — so each of these
    // three answered the opposite of what was asked.
    assert.equal(matchesCopyGlobs(".env", [".env?"]), false);
    assert.equal(matchesCopyGlobs(".envx", [".env?"]), true);
    assert.equal(matchesCopyGlobs(".en", [".env?"]), false);
  });

  it("reads ? the same way inside a negation", () => {
    // Where it is most expensive: a wrong answer here copies a file the
    // operator wrote an exclusion for, or withholds one they did not.
    const globs = [".env.*", "!.env?.local"];
    assert.equal(matchesCopyGlobs(".envx.local", globs), false);
    assert.equal(matchesCopyGlobs(".env.local", globs), true);
  });

  it("keeps every other regex metacharacter literal", () => {
    assert.equal(matchesCopyGlobs("aXc", ["a.c"]), false);
    assert.equal(matchesCopyGlobs("a.c", ["a.c"]), true);
    assert.equal(matchesCopyGlobs("ab", ["a+b"]), false);
    assert.equal(matchesCopyGlobs("a+b", ["a+b"]), true);
    assert.equal(matchesCopyGlobs("a", ["(a|b)"]), false);
    assert.equal(matchesCopyGlobs("(a|b)", ["(a|b)"]), true);
  });

  it("lets a later pattern overrule an earlier one, in both directions", () => {
    const globs = [".env", ".env.*", "!.env.example"];
    assert.equal(matchesCopyGlobs(".env", globs), true);
    assert.equal(matchesCopyGlobs(".env.local", globs), true);
    assert.equal(matchesCopyGlobs(".env.example", globs), false);
    assert.equal(matchesCopyGlobs("package.json", globs), false);
    // A re-inclusion after an exclusion wins, because later patterns win.
    assert.equal(matchesCopyGlobs(".env.example", [...globs, ".env.example"]), true);
  });

  it("matches a path below the root only when the pattern names one", () => {
    // The half that could not be expressed at all: the walk read one directory
    // and matched a bare filename, so a monorepo's `apps/web/.env` was
    // unreachable whatever the operator typed.
    assert.equal(matchesCopyGlobs("apps/web/.env", ["apps/web/.env"]), true);
    assert.equal(matchesCopyGlobs("apps/web/.env", ["apps/*/.env"]), true);
    assert.equal(matchesCopyGlobs("apps/web/.env.local", ["apps/web/.env.*"]), true);
    // And the half that must not change with it: a bare filename still means a
    // file at the root. Reading `.env` as "any .env anywhere" would silently
    // widen every install's existing list.
    assert.equal(matchesCopyGlobs("apps/web/.env", [".env"]), false);
    assert.equal(matchesCopyGlobs("apps/web/.env", ["*"]), false);
  });

  it("refuses a pattern that climbs out of the repository", () => {
    // This walks the operator's own checkout and copies into an agent's, so a
    // pattern is not a place to resolve `..` from.
    assert.equal(matchesCopyGlobs(".env", ["../.env"]), false);
    assert.equal(matchesCopyGlobs("x/.env", ["x/../.env"]), false);
    assert.equal(matchesCopyGlobs(".env", ["/.env"]), false);
  });
});

/**
 * Which paths a seeding pass copies, given a repository and a list.
 *
 * The traversal is half the decision and it used to be a single `readdirSync`
 * of the repository root, so it is injected here rather than left on the disk:
 * both ways of getting this wrong are a checkout that starts without its
 * configuration, and the agent finds out inside a tool call, one billed cycle
 * later.
 */
describe("planSeedCopies", () => {
  type Tree = Record<string, { files?: string[]; dirs?: string[] }>;

  function readerFor(tree: Tree, opened?: string[]) {
    return (rel: string) => {
      opened?.push(rel);
      const node = tree[rel] ?? {};
      return [
        ...(node.files ?? []).map((name) => ({ name, isFile: true, isDirectory: false })),
        ...(node.dirs ?? []).map((name) => ({ name, isFile: false, isDirectory: true })),
      ];
    };
  }

  const monorepo: Tree = {
    "": { files: [".env.example", "package.json"], dirs: ["apps", "node_modules", ".git"] },
    apps: { dirs: ["web", "api"] },
    "apps/web": { files: [".env", ".env.example"] },
    "apps/api": { files: ["local.settings.json"] },
  };

  it("reaches a file below the root when a pattern names it", () => {
    assert.deepEqual(
      planSeedCopies(["apps/web/.env"], readerFor(monorepo)),
      ["apps/web/.env"],
    );
  });

  it("still honours an exclusion at depth, later pattern winning", () => {
    assert.deepEqual(
      planSeedCopies(["apps/*/.env*", "!apps/web/.env.example"], readerFor(monorepo)),
      ["apps/web/.env"],
    );
  });

  it("opens only the directories a pattern's own segments ask for", () => {
    // The property that keeps this affordable before every isolated checkout:
    // the default list costs exactly one readdir and no repository is walked
    // whole. `node_modules` and `.git` are never opened because no pattern
    // names them.
    const opened: string[] = [];
    assert.deepEqual(
      planSeedCopies([".env", ".env.*", "!.env.example"], readerFor(monorepo, opened)),
      [],
    );
    assert.deepEqual(opened, [""]);

    const openedDeep: string[] = [];
    planSeedCopies(["apps/web/.env"], readerFor(monorepo, openedDeep));
    assert.deepEqual(openedDeep, ["", "apps", "apps/web"]);
  });

  it("copies nothing for a repository whose list is empty", () => {
    assert.deepEqual(planSeedCopies([], readerFor(monorepo)), []);
  });

  it("never opens the checkout store a repository at the mount root holds", () => {
    // The store is at that repository's root, and each slot in it has its own
    // copy of the files a pattern names: another run's `.env` copied into this
    // run's checkout.
    const mountRoot: Tree = {
      "": { dirs: ["apps", ".uf-worktrees"] },
      apps: { dirs: ["web"] },
      "apps/web": { files: [".env"] },
      ".uf-worktrees": { dirs: ["vault-1"] },
      ".uf-worktrees/vault-1": { files: [".env"] },
    };
    const opened: string[] = [];
    assert.deepEqual(planSeedCopies(["*/*/.env"], readerFor(mountRoot, opened)), ["apps/web/.env"]);
    assert.ok(!opened.includes(".uf-worktrees"), `opened ${opened.join(", ")}`);
  });

  it("bounds a wildcard directory segment rather than trusting the tree", () => {
    // A pattern with a wildcard directory segment is the one shape whose walk
    // is not bounded by the pattern itself, against a repository this app did
    // not write.
    const wide: Tree = {
      "": { dirs: Array.from({ length: 500 }, (_, i) => `d${i}`) },
    };
    for (let i = 0; i < 500; i++) wide[`d${i}`] = { files: [".env"] };

    const opened: string[] = [];
    const copied = planSeedCopies(["*/.env"], readerFor(wide, opened));
    assert.ok(opened.length <= 200, `opened ${opened.length} directories`);
    assert.ok(copied.length > 0 && copied.length < 500);
  });
});

describe("copyGlobsFor", () => {
  const mounts = [
    { id: "work", label: "Work", path: "/workspace" },
    { id: "notes", label: "Notes", path: "/workspace2" },
  ];
  const globalList = [".env", ".env.*", "!.env.example"];

  it("falls back to the install-wide list when nothing names the folder", () => {
    const picked = copyGlobsFor("/workspace/acme/web", globalList, {}, mounts);
    assert.deepEqual(picked, { globs: globalList, key: null });
  });

  it("lets two repositories be seeded differently from one setting", () => {
    // The whole of the finding: one list has to be simultaneously correct for
    // every repository, so a monorepo and an Azure Functions app end up seeding
    // each other's patterns.
    const byRepo = {
      "acme/web": ["apps/web/.env.local"],
      "acme/api": ["local.settings.json"],
    };
    assert.deepEqual(copyGlobsFor("/workspace/acme/web", globalList, byRepo, mounts).globs, [
      "apps/web/.env.local",
    ]);
    assert.deepEqual(copyGlobsFor("/workspace/acme/api", globalList, byRepo, mounts).globs, [
      "local.settings.json",
    ]);
  });

  it("takes a key absolute as well as relative to a mount", () => {
    const byRepo = { "/workspace2/scratch": ["config/local.yml"] };
    assert.deepEqual(copyGlobsFor("/workspace2/scratch", globalList, byRepo, mounts).globs, [
      "config/local.yml",
    ]);
  });

  it("prefers the longest key, so a parent is a default and not a verdict", () => {
    const byRepo = { acme: ["shared.env"], "acme/web": ["apps/web/.env"] };
    assert.equal(copyGlobsFor("/workspace/acme/api", globalList, byRepo, mounts).key, "acme");
    assert.equal(
      copyGlobsFor("/workspace/acme/web", globalList, byRepo, mounts).key,
      "acme/web",
    );
  });

  it("honours an empty list as an answer rather than an absence", () => {
    // "This repository copies nothing" is the one thing the global list cannot
    // say, and falling back here would hand it every pattern instead.
    const picked = copyGlobsFor("/workspace/acme/web", globalList, { "acme/web": [] }, mounts);
    assert.deepEqual(picked, { globs: [], key: "acme/web" });
  });
});

describe("seedReport", () => {
  const globs = [".env", ".env.*"];

  it("names what it copied", () => {
    assert.equal(seedReport([".env", "apps/web/.env"], [], globs, 0), " (copied .env, apps/web/.env)");
  });

  it("keeps the copied clause when a file was also left out", () => {
    // The lines after the checkout's own name what was left out; what the
    // clause is for is what reached the checkout.
    assert.equal(seedReport([".env"], [], globs, 1), " (copied .env)");
  });

  it("tells a repository with nothing to seed from a list that matched nothing", () => {
    // These were the same line — the `(copied …)` clause simply absent — so a
    // checkout that needed configuration and got none looked exactly like one
    // that needed none. The second costs a billed cycle, and an agent under
    // `acceptEdits` may commit a placeholder config onto the branch.
    assert.equal(seedReport([], [], globs, 0), " (nothing to seed)");

    const missed = seedReport([], ["apps/web/.env.local"], globs, 0);
    assert.match(missed, /nothing seeded/);
    assert.match(missed, /apps\/web\/\.env\.local/);
    assert.match(missed, /matched none of \.env, \.env\.\*/);
  });

  it("counts the rest rather than listing every ignored file", () => {
    const many = ["a", "b", "c", "d", "e"];
    const line = seedReport([], many, globs, 0);
    assert.match(line, /5 gitignored files here — a, b, c and 2 more/);
  });

  it("does not call a file the list matched and the seed left out nothing to seed, or unmatched", () => {
    // Every seed file was refused for a link, or failed to copy: the repository
    // did need seeding and the list did match, so neither of the other two
    // clauses is true, and the lines after this one name the files.
    const line = seedReport([], [], globs, 2);
    assert.equal(line, " (nothing seeded: 2 left out, named below)");
    assert.doesNotMatch(line, /nothing to seed|matched none of/);
  });

  it("says both when files were left out and others matched nothing", () => {
    const line = seedReport([], ["apps/web/.env.local"], globs, 1);
    assert.match(line, /^ \(nothing seeded: 1 left out, named below; 1 gitignored file here — apps\/web\/\.env\.local — matched none of \.env, \.env\.\*\)$/);
  });
});

describe("withoutLeftOut", () => {
  it("drops the ignored files the seed matched and left out, and only those", () => {
    assert.deepEqual(
      withoutLeftOut([".env", "apps/web/.env.local", "config/.env"], [".env", "config/.env"]),
      ["apps/web/.env.local"],
    );
  });

  it("takes every file under a directory the seed refused, and none beside it", () => {
    assert.deepEqual(
      withoutLeftOut(["config/.env", "config/deep/.env", "configs/.env", "other/.env"], ["config/"]),
      ["configs/.env", "other/.env"],
    );
  });

  it("takes everything when the repository root itself was refused", () => {
    assert.deepEqual(withoutLeftOut([".env", "apps/web/.env"], ["./"]), []);
  });

  it("changes nothing when nothing was left out", () => {
    assert.deepEqual(withoutLeftOut([".env"], []), [".env"]);
  });
});

/**
 * Covers which `blocked` rows `reopenRun` picks up, and what each becomes.
 *
 * `blocked` splits two ways and the split is silent: the dependency kind never
 * reached a workspace and rejoins at `waiting`, where `admitWaiting` plans one;
 * the guard kind was refused by its own budget *after* `ensureWorktree` had
 * already given it a checkout, so it rejoins the queue. Refusing the second was
 * exactly backwards — raising the limit is the fix for such a run, and taking a
 * budget is why this function has the shape it does — and it left the operator
 * retyping the prompt and the guards into the new-run form, with the run's
 * branch orphaned in a slot a later run can take.
 *
 * The two ways of getting this wrong are the reason it is worth a test: sending
 * the guard kind back to `waiting` allocates a second checkout slot on top of
 * the first, and both readings typecheck and throw nothing. So the assertion is
 * the status *and* `work_dir`, never just the `ok`.
 *
 * Unlike everything above it this one is not a pure function, and it earns the
 * database on `haltedMembers.test.ts`'s terms: what it pins is a state
 * transition, and `reopenRun` is where that transition is decided. The rows are
 * inserted rather than built through `createRun`, which would drag in a git
 * probe and a real spawn.
 */
describe("picking up a blocked run", () => {
  /** Room for the reopen, so nothing but the status gate can be what refuses. */
  const RAISED: Partial<BudgetPolicy> = {
    maxIterations: 5,
    maxDurationMinutes: 60,
  };
  const BUDGET_BLOB = '{"maxIterations":1,"permissionMode":"acceptEdits"}';
  let seq = 0;

  function insertRun(fields: {
    status: string;
    workDir: string | null;
    folder?: string;
  }): string {
    const id = `reopen-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, finished_at, stop_reason, work_dir)
         VALUES (?, ?, 'do the thing', ?, ?, 1, 0, ?, ?, 'refused', ?)`,
      )
      .run(
        id,
        fields.folder ?? `${ws}/RepoOne`,
        fields.status,
        BUDGET_BLOB,
        Date.now() + seq,
        Date.now() + seq,
        fields.workDir,
      );
    return id;
  }

  it("re-queues one its own guard refused, keeping the workspace it has", () => {
    // What `startRun` writes when the pre-cycle guard refuses cycle 1: blocked,
    // nothing spent, and a `work_dir` because `ensureWorktree` ran before it.
    const refused = insertRun({ status: "blocked", workDir: `${ws}/RepoOne` });
    // A run already in that folder, so `promoteQueued` at the end of the reopen
    // has nothing to start. The subject here is the row, not the spawn.
    insertRun({ status: "running", workDir: `${ws}/RepoOne` });

    const outcome = reopenRun(refused, RAISED);

    assert.equal(
      outcome.ok,
      true,
      outcome.ok ? "" : `refused: ${outcome.reason}`,
    );
    const row = getRun(refused)!;
    assert.equal(row.status, "queued", "it has a workspace, so it joins the queue");
    assert.equal(
      row.work_dir,
      `${ws}/RepoOne`,
      "the workspace it was refused with must survive — re-planning one through " +
        "`admitWaiting` would allocate a second checkout slot and orphan the first",
    );
    assert.equal(row.max_iterations, 5, "the raised budget is what it carries back");
    assert.equal(row.stop_reason, null);
    assert.equal(row.finished_at, null);
  });

  it("still sends one blocked behind a dependency back to waiting", () => {
    // The other half of the split, and the control: this row never reached a
    // workspace, so it must not be queued with a null `work_dir`.
    const dependency = insertRun({ status: "stopped", workDir: `${ws}/Other` });
    const dependent = insertRun({ status: "blocked", workDir: null });
    db()
      .prepare(
        "INSERT INTO run_deps (run_id, depends_on, edge, continue_branch, created_at)" +
          " VALUES (?, ?, 'on-success', 0, ?)",
      )
      .run(dependent, dependency, Date.now());

    assert.equal(reopenRun(dependent, RAISED).ok, true);

    // Asked again and re-blocked inside the same call, because the run in front
    // of it is still terminal having run no cycle. What matters is that it went
    // through the admission that plans a workspace rather than round it.
    const row = getRun(dependent)!;
    assert.notEqual(row.status, "queued");
    assert.equal(row.work_dir, null);
  });

  it("clears the parked total with the clock it corrects", () => {
    // `paused_ms` is a correction to the span since `started_at`, and this
    // statement nulls `started_at`. Carried over, a run that had sat out two
    // 5-hour windows would come back with ten hours of credit against a
    // duration cap it has not spent a minute of — a guard switched off by a
    // column nobody looks at, on a row that reads completely ordinary.
    const stopped = insertRun({ status: "stopped", workDir: `${ws}/RepoOne` });
    db()
      .prepare("UPDATE runs SET paused_ms=?, paused_at=? WHERE id=?")
      .run(10 * 3_600_000, Date.now() - 3_600_000, stopped);
    // Something else in that folder, so the promotion at the end starts nothing.
    insertRun({ status: "running", workDir: `${ws}/RepoOne` });

    assert.equal(reopenRun(stopped, RAISED).ok, true);

    const row = getRun(stopped)!;
    assert.equal(row.started_at, null, "the clock restarts");
    assert.equal(row.paused_ms, 0, "and so does what is subtracted from it");
    assert.equal(row.paused_at, null);
  });

  it("gives a run that ran out of waits its refusal allowance back, and nothing else", () => {
    // The row `pauses-spent` leaves: failed, having waited out every refusal
    // the cap allows. Carried into the pick-up, the count failed the run again
    // at its next wall without a single wait, saying it "had already waited out
    // 3 windows" in a segment where it waited none.
    const spent = insertRun({ status: "failed", workDir: `${ws}/RepoOne` });
    db()
      .prepare("UPDATE runs SET pause_count=?, refusal_pauses=? WHERE id=?")
      .run(MAX_PAUSES_PER_RUN, MAX_PAUSES_PER_RUN, spent);
    // Something else in that folder, so the promotion at the end starts nothing.
    insertRun({ status: "running", workDir: `${ws}/RepoOne` });

    assert.equal(reopenRun(spent, RAISED).ok, true);

    const row = getRun(spent)!;
    assert.deepEqual(
      refusalDisposition({
        kind: "allowance",
        pauseCount: row.refusal_pauses,
        transientRetries: 0,
      }),
      { action: "park" },
      "the operator's pick-up is the fresh attempt the cap was not meant to span",
    );
    assert.equal(
      row.pause_count,
      MAX_PAUSES_PER_RUN,
      "`ensureWorktree` reads this as \"has worked before\"; zeroed, a run parked " +
        "in its first cycle would be sent past the orphaned-branch guard",
    );
  });

  it("re-blocks a woken dependent that another dependency still fails", () => {
    // A and C both ended `failed`, and B, behind both of them on-success, is
    // the blocked row their cascade wrote. Picking A up unsets only A: C still
    // fails B, so B must come back `blocked` naming C in the same call — not
    // sit `waiting` with a null reason until an unrelated transition runs the
    // pass, or a restart closes it out with a sentence about itself.
    const a = insertRun({ status: "failed", workDir: `${ws}/RepoOne` });
    const c = insertRun({ status: "failed", workDir: `${ws}/Other` });
    const b = insertRun({ status: "blocked", workDir: null });
    const link = db()
      .prepare(
        "INSERT INTO run_deps (run_id, depends_on, edge, continue_branch, created_at)" +
          " VALUES (?, ?, 'on-success', 0, ?)",
      );
    link.run(b, a, Date.now());
    link.run(b, c, Date.now());
    // A occupies its folder, so the `promoteQueued` at the end of the reopen
    // has nothing to start. The subject here is the row, not the spawn.
    insertRun({ status: "running", workDir: `${ws}/RepoOne` });

    assert.equal(reopenRun(a, RAISED).ok, true);
    assert.equal(
      getRun(a)!.status,
      "queued",
      "picked up from a terminal status, so it joins the queue",
    );

    const row = getRun(b)!;
    assert.equal(
      row.status,
      "blocked",
      "the woken row is decided in the pass that follows the revive, on what is true now",
    );
    // The app names a run by its first eight characters, and the test ids
    // carry no regex metacharacters, so the raw slice is a safe pattern.
    assert.match(
      row.stop_reason ?? "",
      new RegExp(c.slice(0, 8)),
      "the reason names the dependency that still stands",
    );
    assert.doesNotMatch(
      row.stop_reason ?? "",
      new RegExp(a.slice(0, 8)),
      "…not the one that has since been undone",
    );
  });
});

/**
 * Covers the terminus pair at the door every pick-up goes through.
 *
 * `POST /api/runs/[id]/reopen` refused this pair with a written-out explanation
 * and was the only place that did — so `reopenFleet`, which calls `reopenRun`
 * directly with a budget composed by a sheet that has no time-limit field,
 * could queue a whole fleet with nothing that would ever end it. The failure is
 * silent in the way this file exists for: `normalizePolicy` is total and
 * refuses nothing, the row flips to `queued` and the page looks right.
 *
 * It is worth a case rather than trusted to `evaluateBudget`'s own
 * `no_terminus` for the reason the three carried-forward checks beside it are:
 * that refusal arrives a cycle later, with the row already flickering
 * queued → blocked, and it is not what an operator watching a bulk press sees.
 * So the assertion is the refusal *and* the untouched status, never just `ok`.
 */
describe("the terminus a picked-up run must have", () => {
  let seq = 0;

  /** One row in `${ws}/Other`, in whatever state the case needs it. */
  function insertRun(status: string, budget: string): string {
    const id = `terminus-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, finished_at, work_dir)
         VALUES (?, ?, 'do the thing', ?, ?, 1, 0, ?, ?, ?)`,
      )
      .run(
        id,
        `${ws}/Other`,
        status,
        budget,
        Date.now() + seq,
        Date.now() + seq,
        `${ws}/Other`,
      );
    return id;
  }

  /**
   * A finished row whose own stored budget names no time limit, with the folder
   * already occupied so the `promoteQueued` at the end of a successful reopen
   * has nothing to start. The subject here is the row, not a spawn.
   */
  function stoppedRun(budget: string): string {
    const id = insertRun("stopped", budget);
    insertRun("running", budget);
    return id;
  }

  it("refuses a pick-up with no cycle limit and no time limit, and leaves the row alone", () => {
    const id = stoppedRun('{"maxIterations":1,"permissionMode":"acceptEdits"}');

    const outcome = reopenRun(id, { maxIterations: null });

    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /no work-cycle limit and no time limit/,
    );
    const row = getRun(id)!;
    assert.equal(
      row.status,
      "stopped",
      "refused before the row is touched — a run whose budget cannot be " +
        "accepted must not be left queued under it",
    );
  });

  it("accepts the same uncapped loop once a time limit answers for it", () => {
    const id = stoppedRun('{"maxIterations":1,"permissionMode":"acceptEdits"}');

    const outcome = reopenRun(id, { maxIterations: null, maxDurationMinutes: 60 });

    assert.equal(outcome.ok, true, outcome.ok ? "" : `refused: ${outcome.reason}`);
    const row = getRun(id)!;
    assert.equal(row.status, "queued");
    assert.equal(
      row.max_iterations,
      0,
      "0 is how an explicit null is stored — the refusal above is about the " +
        "pair, not about the null on its own",
    );
  });
});

/**
 * Covers the holders of a branch that are not runs, at the pick-up's door.
 *
 * A conflict resolution and a merge-queue land both hold a finished run's
 * branch, and neither is in `activeRuns()`, so the slot check above them said
 * nothing and `reopenRun` answered `ok`. Executed against a queue row held at
 * `landing`, the run went `running` in the slot the resolution child was
 * editing: a work cycle is granted `git add` and `git commit`, and the tree it
 * was handed was a merge with its conflict markers still in it. Silent in this
 * file's sense: the row reads `queued`, the page looks right, and the markers
 * surface on the branch a cycle later.
 *
 * So the assertion is the refusal *and* the untouched status, as for the
 * terminus pair, with a settled resolution and a landed row as the control that
 * the refusal is about the live ones.
 */
describe("picking up a run whose branch something else holds", () => {
  let seq = 0;

  /** A stopped isolated run, with the folder occupied so a pick-up starts nothing. */
  function stoppedRun(): string {
    const id = `held-${++seq}`;
    const insert = db().prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, work_dir, isolation, worktree_branch)
       VALUES (?, ?, 'do the thing', ?, '{"maxIterations":1}', 1, 0, ?, ?, ?, 'worktree', ?)`,
    );
    insert.run(id, `${ws}/Other`, "stopped", Date.now(), Date.now(), `${ws}/Other`, `uf/held-${seq}`);
    insert.run(`${id}-busy`, `${ws}/Other`, "running", Date.now(), null, `${ws}/Other`, null);
    return id;
  }

  function resolution(runId: string, status: "running" | "completed"): void {
    db()
      .prepare(
        "INSERT INTO run_reviews (id, run_id, kind, created_at, status) VALUES (?, ?, 'resolve', ?, ?)",
      )
      .run(`${runId}-resolve-${status}`, runId, Date.now(), status);
  }

  function queueRow(runId: string, status: "landing" | "resolving" | "landed"): void {
    db()
      .prepare(
        `INSERT INTO merge_queue (id, batch_id, run_id, position, strategy, status, created_at)
         VALUES (?, ?, ?, 0, 'merge', ?, ?)`,
      )
      .run(`${runId}-queue-${status}`, `${runId}-batch`, runId, status, Date.now());
  }

  const PICK_UP = { maxIterations: 5, maxDurationMinutes: 60 };

  for (const [what, hold, expected] of [
    ["a conflict resolution is running", (id: string) => resolution(id, "running"), /resolving a conflict/],
    ["the merge queue is resolving it", (id: string) => queueRow(id, "resolving"), /resolving a conflict/],
    ["the merge queue is landing it", (id: string) => queueRow(id, "landing"), /landing its branch/],
  ] as const) {
    it(`refuses while ${what}, and leaves the row alone`, () => {
      const id = stoppedRun();
      hold(id);

      const outcome = reopenRun(id, PICK_UP);

      assert.equal(outcome.ok, false, "picked up into a checkout something else holds");
      assert.match(outcome.ok ? "" : outcome.reason, expected);
      assert.equal(getRun(id)!.status, "stopped");
    });
  }

  it("picks it up once the resolution and the land have finished", () => {
    const id = stoppedRun();
    resolution(id, "completed");
    queueRow(id, "landed");

    const outcome = reopenRun(id, PICK_UP);

    assert.equal(outcome.ok, true, outcome.ok ? "" : `refused: ${outcome.reason}`);
    assert.equal(getRun(id)!.status, "queued");
  });
});

/**
 * Covers what the sweeper does with one parked run.
 *
 * It earns a test on exactly the grounds `selectPromotable` and
 * `releasableRuns` do: pure, and every way of being wrong is silent, lands on
 * disk and costs money. This is the only code that decides whether a parked run
 * goes back to work, keeps waiting, or is killed, and it decides for every one
 * of them in a single tick against a single snapshot — so one inverted branch
 * is a whole parked fleet terminated that should have waited, or a whole fleet
 * waiting for ever that should have resumed, and neither throws.
 */
describe("the parked sweeper's decision", () => {
  type Verdict = import("./budget").BudgetVerdict;
  type StopCode = import("./budget").BudgetStopCode;

  /** Nothing about this run's own budget refuses it any more. */
  const cleared: Verdict = { allowed: true, meters: [] };

  /** The one refusal that clears on its own. */
  const parks = (resumeAt: number): Verdict => ({
    allowed: false,
    code: "session_fraction",
    reason: "The 5-hour window is full.",
    disposition: "pause",
    resumeAt,
    meters: [],
  });

  const stops = (code: StopCode, reason: string): Verdict => ({
    allowed: false,
    code,
    reason,
    disposition: "stop",
    meters: [],
  });

  describe("which parked runs it decides about", () => {
    it("treats a null wake time as due now", () => {
      // The hint's absence means "look on the next sweep", never "not yet".
      // Read the other way these runs are parked for ever, and a sweeper that
      // has quietly stopped deciding looks exactly like one between windows.
      const row = { id: "a", resume_at: null };
      assert.deepEqual(duePausedRuns([row], 1_000), [row]);
    });

    it("takes a wake time that has arrived and leaves one that has not", () => {
      const past = { id: "past", resume_at: 999 };
      const now = { id: "now", resume_at: 1_000 };
      const later = { id: "later", resume_at: 1_001 };
      assert.deepEqual(duePausedRuns([past, now, later], 1_000), [past, now]);
    });

    it("reports nothing when every parked run is still waiting", () => {
      // What buys the scan: no due run means no `currentSnapshot()` this tick.
      assert.deepEqual(duePausedRuns([{ id: "a", resume_at: 2_000 }], 1_000), []);
    });
  });

  describe("once its guard has cleared", () => {
    it("sends it back to the queue when the folder is free", () => {
      assert.deepEqual(planPausedRun(cleared, null), { action: "resume" });
    });

    it("holds it when a run started while it waited is in the folder", () => {
      // Resuming here is the two-agents-in-one-working-tree collision the
      // folder claim exists to prevent, arriving through the one door in this
      // app that is allowed to un-park a run.
      const plan = planPausedRun(cleared, "holder-1");
      assert.equal(plan.action, "hold");
      if (plan.action !== "hold") return;
      assert.equal(plan.heldBy, "holder-1", "the log line has to name what it waits for");
      assert.match(plan.reason, /folder/i);
    });

    it("gives the same reason every time, whoever holds the folder", () => {
      // The sweeper's UPDATE is guarded on `stop_reason IS NOT ?`, so this is
      // the whole of why a parked run does not get a rewritten row and a fresh
      // `run_events` line every 60 seconds. At twenty-five parked runs a reason
      // that varied would be twenty-five rows a minute into a table with no
      // retention.
      const first = planPausedRun(cleared, "holder-1");
      const again = planPausedRun(cleared, "holder-1");
      const other = planPausedRun(cleared, "holder-2");
      assert.equal(first.action, "hold");
      assert.equal(other.action, "hold");
      if (first.action !== "hold" || again.action !== "hold" || other.action !== "hold") return;

      assert.equal(again.reason, first.reason);
      assert.equal(other.reason, first.reason, "the holder must not reach the reason");
      assert.equal(
        first.reason.includes("holder-1"),
        false,
        "the holder's id belongs in the log payload, which is written once",
      );
    });
  });

  describe("while its guard still refuses", () => {
    it("parks it at the instant the verdict just derived", () => {
      // Re-derived rather than carried: the window that will clear this run is
      // not necessarily the one that closed it. The row is not an argument
      // here, so a carried `resume_at` is unreachable by construction.
      assert.deepEqual(planPausedRun(parks(5_000), null), {
        action: "park",
        resumeAt: 5_000,
        reason: "The 5-hour window is full.",
      });
    });

    it("parks it whether or not the folder is taken", () => {
      // A refusal is a fact about this run's own budget. Who is in the folder
      // cannot answer it, so it must not change the answer.
      assert.deepEqual(planPausedRun(parks(5_000), "holder-1"), {
        action: "park",
        resumeAt: 5_000,
        reason: "The 5-hour window is full.",
      });
    });
  });

  describe("when the refusal can never clear", () => {
    /**
     * Every code the sweeper can meet with a `stop` disposition, including
     * `session_fraction` — which parks only under `live-resume` and stops
     * otherwise, so reading the code instead of the disposition parks a run
     * for ever that its operator asked to be ended.
     */
    const NEVER_CLEARS: StopCode[] = [
      "weekly_fraction",
      "session_fraction",
      "run_cost",
      "run_tokens",
      "iterations",
      "duration",
      "instance_cost",
      "no_terminus",
    ];

    for (const code of NEVER_CLEARS) {
      it(`ends the run on ${code} rather than leaving it holding a folder`, () => {
        assert.deepEqual(planPausedRun(stops(code, `refused: ${code}`), null), {
          action: "end",
          reason: `refused: ${code}`,
          // The cap is the run having used what it was given, not a guard.
          ending: code === "iterations" ? "cycle_cap" : `guard:${code}`,
        });
      });
    }

    it("ends it even while the folder is taken", () => {
      assert.deepEqual(planPausedRun(stops("duration", "Out of time."), "holder-1"), {
        action: "end",
        reason: "Out of time.",
        ending: "guard:duration",
      });
    });

    /**
     * `no_ceiling` was on the list above and is deliberately no longer: it is
     * the one refusal here that is not about this run at all. On a stock
     * install, ceilings ship null by design and the fraction guard's reading is
     * the provider's own percentage, discarded after an hour without a fresh
     * answer — so an unreachable Anthropic host made this branch end every
     * parked run in the install, 60 seconds after the pre-cycle guard had
     * already ended every running one. That is the outcome
     * `INSTANCE_ENFORCEABLE_CODES` refuses one level up, in as many words, and
     * `RUN_ENFORCEABLE_CODES` is the same list for a run.
     *
     * It resumes rather than parking, because there is nothing here to wait
     * for: `resume_at` exists for a window that refills on a schedule, and a
     * reading that has gone comes back when it comes back. The run rejoins the
     * queue and `startRun`'s own pre-cycle check logs, once, that the guard has
     * nothing to read.
     */
    it("resumes a run whose fraction guard has nothing to read", () => {
      assert.deepEqual(
        planPausedRun(stops("no_ceiling", "No reading for that window."), null),
        { action: "resume" },
      );
    });

    it("still asks who holds the folder before resuming on an unreadable guard", () => {
      // The occupancy read is only made where the verdict clears the pause, so
      // a new clearing case that skipped it would resume straight into an
      // occupied working tree — the collision the folder claim exists to
      // prevent, arriving through the one door allowed to un-park a run.
      const plan = planPausedRun(
        stops("no_ceiling", "No reading for that window."),
        "holder-1",
      );
      assert.equal(plan.action, "hold");
      if (plan.action !== "hold") return;
      assert.equal(plan.heldBy, "holder-1");
    });
  });
});

/**
 * Covers the two writes the pure decision above cannot reach.
 *
 * These go to the database, which `CLAUDE.md` sets a bar for rather than
 * treating as ordinary, and each clears it on its own terms. The first pins
 * that a resumed run is handed to `promoteQueued` rather than to `startRun`:
 * the only evidence of the difference is that a run over the concurrency cap
 * stays `queued`, and a regression is one more billed agent per parked run at
 * the moment a window clears — which reads on the runs list exactly like a busy
 * fleet. The second pins `AND status='paused'` on the flip, which is a race by
 * definition: the sweeper reads its rows, then awaits a transcript scan that
 * takes seconds, and an operator's Stop landing in that gap must win. Nothing
 * pure can express either.
 *
 * What is deliberately *not* pinned here is that `promoteQueued()` is reached
 * at the end of the sweep at all. Its only observable effect is a run starting,
 * so a test for it is a test that spawns a child and leaves an async chain
 * running past the assertion — and a flaky suite costs more than this line
 * does, since every other terminal transition in the app calls `promoteQueued`
 * too, so a resumed run left `queued` is picked up by the next one rather than
 * stranded for ever. Calling `startRun` *instead of* it is the mistake that
 * matters, and the cap in the first case is what catches that.
 */
describe("applying the sweeper's decision", () => {
  const BUDGET_BLOB = '{"maxIterations":5,"maxDurationMinutes":600}';
  let seq = 0;

  function insertRun(fields: {
    status: string;
    workDir: string;
    resumeAt?: number | null;
    budget?: string;
    startedAt?: number;
    pausedAt?: number | null;
    pausedMs?: number;
  }): string {
    const id = `sweep-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, work_dir, resume_at,
                           paused_at, paused_ms)
         VALUES (?, ?, 'do the thing', ?, ?, 5, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        fields.workDir,
        fields.status,
        fields.budget ?? BUDGET_BLOB,
        Date.now() + seq,
        fields.startedAt ?? Date.now() - 60_000,
        fields.workDir,
        fields.resumeAt ?? null,
        fields.pausedAt ?? null,
        fields.pausedMs ?? 0,
      );
    return id;
  }

  // Every case that resumes a run reads it `queued` and leaves it there, and
  // nothing in this suite means to start one. The next `promoteQueued` reached
  // without a cap would — `stopRun`'s own, in the operator-stop case below —
  // each one a real `startRun` chain that outlives its case and ends in another
  // `promoteQueued`, at whatever moment a later case is running.
  afterEach(() => {
    db()
      .prepare(
        "UPDATE runs SET status='stopped', finished_at=? WHERE status='queued' AND id LIKE 'sweep-%'",
      )
      .run(Date.now());
  });

  it("puts a resumed run in the queue rather than starting it", async () => {
    // A run already spending, and a cap it fills. `promoteQueued` is what knows
    // about the cap; `startRun` is not, so a sweeper that called it directly
    // would have this run `running` at the end of the tick.
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun({ status: "running", workDir: `${ws}/Other` });
    const parked = insertRun({ status: "paused", workDir: `${ws}/nested/Deep` });

    await sweepPaused();

    const row = getRun(parked)!;
    assert.equal(
      row.status,
      "queued",
      "its window cleared, so it rejoins the queue — `running` here means the " +
        "sweeper started it itself and walked past a cap it does not know about",
    );
    assert.equal(row.resume_at, null, "a queued run has no wake time to keep");

    saveSettings({ maxConcurrentRuns: null });
  });

  it("leaves a run that was stopped while it was scanning stopped", async () => {
    const parked = insertRun({ status: "paused", workDir: `${ws}/nested/Deep` });

    // The sweeper runs synchronously as far as its first `await`, which is the
    // transcript scan — so by here it has already read this row as `paused`.
    const sweeping = sweepPaused();
    db().prepare("UPDATE runs SET status='stopped' WHERE id=?").run(parked);
    await sweeping;

    assert.equal(
      getRun(parked)!.status,
      "stopped",
      "the flip is guarded on `status='paused'`, so the operator's stop wins",
    );
  });

  it("hands back only so many parked runs per tick", async () => {
    // The half of the herd the jitter on `resume_at` cannot reach. A fleet
    // parked before the spread existed, or bunched against the
    // `MIN_REFUSAL_WAIT_MS` floor, or simply carrying a null, is due in one
    // tick — and every one of them used to be flipped to `queued` in a single
    // pass and handed to one `promoteQueued()`, which starts everything
    // startable in one synchronous turn. `maxConcurrentRuns` ships as `null`,
    // so nothing downstream bounds that wave either.
    //
    // The cap fills the concurrency slot as well, which is what keeps this test
    // from spawning: with one run already `running` from the case above, the
    // promotion at the end of the sweep has nothing to start.
    saveSettings({ maxConcurrentRuns: 1 });
    const parked = Array.from({ length: MAX_RESUMES_PER_SWEEP + 2 }, (_, i) =>
      insertRun({ status: "paused", workDir: `${ws}/herd-${i}` }),
    );

    await sweepPaused();

    const queued = parked.filter((id) => getRun(id)!.status === "queued");
    assert.equal(
      queued.length,
      MAX_RESUMES_PER_SWEEP,
      "one tick must not queue the whole parked fleet",
    );
    assert.deepEqual(
      queued,
      parked.slice(0, MAX_RESUMES_PER_SWEEP),
      "and it must still be the oldest first — the cap is a rate, not a reshuffle",
    );
    for (const id of parked.slice(MAX_RESUMES_PER_SWEEP)) {
      const row = getRun(id)!;
      assert.equal(row.status, "paused", "the rest wait for the next tick");
      // Nothing written, so nothing rewritten every 60 seconds into a table
      // with no retention — `FOLDER_TAKEN_REASON`'s rule, one branch over.
      assert.equal(row.stop_reason, null);
    }

    saveSettings({ maxConcurrentRuns: null });
  });

  it("decides the rest of the parked runs when one's stored budget does not parse", async () => {
    // The blob was read inside the loop, so the first one that threw ended the
    // tick, and every parked run after it waited on a sweep that failed the
    // same way every minute. The cap is full, as in the first case, so the
    // resumed run stays `queued` and nothing spawns.
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun({ status: "running", workDir: `${ws}/Occupied` });
    const damaged = insertRun({ status: "paused", workDir: `${ws}/damaged`, budget: '{"maxIterations": 5,' });
    const after = insertRun({ status: "paused", workDir: `${ws}/after-damaged` });

    await sweepPaused();
    await sweepPaused();

    assert.equal(getRun(after)!.status, "queued", "a damaged row ahead of it kept this run parked");
    const row = getRun(damaged)!;
    assert.equal(row.status, "paused", "nothing can say whether it may run, so it waits for a person");
    assert.match(row.stop_reason ?? "", /^The sweeper cannot decide whether this run may resume: its stored budget could not be read/);
    const said = runEvents(damaged).events.filter(
      (e) => e.kind === "log" && String(e.payload.message).startsWith("The sweeper cannot decide"),
    );
    assert.equal(said.length, 1, "said once, not once a tick");

    db().prepare("UPDATE runs SET status='stopped' WHERE id=?").run(damaged);
    saveSettings({ maxConcurrentRuns: null });
  });

  // The three below are the other write this loop makes, and the one guard site
  // in the app with a park in flight. Nothing pure reaches it: `evaluateBudget`
  // is handed a parked total by its caller, and whether *this* caller adds the
  // park the row is sitting in is exactly what decides between a run that
  // resumes and a run the sweeper kills for time it did not spend.
  const HOUR = 3_600_000;
  const ONE_HOUR_CAP = '{"maxIterations":5,"maxDurationMinutes":60}';

  /**
   * Sweep once with nothing able to start, and answer what the row became.
   *
   * The cap and the occupant are the same device the first case in this suite
   * uses, for the same reason twice over: a resumed run stays `queued` where it
   * can be read, and `promoteQueued` at the end of the tick spawns nothing. The
   * folder is per case because `pauseVerdictClears` asks who is *running* in it,
   * and a run this suite resumed earlier is exactly who.
   */
  async function sweepAlone(fields: Parameters<typeof insertRun>[0]) {
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun({ status: "running", workDir: `${ws}/blocker-${seq}` });
    const id = insertRun(fields);
    try {
      await sweepPaused();
      return getRun(id)!;
    } finally {
      saveSettings({ maxConcurrentRuns: null });
    }
  }

  it("does not end a parked run for the hours it spent parked", async () => {
    const now = Date.now();
    // 50 minutes of work, then four hours on the 5-hour window. Read as wall
    // clock it is 4h50m into a 60-minute cap, so the tick that was supposed to
    // hand this run back kills it instead — for time it did not spend, on the
    // window it had just finished waiting for.
    const row = await sweepAlone({
      status: "paused",
      workDir: `${ws}/parked-under-cap`,
      budget: ONE_HOUR_CAP,
      startedAt: now - 4 * HOUR - 50 * 60_000,
      pausedAt: now - 4 * HOUR,
    });

    assert.equal(
      row.status,
      "queued",
      "it has worked 50 of its 60 minutes, so the window clearing hands it back",
    );
  });

  it("still ends one that has worked past its cap", async () => {
    const now = Date.now();
    const row = await sweepAlone({
      status: "paused",
      workDir: `${ws}/parked-over-cap`,
      budget: ONE_HOUR_CAP,
      // 70 worked minutes before it parked, and a park that adds nothing to
      // them. The cap is still a terminus; it is just reached by working.
      startedAt: now - 4 * HOUR - 70 * 60_000,
      pausedAt: now - 4 * HOUR,
    });

    assert.equal(row.status, "stopped");
    assert.equal(
      row.paused_at,
      null,
      "the park it died in is closed, not left open on a row nothing will " +
        "write again — the time bar reads `paused_ms` to draw worked minutes",
    );
    assert.ok(
      row.paused_ms >= 4 * HOUR,
      `the four parked hours are on the row, not dropped (${row.paused_ms}ms)`,
    );
  });

  it("adds the park it is in to the ones already closed", async () => {
    const now = Date.now();
    // Parked twice: 30 minutes already closed off by an earlier resume, plus
    // the four hours it is sitting in now. Counting only the open one leaves 55
    // worked minutes reading as 85 and the run dead at its cap.
    const row = await sweepAlone({
      status: "paused",
      workDir: `${ws}/parked-twice`,
      budget: ONE_HOUR_CAP,
      startedAt: now - 4 * HOUR - 85 * 60_000,
      pausedAt: now - 4 * HOUR,
      pausedMs: 30 * 60_000,
    });

    assert.equal(row.status, "queued");
  });

  it("resumes a run parked at the start of a cycle a task check granted", async () => {
    // Its cap is 1 and it has used 1: the pre-cycle guard admitted a second
    // cycle only because the check granted one, and then parked on the window.
    // Read without the grant, this tick ends it on the cap the loop had just
    // widened — the grant spent, the task still claimed.
    const parkedAt = async (grants: number) => {
      saveSettings({ maxConcurrentRuns: 1 });
      insertRun({ status: "running", workDir: `${ws}/blocker-${seq}` });
      const id = insertRun({
        status: "paused",
        workDir: `${ws}/parked-granted-${grants}`,
        budget: '{"maxIterations":1,"maxDurationMinutes":600}',
      });
      db()
        .prepare(
          "UPDATE runs SET iterations = 1, max_iterations = 1, validation_cycles = ? WHERE id = ?",
        )
        .run(grants, id);
      try {
        await sweepPaused();
        return getRun(id)!;
      } finally {
        saveSettings({ maxConcurrentRuns: null });
      }
    };

    assert.equal((await parkedAt(1)).status, "queued");
    // The control: the same row with nothing granted is at its cap, so the
    // fixture does reach the cycle check rather than passing by missing it.
    const capped = await parkedAt(0);
    assert.equal(capped.status, "stopped");
    assert.equal(capped.stop_reason, "Used all 1 work cycle allowed for this run.");
  });

  it("closes the park when the operator stops a parked run", async () => {
    const now = Date.now();
    const parked = insertRun({
      status: "paused",
      workDir: `${ws}/parked-stopped`,
      startedAt: now - 3 * HOUR,
      pausedAt: now - 2 * HOUR,
      pausedMs: 15 * 60_000,
    });

    assert.equal(stopRun(parked), "cancelled");

    const row = getRun(parked)!;
    assert.equal(row.status, "stopped");
    assert.equal(row.paused_at, null, "no half-open accumulator on a dead row");
    assert.ok(
      row.paused_ms >= 15 * 60_000 + 2 * HOUR,
      `both parks are on the row (${row.paused_ms}ms)`,
    );
  });

  // The end branch is the flip's race with more at stake: the sweep read these
  // rows before its scan, and the operator's press lands during it. Written
  // unconditionally, the ending took a resumed run's row out from under its own
  // loop and replaced an operator's stop with the sweeper's reason.
  const PARK_REASON = "The 5-hour window is full.";

  /**
   * A parked row this sweep ends on its cap: 110 worked minutes against 60,
   * carrying the reason a park leaves on the row.
   */
  function parkedPastItsCap(name: string): string {
    const now = Date.now();
    const id = insertRun({
      status: "paused",
      workDir: `${ws}/${name}`,
      budget: ONE_HOUR_CAP,
      startedAt: now - 2 * HOUR,
      pausedAt: now - 10 * 60_000,
    });
    db().prepare("UPDATE runs SET stop_reason = ? WHERE id = ?").run(PARK_REASON, id);
    return id;
  }

  /**
   * Sweep once with an operator's press landing mid-scan, and nothing able to
   * start: both the press and the sweep end in `promoteQueued`, and the cap and
   * the occupant are `sweepAlone`'s device for keeping that from spawning.
   * `check` is handed whatever `press` read straight after pressing.
   */
  async function sweepWhile<T>(
    press: () => T,
    check: (pressed: T) => void,
  ): Promise<void> {
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun({ status: "running", workDir: `${ws}/blocker-${seq}` });
    try {
      // Synchronous as far as the scan, which the stop case above relies on
      // too: `press` lands after the sweep has read its rows as `paused` and
      // before the snapshot it is waiting on resolves.
      const sweeping = sweepPaused();
      const pressed = press();
      await sweeping;
      // Under the cap rather than after it: the row `check` reads as `queued`
      // is startable by any `promoteQueued` from the moment the cap is reset.
      check(pressed);
    } finally {
      saveSettings({ maxConcurrentRuns: null });
    }
  }

  const stoppedEvents = (id: string) =>
    runEvents(id).events.filter(
      (e) => e.kind === "status" && e.payload.status === "stopped",
    );

  it("leaves a run the operator resumed during the scan in the queue", async () => {
    const resumed = parkedPastItsCap("resumed-mid-scan");
    // The same fixture left alone. Without it this case passes just as well
    // for a sweep that never planned `end` for these rows at all.
    const untouched = parkedPastItsCap("untouched-mid-scan");

    await sweepWhile(
      () => assert.equal(resumeRun(resumed), "requeued"),
      () => {
        assert.equal(getRun(untouched)!.status, "stopped", "the control is ended on its cap");
        const row = getRun(resumed)!;
        assert.equal(
          row.status,
          "queued",
          "a `stopped` row under a run its operator resumed is a live loop on a " +
            "row reading ended, and a folder `promoteQueued` reads as free",
        );
        assert.equal(row.stop_reason, PARK_REASON, "the sweeper's reason was never written");
        assert.equal(row.finished_at, null, "a run in the queue has not finished");
        assert.deepEqual(
          stoppedEvents(resumed),
          [],
          "nothing announced an ending the row does not hold — `emit` is what reaches a webhook",
        );
      },
    );
  });

  it("keeps the operator's stop on a run stopped during the scan", async () => {
    const stopped = parkedPastItsCap("stopped-mid-scan");

    await sweepWhile(
      () => {
        assert.equal(stopRun(stopped), "cancelled");
        return getRun(stopped)!;
      },
      (operators) => {
        const row = getRun(stopped)!;
        assert.equal(row.status, "stopped");
        assert.equal(
          row.stop_reason,
          operators.stop_reason,
          "the operator's reason, not the cap the sweeper would have named",
        );
        assert.equal(row.finished_at, operators.finished_at);
        assert.equal(
          stoppedEvents(stopped).length,
          1,
          "one ending, announced once — a second `stopped` event is a second " +
            "webhook for a run that ended once",
        );
      },
    );
  });

  it("gives a held run the window's reason back when it re-parks for it", async () => {
    // Held for its folder, then refused again when the run in that folder
    // filled the window: the park wrote only `resume_at`, so the row went on
    // saying the window had cleared, under a card saying it waits for it.
    const shared = globalThis as unknown as {
      __ufSnapshotInflight?: Promise<import("./windows").UsageSnapshot> | null;
    };
    const real = await currentSnapshot();
    const sweepReading = async (fraction: number) => {
      shared.__ufSnapshotInflight = Promise.resolve({
        ...real,
        session: {
          ...real.session,
          fraction,
          guardFraction: fraction,
          endsAt: Date.now() + HOUR,
        },
      });
      try {
        await sweepPaused();
      } finally {
        shared.__ufSnapshotInflight = null;
      }
    };

    const workDir = `${ws}/held-then-reparked`;
    // The run that took the folder, and `sweepAlone`'s cap: rows earlier cases
    // left parked are due in these sweeps too, and must stay `queued`.
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun({ status: "running", workDir });
    const held = insertRun({
      status: "paused",
      workDir,
      budget:
        '{"maxIterations":5,"maxDurationMinutes":600,"maxSessionFraction":0.5,"enforcement":"live-resume"}',
    });
    const reasonLogs = () =>
      runEvents(held).events.filter(
        (e) => e.kind === "log" && e.payload.message === getRun(held)!.stop_reason,
      );

    try {
      await sweepReading(0.2);
      const holdReason = getRun(held)!.stop_reason;
      assert.match(holdReason ?? "", /folder/, "the fixture has to reach the hold first");

      await sweepReading(0.9);
      const reparked = getRun(held)!;
      assert.equal(reparked.status, "paused");
      assert.ok((reparked.resume_at ?? 0) > Date.now(), "parked for the window, not held");
      assert.notEqual(reparked.stop_reason, holdReason, "the hold's reason is gone");
      assert.match(reparked.stop_reason ?? "", /Waiting for the next 5-hour window/);
      const parkReason = reparked.stop_reason;

      // Due again, on a different reading. The verdict's reason carries the
      // figure, so a write guarded on it alone would rewrite the row and log a
      // line every 60 seconds; this one replaces only the hold's.
      db().prepare("UPDATE runs SET resume_at = ? WHERE id = ?").run(Date.now() - 1, held);
      await sweepReading(0.95);
      assert.equal(getRun(held)!.stop_reason, parkReason, "changed exactly once");
      assert.equal(reasonLogs().length, 1, "and said so once");
    } finally {
      saveSettings({ maxConcurrentRuns: null });
    }
  });
});

/**
 * Covers what one lifecycle event says on container stdout, and at what level.
 *
 * Not a pure function, and it earns the exception the way `settleOnExit` does:
 * what it decides is a *line*, and both halves of that line fail silently. A
 * level is a routing decision — one `info` for all nine statuses makes the
 * ending whose entire content is "a person should look at this" arrive
 * indistinguishable from an ordinary completion, and the only evidence is an
 * alert that never fires, which reads exactly like a fleet with nothing wrong.
 * The field set is the other half and fails the other way: the docblock over
 * `logLifecycle` says it **projects** rather than serialising, because a
 * `status` payload at creation carries the folder and an `iteration` payload
 * carries the whole prompt, so a spread added here would put both on a stream
 * with a different audience and a different lifetime from `run_events`.
 * Neither throws, neither fails to typecheck, and neither shows on any page.
 */
describe("what a lifecycle event says on stdout", () => {
  /** The JSON lines one call writes, parsed, whichever stream they went to. */
  function capture(fn: () => void): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    const real = { log: console.log, warn: console.warn, error: console.error };
    const take = (text: unknown) => {
      lines.push(JSON.parse(String(text)) as Record<string, unknown>);
    };
    console.log = take;
    console.warn = take;
    console.error = take;
    try {
      fn();
    } finally {
      Object.assign(console, real);
    }
    return lines;
  }

  const event = (
    kind: PersistedRunEvent["kind"],
    payload: Record<string, unknown>,
  ): PersistedRunEvent => ({ id: 1, runId: "run-1", ts: 1_700_000_000_000, kind, payload });

  const one = (e: PersistedRunEvent): Record<string, unknown> => {
    const lines = capture(() => logLifecycle(e));
    assert.equal(lines.length, 1, "one event is one line");
    return lines[0];
  };

  it("routes the three endings that want a person at warn, and nothing else", () => {
    // All ten, both directions: a status that stops being routed is as silent
    // as one that starts being, and the second wakes somebody for a press they
    // just made.
    const levels: Array<[RunStatus, string]> = [
      ["waiting", "info"],
      ["queued", "info"],
      ["running", "info"],
      ["paused", "info"],
      // A park, not a fault. The person it needs is reached by the webhook,
      // which notifies on it; stdout's level is about what went wrong.
      ["waiting-for-stack", "info"],
      ["completed", "info"],
      ["needs-review", "warn"],
      // An operator's own cancel arrives as `stopped`, and a run a guard took
      // down already has `run.guard_tripped` at warn naming the code.
      ["stopped", "info"],
      ["failed", "warn"],
      ["blocked", "warn"],
    ];
    for (const [status, level] of levels) {
      const line = one(event("status", { status }));
      assert.equal(line.level, level, `${status} must reach stdout at ${level}`);
      assert.equal(line.event, "run.status", "the event name is not part of the change");
      assert.equal(line.status, status);
    }
  });

  it("still says exactly what it said before the levels moved", () => {
    // The creation `status` event is the one that carries the folder, which is
    // this install's own layout on a stream something else retains.
    const line = one(
      event("status", {
        status: "running",
        folder: "/workspace/PrivateRepo",
        prompt: "the whole task text",
      }),
    );
    assert.deepEqual(Object.keys(line).sort(), ["event", "level", "run_id", "status", "ts"]);
  });

  it("tells the 429 ladder's wait apart from a run that has died", () => {
    // A rung of the ladder: retried in place for 17-26 minutes holding the
    // folder, the worktree slot and one of `maxConcurrentRuns`, with the row
    // still reading `running` everywhere state is read.
    const line = one(
      event("error", {
        message: "API Error: 429 — retrying in 30s (1 of 4).",
        apiError: "API Error: 429",
        exitCode: 1,
        usageLimit: false,
        waiting: false,
        retrying: true,
      }),
    );
    assert.equal(line.level, "error");
    assert.equal(line.retrying, true);
    assert.equal(line.usage_limit, false);
    // Two named booleans, never a spread: `apiError`, `exitCode` and `waiting`
    // are beside them in the payload and must not follow them out.
    assert.deepEqual(Object.keys(line).sort(), [
      "event",
      "level",
      "message",
      "retrying",
      "run_id",
      "ts",
      "usage_limit",
    ]);
  });

  it("names an exhausted allowance on the refusal that parks rather than retries", () => {
    const line = one(
      event("error", {
        message: "Claude usage limit reached.",
        usageLimit: true,
        waiting: true,
        retrying: false,
      }),
    );
    assert.equal(line.usage_limit, true);
    assert.equal(line.retrying, false, "a park is not a retry, and false is not absent");
  });

  it("does not file a guard that stopped nothing as a tripped guard", () => {
    // `no_ceiling`: a real refusal, `enforceable: false`, and the run starts its
    // next cycle regardless. `run.guard_tripped` at `warn` is what a shipper
    // pages somebody on and what an alert counts, so emitting it here is a
    // stopped fleet reported once per cycle for as long as the provider's
    // percentage is unreadable — against a fleet that is working.
    const line = one(
      event("budget", {
        allowed: false,
        code: "no_ceiling",
        disposition: "stop",
        enforceable: false,
        reason: "A weekly-fraction guard is set but that window has no reading.",
      }),
    );
    assert.notEqual(line.event, "run.guard_tripped");
    assert.equal(line.level, "info");
    assert.ok(
      !("disposition" in line),
      "a disposition nothing acted on is not a field to project",
    );
  });

  it("still files an enforceable refusal at warn, field for field", () => {
    // Both directions: a guard that stops being routed at `warn` is an ending
    // nobody is woken for, and the field set is what an alert matches on.
    const line = one(
      event("budget", {
        allowed: false,
        code: "run_cost",
        disposition: "stop",
        enforceable: true,
        reason: "This run has spent $5.00 of its $5.00 limit.",
      }),
    );
    assert.equal(line.event, "run.guard_tripped");
    assert.equal(line.level, "warn");
    assert.deepEqual(Object.keys(line).sort(), [
      "code",
      "disposition",
      "event",
      "level",
      "reason",
      "run_id",
      "ts",
    ]);
  });

  it("reads a stop emit that carries no `enforceable` as one to act on", () => {
    // Two of the three stop emits omit the field. Reading absent as false would
    // silence every guard that has ever ended a run.
    const line = one(
      event("budget", {
        allowed: false,
        code: "install_cost",
        disposition: "stop",
        reason: "This install has spent its rolling 24-hour limit.",
      }),
    );
    assert.equal(line.event, "run.guard_tripped");
    assert.equal(line.level, "warn");
  });

  it("distinguishes absent from false on an error that is not a refusal at all", () => {
    // A spawn failure carries neither field. `null` is what the two accessors
    // beside it already mean by absent, and reading it as `false` would file
    // every dead container as a refusal the ladder had given up on.
    const line = one(event("error", { message: "Failed to launch /nope: ENOENT" }));
    assert.equal(line.retrying, null);
    assert.equal(line.usage_limit, null);
  });
});

/**
 * What a run-list request asks for, once every value has come off a query
 * string.
 *
 * It earns a test on the same grounds `selectBranchCandidates` does: it is pure
 * and every way it can be wrong produces a list that looks like an answer.
 * Nothing throws, nothing fails to typecheck, and the page renders rows. A
 * `limit` read as one row, a wildcard the operator typed and this did not
 * escape, an epoch of 0 read as a real boundary — each of them is a page of runs
 * that is not the page that was asked for, and the failure that matters most
 * here is the one this route was parameterised to end: a miss that reads as an
 * absence.
 */
describe("the live ticker's two cadences", () => {
  /**
   * Both halves used to ride one interval, and both ways of collapsing them
   * back are silent.
   *
   * The context reading is the only answer this app has to "how full is this
   * run", and it rode `liveGuardIntervalSeconds` — a setting about money, which
   * an operator may reasonably put at ten minutes. The panel then sat ten
   * minutes behind showing a perfectly plausible number, with nothing on screen
   * naming the setting that had moved it. The other direction costs instead of
   * lying: `buildSnapshot` is uncoalesced and is the expensive half, so a
   * `guardMs` that collapsed onto the floored tick would run it five times as
   * often as the operator asked and nothing would say so either.
   */
  it("floors the tick at the context ceiling however high the setting goes", () => {
    const plan = liveTickPlan(600);
    assert.equal(plan.tickMs, 120_000, "the reading is taken at least this often");
    assert.equal(plan.guardMs, 600_000, "and the budget keeps the operator's own");
  });

  it("leaves a setting under the ceiling exactly where it was", () => {
    // The default, and the case every install is actually on: one cadence, and
    // the split costs it nothing.
    const plan = liveTickPlan(60);
    assert.deepEqual(plan, { tickMs: 60_000, guardMs: 60_000 });
  });

  it("keeps the setting's own floor rather than trusting the row", () => {
    // `saveSettings` clamps at 15, but a row written by an older build — or by
    // hand — is not obliged to have been through it, and 0 here is an interval
    // of zero milliseconds.
    assert.deepEqual(liveTickPlan(0), { tickMs: 15_000, guardMs: 15_000 });
    assert.deepEqual(liveTickPlan(-30), { tickMs: 15_000, guardMs: 15_000 });
  });

  it("runs the budget scan on the first tick after the ticker starts", () => {
    // `guardScan.at` is zeroed when the ticker starts, so the run it was
    // started for is scanned rather than waiting out a whole interval.
    assert.equal(guardScanDue(0, 1_000_000, liveTickPlan(600)), true);
  });

  it("rounds the budget scan to the nearest tick instead of pushing it late", () => {
    const plan = liveTickPlan(600);
    const at = 1_000_000;
    // A tick a hair early. Refusing it would push the scan a whole tick past the
    // cadence the operator set — 12 minutes on a 10-minute setting — and the
    // error compounds every time it happens.
    assert.equal(guardScanDue(at, at + 599_900, plan), true);
    // Half a tick early is the boundary itself, and is included.
    assert.equal(guardScanDue(at, at + 540_000, plan), true);
    // Further out than that is a tick of its own and waits.
    assert.equal(guardScanDue(at, at + 539_999, plan), false);
    assert.equal(guardScanDue(at, at + 120_000, plan), false);
  });

  it("never stands the budget scan down where the two cadences are one", () => {
    // The default install: every tick is a guard tick, and a scan arriving a
    // few milliseconds early must not be skipped into a 2-minute cadence.
    const plan = liveTickPlan(60);
    const at = 1_000_000;
    assert.equal(guardScanDue(at, at + 59_990, plan), true);
    assert.equal(guardScanDue(at, at + 60_000, plan), true);
  });
});

/**
 * The live tick's budget half against a cycle that ends while it is scanning.
 *
 * `liveGuardTick` takes its list of guards and then awaits `currentSnapshot()`,
 * a coalesced transcript scan that can take seconds, so a cycle ending inside
 * that await is ordinary. A guard it then evaluates anyway belongs to a
 * finished cycle: its `progress()` reads the loop's live spend, which by then
 * includes that cycle's `result`, and adds telemetry since the same cycle's
 * start on top — the cycle counted twice. On the brief's figures, $3 reported
 * and $3 of telemetry for the same cycle read $6 against a $5 limit, and a run
 * that had spent $3 was stopped. With no child left to signal, the stop landed
 * on whatever the run did next: its next cycle, or its next pick-up.
 *
 * What is pinned is the absence of a write, so the control is half the test,
 * `contextCeilingRace.test.ts`'s rule for the context half of the same tick.
 * The scan is held open through the one seam it has — the in-flight promise
 * `currentSnapshot` hands every caller — and a case asserts the tick really
 * joined it before the cycle ends, or it could pass for the wrong reason.
 */
describe("the live guard against a cycle that ends while it is scanning", () => {
  const { currentSnapshot, liveGuardTick, startRun } =
    require("./orchestrator") as typeof import("./orchestrator");
  type Guard = {
    policy: BudgetPolicy;
    progress: () => import("./budget").RunProgress;
  };
  type Snapshot = import("./windows").UsageSnapshot;
  const shared = globalThis as unknown as {
    __ufLiveGuards: Map<string, Guard>;
    __ufInterrupts: Map<string, import("./orchestrator").Interrupt>;
    __ufSnapshotInflight?: Promise<Snapshot> | null;
    __ufGuardScan: { at: number };
  };
  let seq = 0;

  function insertRun(status: string, extra = ""): string {
    const id = `live-race-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, work_dir)
         VALUES (?, ?, 'do the thing', ?, '{"maxIterations":1,"maxDurationMinutes":600}',
                 1, 1, ?, ?, ?)`,
      )
      .run(id, ws, status, Date.now() + seq, Date.now() - 60_000, `${ws}/live-race-${seq}${extra}`);
    return id;
  }

  /** A guard over a $5 limit reading $6: $3 reported, and $3 of telemetry for the same cycle. */
  function register(id: string): Guard {
    const guard: Guard = {
      policy: normalizePolicy({ maxIterations: 4, maxRunCostUSD: 5, enforcement: "live" }),
      progress: () => ({
        iterations: 0,
        spentUSD: 3,
        spentTokens: 0,
        spentGuardUSD: 6,
        spentGuardTokens: 0,
        startedAt: Date.now(),
      }),
    };
    shared.__ufLiveGuards.set(id, guard);
    return guard;
  }

  /** One tick, with its scan held open while `meanwhile` runs. */
  async function tickWhileScanning(meanwhile: () => void): Promise<void> {
    const snapshot = await currentSnapshot();
    let release!: (s: Snapshot) => void;
    let joined = false;
    const held = new Promise<Snapshot>((resolve) => (release = resolve));
    // `currentSnapshot` returns this promise to its caller, which then calls
    // `then` on it — the only sign the tick has taken its list of guards and
    // is waiting on the scan.
    const then = held.then.bind(held);
    held.then = ((...args: Parameters<typeof held.then>) => {
      joined = true;
      return then(...args);
    }) as typeof held.then;

    shared.__ufSnapshotInflight = held;
    // Due whatever an earlier tick left: the budget half runs on its own cadence.
    shared.__ufGuardScan.at = 0;
    try {
      const tick = liveGuardTick();
      for (let i = 0; !joined && i < 100; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(joined, "the tick never reached its scan, so this proves nothing");
      meanwhile();
      release(snapshot);
      await tick;
    } finally {
      shared.__ufSnapshotInflight = null;
    }
  }

  it("records no interrupt for a run whose cycle ended during the scan", async () => {
    const id = insertRun("running");
    const guard = register(id);

    // `startRun`'s inner `finally`, which is what a cycle ending does to it.
    await tickWhileScanning(() => shared.__ufLiveGuards.delete(id));

    assert.equal(
      shared.__ufInterrupts.get(id),
      undefined,
      "a finished cycle's guard was evaluated, counting that cycle twice and " +
        "leaving a stop for whatever the run does next",
    );
    assert.equal(guard.progress().spentGuardUSD, 6, "the fixture must be over its limit");
  });

  it("still stops a run whose cycle is still in flight", async () => {
    const id = insertRun("running");
    register(id);
    try {
      await tickWhileScanning(() => {});

      const recorded = shared.__ufInterrupts.get(id);
      assert.ok(recorded, "the live guard stopped acting at all");
      assert.equal(recorded.kind, "guard");
      assert.equal(recorded.code, "run_cost");
    } finally {
      shared.__ufLiveGuards.delete(id);
      shared.__ufInterrupts.delete(id);
    }
  });

  it("drops a stale guard verdict when the run is picked up again", async () => {
    // The second line, for an entry the first did not stop: written after the
    // loop's `finally` cleared the map, where nothing else would clear it. The
    // run is at its cap, so its own pre-cycle guard ends it before any spawn
    // — which reason it ends on is the whole assertion.
    saveSettings({ maxConcurrentRuns: 1 });
    insertRun("running", "-blocker");
    const id = insertRun("queued");
    shared.__ufInterrupts.set(id, {
      kind: "guard",
      code: "run_cost",
      reason: "This run has spent $6.00, reaching its $5.00 spending limit.",
      pause: false,
      at: Date.now(),
    });
    try {
      await startRun(id);
    } finally {
      saveSettings({ maxConcurrentRuns: null });
    }

    const row = getRun(id)!;
    assert.equal(row.status, "stopped");
    assert.equal(
      row.stop_reason,
      "Used all 1 work cycle allowed for this run.",
      "the run ended on a verdict about a cycle that had finished before it was picked up",
    );
    assert.ok(
      runEvents(id)
        .events.filter((e) => e.kind === "log")
        .some((e) => /Discarded a live budget verdict/.test(String(e.payload.message ?? ""))),
      "a verdict dropped without a word reads as a guard that never fired",
    );
  });
});

/**
 * The install's ceiling on Claude's windows, on the live tick.
 *
 * The tick is the one place the provider gate is held twice over — once inside
 * `installWindowVerdictForRun` and once in the line that decides which run gets
 * the Claude snapshot — and both are silent when wrong: a `local` run cut on a
 * limit over a window it never touches looks exactly like a working guard, and a
 * Claude run left alone looks like a limit that was never read. The snapshot is
 * handed in through the same seam the race cases above use, because the figure
 * that matters is a `guardFraction` off the transcripts and this fixture's
 * transcripts hold no usage.
 */
describe("the install's window ceiling on the live tick", () => {
  const { currentSnapshot, liveGuardTick } =
    require("./orchestrator") as typeof import("./orchestrator");
  type Guard = {
    policy: BudgetPolicy;
    progress: () => import("./budget").RunProgress;
  };
  const shared = globalThis as unknown as {
    __ufLiveGuards: Map<string, Guard>;
    __ufInterrupts: Map<string, import("./orchestrator").Interrupt>;
    __ufSnapshotInflight?: Promise<import("./windows").UsageSnapshot> | null;
    __ufGuardScan: { at: number };
  };
  let seq = 0;

  function insertRun(provider: string): string {
    const id = `install-win-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, work_dir, provider)
         VALUES (?, ?, 'do the thing', 'running', ?, '{"maxIterations":4,"maxDurationMinutes":600}',
                 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ws,
        JSON.stringify({ maxIterations: 4, maxDurationMinutes: 600 }),
        Date.now() + seq,
        Date.now() - 60_000,
        `${ws}/install-win-${seq}`,
        provider,
      );
    return id;
  }

  /** A guard whose own guards admit the cycle, so the install's is what decides. */
  function register(id: string): void {
    shared.__ufLiveGuards.set(id, {
      policy: normalizePolicy({
        maxIterations: 4,
        maxDurationMinutes: 600,
        enforcement: "live",
      }),
      progress: () => ({
        iterations: 0,
        spentUSD: 0,
        spentTokens: 0,
        startedAt: Date.now(),
      }),
    });
  }

  /** One tick, judged on a snapshot with the 5-hour window at 95%. */
  async function tick(): Promise<void> {
    const base = await currentSnapshot();
    const over = {
      ...base,
      // `fraction` as well as `guardFraction`: `readWindowGuard` reads a window
      // with no `fraction` as having no reading at all, which is the `no_ceiling`
      // the limit holds rather than acts on — this fixture's transcripts hold no
      // usage, so the real snapshot has neither.
      session: { ...base.session, fraction: 0.95, guardFraction: 0.95 },
      weekly: { ...base.weekly, guardFraction: null },
    };
    shared.__ufSnapshotInflight = Promise.resolve(over);
    // Due whatever an earlier tick left: the budget half runs on its own cadence.
    shared.__ufGuardScan.at = 0;
    try {
      await liveGuardTick();
    } finally {
      shared.__ufSnapshotInflight = null;
    }
  }

  afterEach(() => {
    // Off again, or every later case in this file is judged on a 50% ceiling.
    saveSettings({ installSessionFractionLimit: null });
    shared.__ufSnapshotInflight = null;
  });

  it("cuts a Claude run whose window has reached the install's limit", async () => {
    saveSettings({ installSessionFractionLimit: 0.5 });
    const id = insertRun("claude");
    register(id);
    try {
      await tick();
      const recorded = shared.__ufInterrupts.get(id);
      assert.ok(recorded, "the install's limit was set and the window was over it");
      assert.equal(recorded.kind, "guard");
      assert.equal(recorded.code, "install_session");
      assert.equal(recorded.pause, false, "a `live` run is cut, not parked");
    } finally {
      shared.__ufLiveGuards.delete(id);
      shared.__ufInterrupts.delete(id);
    }
  });

  it("never cuts a local run on a limit over Claude's windows", async () => {
    // The control, and the whole point: the same tick, the same over-limit
    // snapshot, and the run that spends none of it goes on.
    saveSettings({ installSessionFractionLimit: 0.5 });
    const id = insertRun("local");
    register(id);
    try {
      await tick();
      assert.equal(
        shared.__ufInterrupts.get(id),
        undefined,
        "a local run was stopped by a limit over a window it is not in",
      );
    } finally {
      shared.__ufLiveGuards.delete(id);
    }
  });

  it("says nothing at all while the limit is off", async () => {
    saveSettings({ installSessionFractionLimit: null });
    const id = insertRun("claude");
    register(id);
    try {
      await tick();
      assert.equal(shared.__ufInterrupts.get(id), undefined);
    } finally {
      shared.__ufLiveGuards.delete(id);
    }
  });
});

/**
 * The install's window ceiling on the sweeper — the third reader of that limit,
 * and the one whose absence looks like a fleet that is working.
 *
 * A `live-resume` run parked on the install's 5-hour limit had its own guards
 * clear and its `resume_at` pass at the same moment, so `sweepPaused` — which
 * read `evaluateBudget` alone — handed it back to the queue and its next
 * pre-cycle guard parked it again. Nothing throws, nothing stops wrongly, and
 * the runs list shows the same fleet either way; the evidence is a row that
 * keeps flipping out of `paused`. Fabricated reading through the same seam the
 * live tick's cases above use, for the same reason: this fixture's transcripts
 * hold no usage, so the real snapshot has no `guardFraction` and the limit has
 * nothing to compare.
 */
describe("the install's window ceiling on the parked-run sweeper", () => {
  const shared = globalThis as unknown as {
    __ufSnapshotInflight?: Promise<import("./windows").UsageSnapshot> | null;
  };
  const LIVE_RESUME = '{"maxIterations":5,"maxDurationMinutes":600,"enforcement":"live-resume"}';
  let seq = 0;

  function insertParked(provider: string, name: string): string {
    const id = `sweep-install-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, work_dir, provider)
         VALUES (?, ?, 'do the thing', 'paused', ?, 5, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        `${ws}/${name}`,
        LIVE_RESUME,
        Date.now() + seq,
        Date.now() - 60_000,
        `${ws}/${name}`,
        provider,
      );
    return id;
  }

  /** The real snapshot with the 5-hour window read at `OVER`. */
  async function overLimit(): Promise<import("./windows").UsageSnapshot> {
    const base = await currentSnapshot();
    return {
      ...base,
      // `fraction` as well as `guardFraction`: a window with no `fraction` is a
      // window with no reading, which is the `no_ceiling` this limit holds
      // rather than acts on.
      session: { ...base.session, fraction: 0.95, guardFraction: 0.95 },
    };
  }

  /**
   * Sweep once with the window over a limit, nothing able to start, and answer
   * what the row became.
   *
   * The snapshot is handed in rather than read inside, because this fixture has
   * no transcripts and the window a transcript-less install is given is built
   * around the moment it is built: two reads a few milliseconds apart disagree
   * about when it ends, which is a difference the `resume_at` assertion below
   * would read as a bug.
   *
   * The cap and the occupant are the device the "applying the sweeper's
   * decision" cases use: a resumed run stays `queued` where it can be read, and
   * the `promoteQueued` at the end of the tick spawns nothing. The folder is per
   * case for `pauseVerdictClears`' folder read.
   */
  async function sweepWith(
    limit: number | null,
    provider: string,
    name: string,
    snapshot: import("./windows").UsageSnapshot,
  ): Promise<ReturnType<typeof getRun>> {
    saveSettings({ maxConcurrentRuns: 1, installSessionFractionLimit: limit });
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, work_dir, provider)
         VALUES (?, ?, 'blocking', 'running', ?, 5, 0, ?, ?, ?, 'claude')`,
      )
      .run(
        `blocker-${seq}`,
        `${ws}/sweeper-blocker-${seq}`,
        LIVE_RESUME,
        Date.now(),
        Date.now() - 60_000,
        `${ws}/sweeper-blocker-${seq}`,
      );
    const id = insertParked(provider, name);
    shared.__ufSnapshotInflight = Promise.resolve(snapshot);
    try {
      await sweepPaused();
      return getRun(id);
    } finally {
      shared.__ufSnapshotInflight = null;
      saveSettings({ maxConcurrentRuns: null, installSessionFractionLimit: null });
      db().prepare("UPDATE runs SET status='stopped' WHERE id LIKE 'sweep-%' OR id LIKE 'blocker-%'").run();
    }
  }

  afterEach(() => saveSettings({ installSessionFractionLimit: null }));

  it("keeps a run parked on the install's 5-hour limit instead of handing it back", async () => {
    const snapshot = await overLimit();
    const row = await sweepWith(0.5, "claude", "parked-on-install-limit", snapshot);

    assert.equal(
      row?.status,
      "paused",
      "the guard that parked it is the guard that clears it, and the install's " +
        "limit is what parked this one — `queued` here means the sweeper resumed " +
        "it and the next pre-cycle guard parked it again",
    );
    assert.match(
      row?.stop_reason ?? "",
      /at or past this install's 50\.0% limit/,
      "the reason has to name the limit that is holding it, not the run's own guards",
    );
    assert.equal(
      row?.resume_at,
      snapshot.session.endsAt + RESUME_MARGIN_MS,
      "parked until the window it is waiting out actually opens",
    );
  });

  it("hands the same run back when the install's limit is off", async () => {
    // The control, and the fixture's proof: with the limit off this exact row is
    // resumed, so the case above is about the limit and not about a sweeper that
    // parks everything.
    const row = await sweepWith(null, "claude", "resumed-with-limit-off", await overLimit());
    assert.equal(row?.status, "queued");
  });

  it("hands back a local run parked under the same limit", async () => {
    // A local run spends no part of a Claude subscription, so the sweeper must
    // not hold it on a limit over a window it is not in — the same provider gate
    // `installWindowVerdictForRun` holds, asked here by a third caller.
    const row = await sweepWith(0.5, "local", "local-under-install-limit", await overLimit());
    assert.equal(row?.status, "queued");
  });
});

describe("normalizeRunListQuery", () => {
  it("answers an unreadable page size with the ordinary page, not the smallest one", () => {
    // `selectBranchCandidates`' reasoning verbatim: these arrive off a query
    // string, and a one-row page is a far worse answer to a typo than 100 rows.
    assert.equal(normalizeRunListQuery().limit, 100);
    assert.equal(normalizeRunListQuery({ limit: 0 }).limit, 100);
    assert.equal(normalizeRunListQuery({ limit: -3 }).limit, 100);
    assert.equal(normalizeRunListQuery({ limit: Number("nope") }).limit, 100);
    // Infinity is not a page size either, and lands where every other
    // unreadable value lands rather than on the ceiling. `Number.isFinite` is
    // the same guard `selectBranchCandidates` applies to the same parameter.
    assert.equal(normalizeRunListQuery({ limit: Infinity }).limit, 100);
  });

  it("caps a page at the ceiling and honours anything under it", () => {
    assert.equal(normalizeRunListQuery({ limit: 25 }).limit, 25);
    assert.equal(normalizeRunListQuery({ limit: 5000 }).limit, 200);
    // A fractional page size is a page size, floored — `Number("25.7")` is what
    // `?limit=25.7` comes to and 25.7 rows is not a LIMIT SQLite will take.
    assert.equal(normalizeRunListQuery({ limit: 25.7 }).limit, 25);
  });

  it("reads a missing, negative or unreadable offset as the first page", () => {
    assert.equal(normalizeRunListQuery().offset, 0);
    assert.equal(normalizeRunListQuery({ offset: -40 }).offset, 0);
    assert.equal(normalizeRunListQuery({ offset: Number("") }).offset, 0);
    assert.equal(normalizeRunListQuery({ offset: 120 }).offset, 120);
    assert.equal(normalizeRunListQuery({ offset: 120.9 }).offset, 120);
  });

  it("escapes the wildcards a task or a folder may legitimately hold", () => {
    // The whole reason the needle is built here rather than interpolated at the
    // query: `%` and `_` are LIKE wildcards, and both are ordinary characters in
    // a prompt. Unescaped, a search for `50%` matches every run there is.
    assert.equal(normalizeRunListQuery({ q: "50%" }).like, "%50\\%%");
    assert.equal(normalizeRunListQuery({ q: "a_b" }).like, "%a\\_b%");
    // And the escape character itself, or the escape stops meaning anything.
    assert.equal(normalizeRunListQuery({ q: "a\\b" }).like, "%a\\\\b%");
  });

  it("reads a blank query as no text filter at all", () => {
    // Not as a needle that matches everything and not as one that matches
    // nothing: absent, so the clause is never added.
    assert.equal(normalizeRunListQuery().like, null);
    assert.equal(normalizeRunListQuery({ q: "" }).like, null);
    assert.equal(normalizeRunListQuery({ q: "   " }).like, null);
    assert.equal(normalizeRunListQuery({ q: null }).like, null);
    assert.equal(normalizeRunListQuery({ q: " fix the cache " }).like, "%fix the cache%");
  });

  it("bounds the needle rather than comparing a paste against every row", () => {
    const like = normalizeRunListQuery({ q: "x".repeat(5000) }).like;
    // 200 characters plus the two wildcards this wraps them in.
    assert.equal(like?.length, 202);
  });

  it("reads a boundary at or before the epoch as no boundary", () => {
    // `Number(null)`, `Number("")` and a blank `?settledBefore=` all come to 0
    // or NaN. Read as a real instant, every one of them would answer a history
    // request with an empty page — which on that page reads as "no older runs".
    assert.equal(normalizeRunListQuery().settledBefore, null);
    assert.equal(normalizeRunListQuery({ settledBefore: 0 }).settledBefore, null);
    assert.equal(normalizeRunListQuery({ settledBefore: -1 }).settledBefore, null);
    assert.equal(
      normalizeRunListQuery({ settledBefore: Number("yesterday") }).settledBefore,
      null,
    );
    assert.equal(
      normalizeRunListQuery({ settledBefore: 1_750_000_000_000 }).settledBefore,
      1_750_000_000_000,
    );
  });

  it("carries no status when none was named", () => {
    // Null rather than undefined, because the query below tests `!== null` to
    // decide whether the clause exists at all.
    assert.equal(normalizeRunListQuery().statuses, null);
    assert.deepEqual(normalizeRunListQuery({ statuses: ["failed"] }).statuses, ["failed"]);
  });

  it("reads an empty status set as every status, not as none", () => {
    // `IN ()` is a SQLite syntax error, and "no status matches" would draw an
    // empty "In flight" band that reads as nothing running.
    assert.equal(normalizeRunListQuery({ statuses: [] }).statuses, null);
    assert.deepEqual(
      normalizeRunListQuery({ statuses: ["running", "paused", "running"] }).statuses,
      ["running", "paused"],
    );
  });

  it("reads a settled-after boundary at or before the epoch as no boundary", () => {
    // `settledBefore`'s rule, for the same blank parameter.
    assert.equal(normalizeRunListQuery().settledAfter, null);
    assert.equal(normalizeRunListQuery({ settledAfter: 0 }).settledAfter, null);
    assert.equal(normalizeRunListQuery({ settledAfter: Number("") }).settledAfter, null);
    assert.equal(
      normalizeRunListQuery({ settledAfter: 1_750_000_000_000 }).settledAfter,
      1_750_000_000_000,
    );
  });
});

/**
 * The runs page's top bands, each asked for in its own query.
 *
 * They used to be cut in the browser out of one unfiltered hundred-row page,
 * and the rows that fell off were the *oldest* active ones — which, behind a
 * queue a workflow or a schedule filled, are the ones actually running. The
 * seeding is that case: two old rows and a hundred newer queued ones, all in a
 * folder of their own so the rows other cases in this file leave behind cannot
 * move the counts.
 */
describe("listRunsPage", () => {
  const folder = `${ws}/RunListBands`;
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const boundary = now - 24 * hour;

  function insertRun(
    id: string,
    status: RunStatus,
    createdAt: number,
    finishedAt: number | null,
  ): void {
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, finished_at)
         VALUES (?, ?, 'list the runs', ?, '{}', 5, 0, ?, ?, ?)`,
      )
      .run(id, folder, status, createdAt, createdAt, finishedAt);
  }

  // The running row also holds the folder, so a `promoteQueued` reached from
  // anywhere while these exist finds none of the queued ones startable.
  before(() => {
    insertRun("bands-old-running", "running", now - 72 * hour, null);
    insertRun("bands-old-finished", "failed", now - 71 * hour, now - hour);
    // Settled exactly on the boundary, which belongs to exactly one side of it.
    insertRun("bands-on-boundary", "completed", now - 70 * hour, boundary);
    for (let i = 0; i < 100; i++) {
      insertRun(`bands-queued-${String(i).padStart(3, "0")}`, "queued", now + i, null);
    }
  });

  // Gone afterwards: a hundred queued rows and a running one would otherwise
  // sit in every active-run walk the cases after this one make.
  after(() => {
    db().prepare("DELETE FROM runs WHERE folder = ?").run(folder);
  });

  const ids = (page: { rows: Array<{ id: string }> }) => page.rows.map((r) => r.id);

  it("loses both old runs from the unfiltered newest page", () => {
    // The shape the page used to cut its bands out of, pinned so the cases
    // below are known to be answering a question this one cannot.
    const page = listRunsPage({ q: folder });
    assert.equal(page.rows.length, 100);
    assert.equal(page.total, 103);
    assert.ok(!ids(page).includes("bands-old-running"));
    assert.ok(!ids(page).includes("bands-old-finished"));
  });

  it("finds the old running run when asked for what is executing", () => {
    const page = listRunsPage({ q: folder, statuses: ["running", "paused"] });
    assert.deepEqual(ids(page), ["bands-old-running"]);
  });

  it("reports the cap rather than hiding it when the active set outgrows a page", () => {
    // Why the page asks for running and paused runs apart from the queue: over
    // all four active statuses the default page is the hundred newest queued
    // rows, and the running run is the one that falls off. `total` is what
    // says so.
    const page = listRunsPage({
      q: folder,
      statuses: ["running", "paused", "queued", "waiting"],
    });
    assert.equal(page.rows.length, 100);
    assert.equal(page.total, 101);
    assert.ok(!ids(page).includes("bands-old-running"));
  });

  it("finds the old run that finished an hour ago when asked for what settled since the boundary", () => {
    const page = listRunsPage({ q: folder, settledAfter: boundary });
    assert.deepEqual(ids(page).sort(), ["bands-old-finished", "bands-on-boundary"]);
    // Settled means terminal: the hundred queued rows were created after the
    // boundary and have no end instant, and must not be read as finished.
    assert.equal(page.total, 2);
  });

  it("files a run that ended on the boundary in exactly one of the two lists", () => {
    const after = ids(listRunsPage({ q: folder, settledAfter: boundary }));
    const before = ids(listRunsPage({ q: folder, settledBefore: boundary }));
    assert.ok(after.includes("bands-on-boundary"));
    assert.ok(!before.includes("bands-on-boundary"));
    assert.ok(!before.includes("bands-old-finished"));
  });

  /**
   * Past the 200 rows a band asks for. Each band's rows past its cap used to be
   * on no part of the runs page: the queue's were the ones that start next,
   * and the recent band's were excluded from the fold by the very boundary
   * that defines it. Both fixtures share milliseconds on purpose, because a
   * tiebreak missing from either order is a row a page drops or shows twice.
   */
  describe("past a band's ceiling", () => {
    const ceiling = `${ws}/RunListCeiling`;
    const QUEUED = 250;
    const SETTLED = 210;
    const pad = (i: number) => String(i).padStart(3, "0");

    before(() => {
      const insert = db().prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at, started_at, finished_at)
         VALUES (?, ?, 'page the bands', ?, '{}', 5, 0, ?, ?, ?)`,
      );
      // Holds the folder, so nothing reached from elsewhere starts the queue.
      insert.run("ceiling-running", ceiling, "running", now - 48 * hour, now - 48 * hour, null);
      // Inserted last to first, so the write order the page promises inside a
      // shared millisecond is the reverse of id order, and an `id` tiebreak
      // fails. `runWriteOrder.test.ts` holds the case a missing one fails.
      for (let i = QUEUED - 1; i >= 0; i--) {
        const created = now - hour + Math.floor(i / 5);
        insert.run(`ceiling-queued-${pad(i)}`, ceiling, "queued", created, null, null);
      }
      for (let i = 0; i < SETTLED; i++) {
        const created = now - 20 * hour + Math.floor(i / 25);
        insert.run(`ceiling-settled-${pad(i)}`, ceiling, "completed", created, created, now - 10 * hour);
      }
      // Raised by an operator, so it starts first although it was queued last.
      db().prepare("UPDATE runs SET priority = 1 WHERE id = ?").run(`ceiling-queued-${pad(QUEUED - 1)}`);
    });

    after(() => {
      db().prepare("DELETE FROM runs WHERE folder = ?").run(ceiling);
    });

    it("puts the runs that start next on a capped queue page asked for in queue order", () => {
      const statuses: RunStatus[] = ["queued", "waiting"];
      // The shape the band used to ask for: newest first, the cap keeps the
      // runs that start last and drops the oldest, which start next.
      const newest = listRunsPage({ q: ceiling, statuses, limit: 200 });
      assert.equal(newest.total, QUEUED);
      assert.ok(!ids(newest).includes("ceiling-queued-000"));

      const queue = listRunsPage({ q: ceiling, statuses, limit: 200, order: "queue" });
      assert.equal(queue.total, QUEUED);
      // `queueCompare`'s order: the raised run, then age, then write order
      // inside a shared millisecond — each group of five, last index first.
      assert.deepEqual(ids(queue), [
        `ceiling-queued-${pad(QUEUED - 1)}`,
        ...Array.from(
          { length: 199 },
          (_, j) => `ceiling-queued-${pad(5 * Math.floor(j / 5) + 4 - (j % 5))}`,
        ),
      ]);
    });

    it("reaches every run settled since the boundary across the band's pages", () => {
      const first = listRunsPage({ q: ceiling, settledAfter: boundary, limit: 200 });
      assert.equal(first.total, SETTLED);
      assert.equal(first.rows.length, 200);
      const second = listRunsPage({
        q: ceiling,
        settledAfter: boundary,
        limit: 200,
        offset: first.offset + first.limit,
      });
      assert.equal(second.rows.length, SETTLED - 200);
      const seen = new Set([...ids(first), ...ids(second)]);
      assert.equal(seen.size, SETTLED);
    });
  });
});

describe("clampRunOffset", () => {
  it("lands a page past the end on the last rows rather than on nothing", () => {
    // Pressing Next on a list that shrank under you is how an offset gets past
    // the end, and an empty page reads as "nothing matches".
    assert.equal(clampRunOffset(400, 10), 9);
    assert.equal(clampRunOffset(10, 10), 9);
    assert.equal(clampRunOffset(9, 10), 9);
  });

  it("stays at zero on an empty list", () => {
    // `total - 1` is -1 here, and a negative OFFSET is an error SQLite raises.
    assert.equal(clampRunOffset(0, 0), 0);
    assert.equal(clampRunOffset(500, 0), 0);
  });

  it("refuses to walk backwards off the front", () => {
    assert.equal(clampRunOffset(-40, 100), 0);
    assert.equal(clampRunOffset(Number.NaN, 100), 0);
  });
});

describe("isRunStatus", () => {
  it("admits every status the app writes", () => {
    for (const status of [
      "waiting",
      "queued",
      "running",
      "paused",
      "waiting-for-stack",
      "completed",
      "needs-review",
      "stopped",
      "failed",
      "blocked",
    ]) {
      assert.equal(isRunStatus(status), true, status);
    }
  });

  it("refuses what is not one, including what a prototype would answer for", () => {
    // The reason this is `includes` and not `in`: `in` walks the prototype
    // chain, so `?status=constructor` would pass the narrow at the route's door
    // and reach the query as a status no row can hold.
    assert.equal(isRunStatus("constructor"), false);
    assert.equal(isRunStatus("toString"), false);
    assert.equal(isRunStatus(""), false);
    assert.equal(isRunStatus("Failed"), false);
    assert.equal(isRunStatus(null), false);
    assert.equal(isRunStatus(7), false);
  });
});

/**
 * A local cycle's argv. Every way of getting it wrong is silent: a mode that
 * widened runs every command where Claude refused it, a board without its tool
 * pattern is connected and never offered, a Claude-only flag fails nothing in
 * Pi's parser until it is read as a prompt, and a cycle spawned without the
 * sandbox in front of Pi confines nothing.
 */
describe("buildPiArgs", () => {
  const { buildPiArgs, PI_TOOLS, piSystemPrompt, codexPromptPreamble, LOCAL_ARITHMETIC_NOTICE, localWorkDirNotice, LOCAL_WAIT_NOTICE } =
    require("./cycleInvocation") as typeof import("./cycleInvocation");
  const pi = {
    sandbox: ["--ro-bind", "/", "/", "--new-session", "--die-with-parent", "--"],
    launcher: ["/usr/bin/node", "/pi/cli.js"],
    agentDir: "/p/cycles/abc",
    sessionDir: "/p/sessions",
    sessionFile: null,
    appendFile: "/p/cycles/abc/append-system-prompt.md",
    gateFile: "/p/cycles/abc/uf-gate.js",
    taskFile: "/p/cycles/abc/uf-task.js",
    bashTimeoutFile: "/p/cycles/abc/uf-bash-timeout.js",
    mcp: true,
  };
  const base = {
    prompt: "do the thing",
    model: "qwen3",
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    isolated: true,
    maxRunCostUSD: null,
    spentGuardUSD: 0,
    headroomUSD: null,
    effort: "medium" as const,
    pi,
  };

  it("pins the whole argv of a stock cycle, the sandbox first", () => {
    assert.deepEqual(buildPiArgs(base), [
      "--ro-bind", "/", "/", "--new-session", "--die-with-parent", "--",
      "/usr/bin/node", "/pi/cli.js",
      "--mode", "json", "--offline", "--no-approve",
      "--agent-dir", "/p/cycles/abc",
      "--session-dir", "/p/sessions",
      "--provider", "uf-local", "--model", "qwen3",
      "--thinking", "medium",
      "-ne", "-e", "/p/cycles/abc/uf-gate.js", "-e", "/p/cycles/abc/uf-task.js", "-e", "/p/cycles/abc/uf-bash-timeout.js", "-e", "builtin:mcp",
      "-ns", "-np",
      "--tools", "read,bash,edit,write,grep,find,ls,mcp__uf__*",
      "--append-system-prompt", "/p/cycles/abc/append-system-prompt.md",
      "--", "do the thing",
    ]);
  });

  it("maps every permission mode onto a tool set, and never widens", () => {
    for (const mode of ["plan", "default"] as const) {
      for (const tool of ["bash", "edit", "write"]) {
        assert.equal(PI_TOOLS[mode].includes(tool), false, `${mode} can ${tool}`);
      }
    }
    assert.deepEqual([...PI_TOOLS.acceptEdits], [...PI_TOOLS.bypassPermissions]);
    const tools = (mode: "plan" | "default" | "acceptEdits" | "bypassPermissions") => {
      const args = buildPiArgs({ ...base, permissionMode: mode });
      return args[args.indexOf("--tools") + 1];
    };
    assert.equal(tools("plan"), "read,grep,find,ls,mcp__uf__*");
    assert.equal(tools("default"), "read,grep,find,ls,mcp__uf__*");
  });

  it("offers the board's tools only when the board is on, and contacts no server otherwise", () => {
    const off = buildPiArgs({ ...base, pi: { ...pi, mcp: false } });
    assert.equal(off.includes("builtin:mcp"), false);
    assert.equal(off.includes("--no-mcp"), true);
    assert.equal(off.some((a) => a.includes("mcp__")), false);
  });

  it("offers mgvault's two tools by name in every mode while its plugin is on, with the board off as well",
    // project_brief is cut for local cycles (PI_MGVAULT_LOCAL_TOOLS' reason): with
    // --tools naming only search and read, and tool_search undeclared, Pi never
    // declares it and the model cannot reach it even by name.
    () => {
    const file = "/p/cycles/abc/uf-mgvault.js";
    for (const mode of ["plan", "default", "acceptEdits", "bypassPermissions"] as const) {
      const args = buildPiArgs({ ...base, permissionMode: mode, pi: { ...pi, mcp: false, mgvaultFile: file } });
      const tools = args[args.indexOf("--tools") + 1]!;
      assert.equal(tools, [...PI_TOOLS[mode], "mcp__mgvault__search", "mcp__mgvault__read"].join(","));
      assert.equal(args.includes("mcp__mgvault__*"), false, "a wildcard would re-admit project_brief");
      assert.equal(args[args.indexOf(file) - 1], "-e");
      assert.ok(args.includes("builtin:mcp"), "an extension whose tools no server declares");
      assert.equal(args.includes("--no-mcp"), false);
    }
    const both = buildPiArgs({ ...base, pi: { ...pi, mgvaultFile: file } });
    assert.match(both[both.indexOf("--tools") + 1]!, /,mcp__uf__\*,mcp__mgvault__search,mcp__mgvault__read$/);
  });

  it("loads the operator's Pi extensions after its own, names their tools, and only in a mode with bash", () => {
    // Silent both ways: an extension tool the allowlist does not name is never
    // registered (Pi 1.7.0), so a cycle without the name has the extension and
    // not its tool; and an extension loaded into a reading mode is the one
    // thing in that cycle able to write.
    const extensions = [
      { path: "/var/lib/uf-stacks/pkg/web/lib/node_modules/pi-web", tools: ["web_search", "web_fetch"] },
      { path: "/var/lib/uf-stacks/pkg/hooks/ext.ts", tools: [] },
    ];
    for (const mode of ["acceptEdits", "bypassPermissions"] as const) {
      const args = buildPiArgs({ ...base, permissionMode: mode, pi: { ...pi, extensions } });
      const loaded = args.slice(args.indexOf("-ne"), args.indexOf("-ns"));
      assert.deepEqual(loaded, [
        "-ne", "-e", "/p/cycles/abc/uf-gate.js", "-e", "/p/cycles/abc/uf-task.js", "-e", "/p/cycles/abc/uf-bash-timeout.js", "-e", "builtin:mcp",
        "-e", "/var/lib/uf-stacks/pkg/web/lib/node_modules/pi-web", "-e", "/var/lib/uf-stacks/pkg/hooks/ext.ts",
      ]);
      assert.equal(args[args.indexOf("--tools") + 1], "read,bash,edit,write,grep,find,ls,mcp__uf__*,web_search,web_fetch");
    }
    for (const mode of ["plan", "default"] as const) {
      const args = buildPiArgs({ ...base, permissionMode: mode, pi: { ...pi, extensions } });
      assert.equal(args.some((a) => a.startsWith("/var/lib/uf-stacks/")), false, `${mode} loaded an extension`);
      assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,mcp__uf__*");
    }
  });

  it("resumes by the session's file, and by nothing Pi could read as a new session", () => {
    const file = "/p/sessions/2026-11-28T13-03-36-109Z_01a22241.jsonl";
    const args = buildPiArgs({ ...base, resumeSessionId: "01a22241", pi: { ...pi, sessionFile: file } });
    assert.equal(args[args.indexOf("--session") + 1], file);
    for (const flag of ["--session-id", "--continue", "-c", "--resume", "-r"]) {
      assert.equal(args.includes(flag), false, flag);
    }
  });

  it("carries none of Claude Code's or Codex's flags", () => {
    const args = buildPiArgs({
      ...base,
      envPins: { HTTPS_PROXY: "" },
      writableRoots: ["/w"],
      taskboard: { mcpConfigPath: "/x" },
      lastMessageFile: "/l",
      pluginDirs: ["/plugin"],
    });
    for (const flag of [
      "-p", "--output-format", "--settings", "--max-budget-usd", "--include-hook-events", "--plugin-dir",
      "--mcp-config", "--allowedTools", "--disallowedTools", "--permission-mode", "--effort",
      "--add-dir", "--output-last-message", "exec",
    ]) {
      assert.equal(args.includes(flag), false, flag);
    }
  });

  it("keeps a prompt that opens with @ from being read as a file to include", () => {
    const args = buildPiArgs({ ...base, prompt: "@notes.txt summarise this" });
    assert.equal(args.at(-1), " @notes.txt summarise this");
    assert.equal(args.at(-2), "--");
  });

  it("loads the vault skill's directory, and nothing is discovered", () => {
    const args = buildPiArgs({ ...base, vaultSkill: { pluginDir: "/skill/vault", vaultPath: "/vault" } });
    assert.equal(args[args.indexOf("--skill") + 1], "/skill/vault/skills");
    for (const flag of ["-ne", "-ns", "-np", "--no-approve", "--offline"]) assert.ok(args.includes(flag), flag);
  });

  it("refuses to build a cycle without its sandbox, or without the frozen model", () => {
    assert.throws(() => buildPiArgs({ ...base, pi: null }), /without its Pi sandbox/);
    assert.throws(() => buildPiArgs({ ...base, model: null }), /no model/);
  });

  it("appends the notice set a Codex cycle carries, the board's only with the board, then the three local notices", () => {
    // The same judgement as `codexPromptPreamble`: no delegation notice for a
    // harness with no sub-agent tool, no rendering notice for a model declared
    // text-only, no tmpdir notice about Claude's sandbox. The arithmetic,
    // working-directory and wait notices are the additions, each measured on a
    // local model alone.
    const workDir = "/workspace/.uf-worktrees/repo-0123456789ab-7";
    const local = `${LOCAL_ARITHMETIC_NOTICE}\n\n${localWorkDirNotice(workDir)}\n\n${LOCAL_WAIT_NOTICE}`;
    assert.equal(piSystemPrompt({}, true, workDir), `${codexPromptPreamble(null, true)}\n\n${local}`);
    assert.equal(piSystemPrompt({}, false, workDir), `${codexPromptPreamble(null, false)}\n\n${local}`);
    assert.notEqual(piSystemPrompt({}, true, workDir), piSystemPrompt({}, false, workDir));
    // The directory a cycle's `bash` runs in, as given: a notice naming any
    // other path would send every command somewhere the run does not work.
    assert.ok(piSystemPrompt({}, false, workDir).includes(`starts in ${workDir},`));
    assert.ok(!piSystemPrompt({}, false, "/workspace/other").includes(workDir));
    const agent = { name: "reviewer", description: "d", prompt: "Review carefully.", model: null };
    assert.match(piSystemPrompt({ agent }, false, workDir), /^You are working as the agent "reviewer"\.\n\nReview carefully\./);
  });

  it("tells a local cycle its foreground bash is not timed out and to wait rather than sleep-poll", () => {
    // The equality above composes from the constant, so an edit that drops a
    // clause still passes it. These are the four claims the 3,648 s of blind
    // sleep on 2026-12-05 called for (task 5b19838d): the premise that makes
    // backgrounding pointless, the habit named, the alternative that blocks on
    // the process, and the sleep with nothing to check.
    assert.match(LOCAL_WAIT_NOTICE, /foreground is not timed out/);
    assert.match(LOCAL_WAIT_NOTICE, /setsid or nohup and then sleep/);
    assert.match(LOCAL_WAIT_NOTICE, /block on it with wait in the same call/);
    assert.match(LOCAL_WAIT_NOTICE, /never sleep with nothing to\s+check/);
    // The standing notices' rule: a figure here would be a duration the model
    // copies into its next `sleep`.
    assert.doesNotMatch(LOCAL_WAIT_NOTICE, /\d/);
  });
});

describe("selectCycleAdapter — local runs are Pi's", () => {
  it("spawns a local cycle through bubblewrap, with Pi's argv and parser, and nothing else through it", () => {
    const { buildPiArgs } = require("./cycleInvocation") as typeof import("./cycleInvocation");
    const local = selectCycleAdapter("local");
    assert.equal(local.bin, BWRAP_BIN);
    assert.equal(local.buildArgs, buildPiArgs);
    assert.equal(Object.isFrozen(local), true);
    assert.equal(selectCycleAdapter("local"), local);
    for (const provider of ["claude", "codex", null] as const) {
      assert.notEqual(selectCycleAdapter(provider), local);
      assert.notEqual(selectCycleAdapter(provider).parseLine, local.parseLine);
    }
  });
});

/**
 * Pi's `--mode json` stream, in the shapes measured on Pi 1.7.0 against Splash
 * on 2026-11-28. A wrong reading here is a cycle that reports nothing, or —
 * worse — one that reports success over a server that refused every request,
 * which Pi exits 0 for.
 */
describe("handlePiStreamLine", () => {
  const { parseLine } = selectCycleAdapter("local");
  const fresh = () =>
    ({
      costUSD: 0,
      tokens: 0,
      contextTokens: 0,
      sessionId: null,
      finalText: "",
      isError: false,
      subagentNames: new Map(),
      toolCalls: new Map(),
      unknownEventTypes: new Set(),
      sawResult: false,
      subtype: null,
      resultTurns: null,
      apiError: null,
      errorText: null,
      stderrTail: "",
    }) as Parameters<typeof parseLine>[2];
  let seq = 0;
  const run = (lines: unknown[]) => {
    const runId = `pi-parse-${++seq}`;
    db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at, provider)
         VALUES (?, ?, 'do the thing', 'running', '{}', 1, 0, ?, 'local')`,
      )
      .run(runId, `${ws}/Other`, Date.now() + seq);
    const acc = fresh();
    const sessions: string[] = [];
    for (const line of lines) parseLine(runId, typeof line === "string" ? line : JSON.stringify(line), acc, (id) => sessions.push(id));
    const { events } = runEvents(runId);
    return {
      acc,
      sessions,
      events,
      logs: events.flatMap((e) => (e.kind === "log" ? [String((e.payload as { message: string }).message)] : [])),
    };
  };
  const usage = (input: number, output: number, cacheRead: number) => ({
    input, output, cacheRead, cacheWrite: 0, reasoning: 15, totalTokens: input + output + cacheRead,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  const assistant = (text: string, u = usage(219, 20, 2048), stopReason = "stop", extra: Record<string, unknown> = {}) => ({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "The user wants PONG." }, ...(text ? [{ type: "text", text }] : [])],
      api: "openai-completions", provider: "uf-local", model: "qwen", usage: u, stopReason, ...extra,
    },
  });
  const header = { type: "session", version: 3, id: "01a22241-04ad-73c8-af64-11062d00194e", cwd: "/w" };

  it("takes the session header's id as the session id, once", () => {
    const { acc, sessions } = run([header, { type: "agent_start" }, header]);
    assert.equal(acc.sessionId, header.id);
    assert.deepEqual(sessions, [header.id]);
  });

  it("counts what was placed in every assistant turn, never a cache read, and keeps the last turn's window", () => {
    const { acc } = run([
      header,
      { type: "message_end", message: { role: "user", content: "hi" } },
      { type: "message_update", usage: usage(9, 9, 9), assistantMessageEvent: { type: "text_delta", delta: "P" } },
      assistant("one", usage(1000, 50, 8000)),
      assistant("two", usage(300, 20, 2000)),
    ]);
    assert.equal(acc.tokens, 1000 + 50 + 300 + 20);
    assert.equal(acc.contextTokens, 2300);
  });

  it("meters a mostly cached turn by its uncached input and output, with the window still whole", () => {
    const { acc } = run([header, assistant("x", usage(1000, 500, 90_000))]);
    assert.equal(acc.tokens, 1500);
    assert.equal(acc.contextTokens, 91_000);
  });

  it("writes each completed text once, and no row per streamed delta", () => {
    const { acc, events } = run([
      header,
      { type: "message_update", usage: usage(0, 0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "PO" } },
      { type: "message_update", usage: usage(0, 0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "NG" } },
      assistant("PONG"),
      { type: "turn_end" },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled", aborted: false },
    ]);
    assert.deepEqual(events.filter((e) => e.kind === "assistant").map((e) => (e.payload as { text: string }).text), ["PONG"]);
    assert.equal(acc.finalText, "PONG");
    assert.equal(acc.sawResult, true);
    assert.equal(acc.subtype, "success");
    assert.equal(acc.resultTurns, 1);
    assert.equal(acc.isError, false);
  });

  it("reads a server that refused every attempt as an error, though Pi exits 0", () => {
    const refused = "Connection error.: connect ECONNREFUSED 0.250.250.254:8199";
    const failed = () => assistant("", usage(0, 0, 0), "error", { errorMessage: refused });
    const { acc } = run([
      header, failed(), { type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: refused },
      failed(), { type: "auto_retry_end", success: false, attempt: 3, finalError: refused },
      { type: "agent_settled", aborted: false },
    ]);
    assert.equal(acc.isError, true);
    assert.equal(acc.apiError, refused);
    assert.equal(acc.subtype, "error");
    assert.equal(acc.finalText, "");
  });

  it("retires an error an earlier attempt latched once a turn completes", () => {
    const { acc, logs } = run([
      header,
      assistant("", usage(0, 0, 0), "error", { errorMessage: "529 overloaded" }),
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "529 overloaded" },
      { type: "auto_retry_end", success: true, attempt: 2 },
      assistant("DONE"),
      { type: "agent_settled", aborted: false },
    ]);
    assert.equal(acc.isError, false);
    assert.equal(acc.apiError, null);
    assert.equal(acc.subtype, "success");
    assert.ok(logs.some((l) => l.includes("retrying") && l.includes("529 overloaded")));
  });

  // Pi's JSON mode exits 0 on a truncated reply and ends the turn on it, so
  // nothing but this line tells a cut-off cycle from one that chose to stop.
  it("says when a reply was cut off at the output limit, and only then", () => {
    const cut = run([header, assistant("half an ans", usage(219, 32768, 0), "length"), { type: "agent_settled", aborted: false }]);
    assert.equal(cut.acc.isError, false);
    assert.equal(cut.acc.subtype, "success");
    assert.equal(cut.logs.filter((l) => l.includes("cut off at the output limit")).length, 1);
    const whole = run([header, assistant("DONE"), { type: "agent_settled", aborted: false }]);
    assert.equal(whole.logs.some((l) => l.includes("cut off")), false);
  });

  it("leaves a cycle that never settled unfinished, as SIGINT leaves one", () => {
    const { acc } = run([header, { type: "agent_start" }, { type: "message_start", message: { role: "assistant" } }]);
    assert.equal(acc.sawResult, false);
  });

  it("logs a tool call under Claude Code's name and path, and its failure once", () => {
    const { acc, events } = run([
      header,
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "write", args: { path: "inside.txt", content: "A" } },
      { type: "tool_execution_end", toolCallId: "call_1", toolName: "write", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
      { type: "tool_execution_start", toolCallId: "call_2", toolName: "bash", args: { command: "echo C > /home/node/outside/y.txt" } },
      { type: "tool_execution_end", toolCallId: "call_2", toolName: "bash", result: { content: [{ type: "text", text: "Read-only file system" }] }, isError: true },
    ]);
    const tools = events.filter((e) => e.kind === "tool").map((e) => e.payload as { name: string; input: Record<string, unknown> });
    assert.deepEqual(tools.map((t) => t.name), ["Write", "Bash"]);
    assert.equal(tools[0]!.input.file_path, "inside.txt");
    const failures = events.filter((e) => e.kind === "tool_error").map((e) => e.payload as { name: string; command: string; text: string });
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.name, "Bash");
    assert.equal(failures[0]!.command, "echo C > /home/node/outside/y.txt");
    assert.match(failures[0]!.text, /Read-only file system/);
    assert.equal(acc.toolCalls.size, 2);
  });

  it("logs a compaction, and an event it does not know once per type", () => {
    const { logs } = run([
      header,
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_end", reason: "threshold", result: { tokensBefore: 150000, estimatedTokensAfter: 32000 }, aborted: false },
      { type: "something_new" },
      { type: "something_new" },
      "not json at all",
    ]);
    assert.ok(logs.some((l) => /Pi compacted this conversation \(threshold\): about 150,000 tokens before and 32,000 after/.test(l)));
    assert.equal(logs.filter((l) => l.includes('"something_new"')).length, 1);
  });
});
