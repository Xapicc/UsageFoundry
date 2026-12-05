import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

import { seedScene } from "./deliverSceneTemplate";

/**
 * A link planted at a run's slot between the run loop's containment check and
 * its spawn is followed by neither TokenEconomizer's seed nor the cycle.
 *
 * The check proves the slot once per cycle, and between it and the spawn the
 * loop awaits TokenEconomizer's catalog and then its seed, which waits its turn
 * on an install-wide queue before running `te` with the slot as its cwd.
 * Whatever can write `.uf-worktrees` — a chat turn, a run with isolation off on
 * the mount root — can put a link at the slot in that wait, and the agent was
 * then spawned with `acceptEdits` in the link's target.
 *
 * `slotLinkAfterCycle.test.ts`' harness, with two of `tokenEconomizer.ts`'
 * `globalThis` keys set before it loads: the plugin is not in the tree a test
 * runs from, so its probe is answered "there" and its catalog "refreshed", and
 * the seed queue is given a head this test releases — the hook the link is
 * planted from, which is the window itself rather than a stand-in for it.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-slot-link-before-spawn-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

let releaseQueue: () => void = () => {};
const queueHead = new Promise<void>((resolve) => {
  releaseQueue = resolve;
});
const teKeys = globalThis as unknown as {
  __ufTokenEconomizerProbeV1?: { at: number; ok: boolean };
  __ufTokenEconomizerCatalogV1?: { pending: Promise<void> | null };
  __ufTokenEconomizerSeedQueueV1?: { tail: Promise<unknown> };
};
// An answer taken "now" for good, since the probe reuses one for a minute.
teKeys.__ufTokenEconomizerProbeV1 = { at: Number.MAX_SAFE_INTEGER, ok: true };
teKeys.__ufTokenEconomizerCatalogV1 = { pending: Promise.resolve() };
teKeys.__ufTokenEconomizerSeedQueueV1 = { tail: queueHead };

const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to " +
    "run against the real database",
);

const orchestrator = require("./orchestrator") as typeof import("./orchestrator");
const dbMod = require("./db") as typeof import("./db");
const { saveSettings } = require("./settings") as typeof import("./settings");
const { TOKENECONOMIZER_HOME } = require("./tokenEconomizer") as typeof import("./tokenEconomizer");

/** The cwd of every agent and every `te` child spawned, in order. */
const spawned: Array<{ who: "claude" | "te"; cwd: string; args: string[] }> = [];

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;

/**
 * A child that prints `lines` and exits 0 on the next turn of the loop, after
 * running `beforeExit` if one is given: the moment a test can plant something
 * that the caller awaiting the child will find once it resumes.
 */
function fakeChild(lines: string[], beforeExit?: () => void): unknown {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    pid: undefined as number | undefined,
    kill: () => true,
  });
  setImmediate(() => {
    for (const line of lines) stdout.write(`${line}\n`);
    stdout.end();
    beforeExit?.();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
}

const NO_SUCH_STATE = path.join(TOKENECONOMIZER_HOME, "uf-test-no-such-state");

/** The state directory the stub `te status` names, and what runs as it exits. */
let teStatusState = NO_SUCH_STATE;
let onTeStatusExit: (() => void) | null = null;

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  const args = rest[0] as string[];
  const cwd = (rest[1] as { cwd: string }).cwd;
  if (command === config.CLAUDE_BIN) {
    spawned.push({ who: "claude", cwd, args });
    // What an agent under `acceptEdits` does first: write in its checkout.
    fs.writeFileSync(path.join(cwd, "note.md"), "the run's work\n");
    return fakeChild([
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-before-spawn" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "DONE",
        total_cost_usd: 0,
        session_id: "sess-before-spawn",
      }),
    ]);
  }
  if (typeof args?.[0] === "string" && args[0].endsWith("te_bootstrap.py")) {
    spawned.push({ who: "te", cwd, args });
    // `status --json` naming a state directory with no record in it, which the
    // seed reads as nothing to copy: the first `te` is what is at stake here.
    // A case that needs the seed to reach `apply` names another directory.
    return fakeChild(
      [JSON.stringify({ state: teStatusState, toolprune: {} })],
      args.includes("status") ? (onTeStatusExit ?? undefined) : undefined,
    );
  }
  return realSpawn(command, ...rest);
};

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const AGENT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "UsageFoundry Agent",
  GIT_AUTHOR_EMAIL: "agent@example.invalid",
  GIT_COMMITTER_NAME: "UsageFoundry Agent",
  GIT_COMMITTER_EMAIL: "agent@example.invalid",
};

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: AGENT_ENV }).trim();
}

function makeRepo(at: string): string {
  // Copied from one template built for this file rather than initialised for
  // every case: the seed commit is the same every time, and the init, add and
  // commit it stood for were most of the git children a scene spent.
  seedScene(tmp, sh, at, null, { "seed.txt": "seed\n" });
  return at;
}

/** Every path under `dir`, relative to it, so a write anywhere below shows. */
function tree(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

function logLines(id: string): string[] {
  const rows = dbMod
    .db()
    .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log' ORDER BY id")
    .all(id) as Array<{ payload: string }>;
  return rows.map((row) => String((JSON.parse(row.payload) as { message?: unknown }).message));
}

async function until(what: string, test: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
}

describe("a link planted at a run's slot while its TokenEconomizer seed waits its turn", () => {
  it("gets no `te` and no cycle spawned through it, and the cycle is refused uncharged", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seeded"));
    const far = path.join(tmp, "elsewhere");
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, "theirs.txt"), "not this app's\n");
    const farBefore = tree(far);
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: true, tokenEconomizerToolprune: "auto" });

    const id = orchestrator.createRun({
      folder: "seeded",
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const slot = orchestrator.getRun(id)!.worktree_path!;
    assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);

    // The seed has joined the queue behind the head this test holds: the run
    // has passed its containment check and is waiting its turn.
    const queue = teKeys.__ufTokenEconomizerSeedQueueV1!;
    await until("the run's seed joined the queue", () => queue.tail !== queueHead);
    assert.ok(fs.lstatSync(slot).isDirectory(), "the slot was not set up as a directory");
    fs.rmSync(slot, { recursive: true });
    fs.symlinkSync(far, slot);
    releaseQueue();

    await until("the run settled", () => {
      const status = orchestrator.getRun(id)!.status;
      return status !== "queued" && status !== "running";
    });
    const run = orchestrator.getRun(id)!;

    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.deepEqual(
      spawned.filter((child) => child.cwd === slot || child.cwd === far || child.args.includes(slot)),
      [],
      "a child was spawned through the link",
    );
    assert.deepEqual(tree(far), farBefore, "something was written in the link's target");

    assert.equal(run.status, "failed");
    const refusal = `Refusing to spawn this work cycle: the checkout at ${slot} is no longer a directory`;
    assert.ok(run.stop_reason?.startsWith(refusal), `stop reason: ${run.stop_reason}`);
    assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
    const lead = `TokenEconomizer's deny list was not copied into this checkout: the checkout at ${slot}`;
    const lines = logLines(id);
    assert.ok(
      lines.some((line) => line.startsWith(lead)),
      `no log line starting "${lead}" in:\n${lines.join("\n")}`,
    );
    // The operator's own repository is untouched as well.
    assert.equal(sh(repo, "rev-list", "--count", "main"), "1");
  });
});

describe("a Stop pressed while a run's TokenEconomizer seed waits its turn", () => {
  it("spawns no cycle, ends the run stopped, and charges it nothing", async () => {
    makeRepo(path.join(tmp, "workspace", "stopped-in-queue"));
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: true, tokenEconomizerToolprune: "auto" });
    let releaseHead: () => void = () => {};
    const head = new Promise<void>((resolve) => {
      releaseHead = resolve;
    });
    const queue = teKeys.__ufTokenEconomizerSeedQueueV1!;
    queue.tail = head;
    const agentsBefore = spawned.filter((child) => child.who === "claude").length;

    const id = orchestrator.createRun({
      folder: "stopped-in-queue",
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const slot = orchestrator.getRun(id)!.worktree_path!;

    // Past the loop's own pre-spawn stop check, and told the stop took.
    await until("the run's seed joined the queue", () => queue.tail !== head);
    assert.equal(orchestrator.stopRun(id), "cancelled");
    releaseHead();

    await until("the run settled", () => {
      const status = orchestrator.getRun(id)!.status;
      return status !== "queued" && status !== "running";
    });
    const run = orchestrator.getRun(id)!;

    assert.equal(
      spawned.filter((child) => child.who === "claude").length,
      agentsBefore,
      "a work cycle was spawned after the stop",
    );
    assert.equal(fs.existsSync(path.join(slot, "note.md")), false, "the cycle wrote in its checkout");
    assert.equal(run.status, "stopped");
    assert.equal(run.stop_reason, "Stopped by operator.");
    assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
  });
});

describe("a link planted at a run's folder or repository while TokenEconomizer's catalog refreshes", () => {
  /**
   * Holds the catalog refresh the run loop awaits, and says when the loop has
   * asked for it: `ensureTokenEconomizerCatalog` reads `pending` once and
   * awaits what it read, so the read is the run entering the wait.
   */
  function holdCatalog(): { entered: () => boolean; release: () => void; restore: () => void } {
    const catalog = teKeys.__ufTokenEconomizerCatalogV1!;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    Object.defineProperty(catalog, "pending", {
      configurable: true,
      enumerable: true,
      get: () => {
        entered = true;
        return held;
      },
      set: () => {},
    });
    return {
      entered: () => entered,
      release,
      restore: () => {
        Object.defineProperty(catalog, "pending", {
          configurable: true,
          enumerable: true,
          writable: true,
          value: Promise.resolve(),
        });
      },
    };
  }

  function elsewhere(name: string): { far: string; before: string[] } {
    const far = path.join(tmp, name);
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, "theirs.txt"), "not this app's\n");
    return { far, before: tree(far) };
  }

  async function settled(id: string): Promise<NonNullable<ReturnType<typeof orchestrator.getRun>>> {
    await until("the run settled", () => {
      const status = orchestrator.getRun(id)!.status;
      return status !== "queued" && status !== "running";
    });
    return orchestrator.getRun(id)!;
  }

  it("gets no cycle spawned in an isolation-off run's folder, and the cycle is refused uncharged", async () => {
    const folder = makeRepo(path.join(tmp, "workspace", "in-place"));
    const { far, before } = elsewhere("elsewhere-in-place");
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: true, tokenEconomizerToolprune: "auto" });
    const catalog = holdCatalog();
    try {
      const id = orchestrator.createRun({
        folder: "in-place",
        mountId: null,
        prompt: "write a note",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: false,
      }).id;
      assert.equal(orchestrator.getRun(id)!.worktree_path, null, "the run was given a slot");

      await until("the run awaits the catalog", catalog.entered);
      fs.rmSync(folder, { recursive: true });
      fs.symlinkSync(far, folder);
      catalog.release();
      const run = await settled(id);

      assert.ok(fs.lstatSync(folder).isSymbolicLink(), "the fixture's link is gone");
      assert.deepEqual(
        spawned.filter((child) => child.cwd === folder || child.cwd === far || child.args.includes(folder)),
        [],
        "a child was spawned through the link",
      );
      assert.deepEqual(tree(far), before, "something was written in the link's target");
      assert.equal(run.status, "failed");
      const refusal = `Refusing to spawn this work cycle: its working directory ${folder} changed underneath the run`;
      assert.ok(run.stop_reason?.startsWith(refusal), `stop reason: ${run.stop_reason}`);
      assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
    } finally {
      catalog.restore();
    }
  });

  it("gets no cycle spawned for an isolated run whose repository root became a link", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "relinked-repo"));
    const { far, before } = elsewhere("elsewhere-repo");
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: true, tokenEconomizerToolprune: "off" });
    const catalog = holdCatalog();
    try {
      const id = orchestrator.createRun({
        folder: "relinked-repo",
        mountId: null,
        prompt: "write a note",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      const agentsBefore = spawned.filter((child) => child.who === "claude").length;

      await until("the run awaits the catalog", catalog.entered);
      const slot = orchestrator.getRun(id)!.worktree_path!;
      fs.renameSync(repo, `${repo}.moved`);
      fs.symlinkSync(far, repo);
      catalog.release();
      const run = await settled(id);

      assert.equal(
        spawned.filter((child) => child.who === "claude").length,
        agentsBefore,
        "a work cycle was spawned with the link's target in its write set",
      );
      assert.equal(fs.existsSync(path.join(slot, "note.md")), false, "the cycle wrote in its checkout");
      assert.deepEqual(tree(far), before, "something was written in the link's target");
      assert.equal(run.status, "failed");
      const refusal = `Refusing to spawn this work cycle: its repository root ${repo} changed underneath the run`;
      assert.ok(run.stop_reason?.startsWith(refusal), `stop reason: ${run.stop_reason}`);
      assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
    } finally {
      catalog.restore();
    }
  });
});

describe("a link planted at a run's slot while TokenEconomizer's seed reads `te status`", () => {
  /**
   * The seed asks the slot a second time right before `te toolprune apply`,
   * which writes the slot's `.claude/settings.local.json`, and the first `te`
   * it awaits is the stretch in which a link can be planted between the two.
   * Reaching `apply` takes a record of applied tools under the image's fixed
   * state root, which a test cannot make there (and should not write into the
   * home of a real install), so the one read of that file is answered in-process
   * and every other read goes through.
   */
  const RECORD = path.join(TOKENECONOMIZER_HOME, "uf-test-seeded-state", "untool_applied.json");

  it("gets no `toolprune apply` spawned through it, and the seed says why", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-apply"));
    const far = path.join(tmp, "elsewhere-apply");
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, "theirs.txt"), "not this app's\n");
    const farBefore = tree(far);
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: true, tokenEconomizerToolprune: "auto" });

    const fsModule = require("node:fs") as Record<string, unknown>;
    const realReadFileSync = fsModule.readFileSync as (...args: unknown[]) => unknown;
    fsModule.readFileSync = (file: unknown, ...rest: unknown[]) =>
      file === RECORD
        ? JSON.stringify({ by_path: { [path.join(repo, ".claude", "settings.local.json")]: ["WebFetch"] }, kept: {} })
        : realReadFileSync(file, ...rest);
    teStatusState = path.dirname(RECORD);

    let slot = "";
    let spawnedBeforePlant = -1;
    onTeStatusExit = () => {
      onTeStatusExit = null;
      spawnedBeforePlant = spawned.length;
      fs.rmSync(slot, { recursive: true });
      fs.symlinkSync(far, slot);
    };
    try {
      const id = orchestrator.createRun({
        folder: "seed-apply",
        mountId: null,
        prompt: "write a note",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      slot = orchestrator.getRun(id)!.worktree_path!;
      assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);

      await until("the run settled", () => {
        const status = orchestrator.getRun(id)!.status;
        return status !== "queued" && status !== "running";
      });
      const run = orchestrator.getRun(id)!;

      assert.notEqual(spawnedBeforePlant, -1, "the link was never planted, so this proves nothing");
      assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
      assert.deepEqual(
        spawned
          .slice(spawnedBeforePlant)
          .filter((child) => child.cwd === slot || child.cwd === far || child.args.includes(slot)),
        [],
        "a child was spawned through the link",
      );
      assert.deepEqual(tree(far), farBefore, "something was written in the link's target");
      assert.equal(run.status, "failed");
      assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
      // Only the seed's second check can say this here: the first was passed
      // before `status` ran, and a record that was never read would end the
      // seed as "nothing" without a line.
      const lead = `TokenEconomizer's deny list was not copied into this checkout: the checkout at ${slot}`;
      const lines = logLines(id);
      assert.ok(
        lines.some((line) => line.startsWith(lead)),
        `no log line starting "${lead}" in:\n${lines.join("\n")}`,
      );
    } finally {
      fsModule.readFileSync = realReadFileSync;
      teStatusState = NO_SUCH_STATE;
      onTeStatusExit = null;
    }
  });
});

describe("a link planted at a run's slot while `addWorktree` makes its checkout", () => {
  /**
   * `ensureWorktree` proves the slot before `worktree add`, and `addWorktree`
   * then runs `reset --hard` in the new tree and `worktree unlock` naming it.
   * The link is planted from a wrapped `spawn` as the git before one of those
   * exits, to a copy of the slot taken then: its `.git` file names the same
   * registration, so git through the link works as it would in the slot, which
   * is what had the reset write there. Every git child spawned in or naming the
   * link or the copy afterwards is recorded, `spawnSync`'s too, because
   * `checkoutFailure` reads a slot that way.
   */
  interface Plant {
    link: string;
    target: string;
    aside: string;
  }

  function plantAt(link: string): { plant: Plant; before: string[] } {
    const plant = {
      link,
      target: path.join(tmp, `${path.basename(link)}-copy`),
      aside: path.join(tmp, `${path.basename(link)}-aside`),
    };
    fs.cpSync(link, plant.target, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(link, plant.aside);
    fs.symlinkSync(plant.target, link);
    return { plant, before: tree(plant.target) };
  }

  /**
   * Wraps `spawn` and `spawnSync` until `restore`, planting at the path
   * `plantFor` names for the first git child it names one for, as that child
   * exits: registered before `git()` attaches its own listener, so the link is
   * there by the time the call it belongs to returns.
   */
  function watchGit(plantFor: (args: string[], cwd: string) => string | null) {
    const harnessSpawn = childProcess.spawn as (...args: unknown[]) => EventEmitter;
    const realSpawnSync = childProcess.spawnSync as (...args: unknown[]) => unknown;
    const state: { planted: { plant: Plant; before: string[] } | null; through: string[] } = {
      planted: null,
      through: [],
    };
    const record = (command: unknown, rest: unknown[]) => {
      const args = (rest[0] ?? []) as string[];
      const cwd = String((rest[1] as { cwd?: string } | undefined)?.cwd ?? "");
      const planted = state.planted?.plant;
      if (command !== config.GIT_BIN || !planted) return { args, cwd };
      const reaches = [planted.link, planted.target].some(
        (p) => cwd === p || cwd.startsWith(`${p}${path.sep}`) || args.includes(p),
      );
      if (reaches) state.through.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
      return { args, cwd };
    };
    let armed = true;
    childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
      const { args, cwd } = record(command, rest);
      const child = harnessSpawn(command, ...rest);
      const at = armed && command === config.GIT_BIN ? plantFor(args, cwd) : null;
      if (at !== null) {
        armed = false;
        child.once("exit", () => {
          state.planted = plantAt(at);
        });
      }
      return child;
    };
    childProcess.spawnSync = (command: unknown, ...rest: unknown[]) => {
      record(command, rest);
      return realSpawnSync(command, ...rest);
    };
    return {
      state,
      restore: () => {
        childProcess.spawn = harnessSpawn;
        childProcess.spawnSync = realSpawnSync;
      },
    };
  }

  async function settled(id: string): Promise<NonNullable<ReturnType<typeof orchestrator.getRun>>> {
    await until("the run settled", () => {
      const status = orchestrator.getRun(id)!.status;
      return status !== "queued" && status !== "running";
    });
    return orchestrator.getRun(id)!;
  }

  /** `git worktree list --porcelain`'s stanza for `slot`, one line per field. */
  function registration(repo: string, slot: string): string[] {
    const stanza = sh(repo, "worktree", "list", "--porcelain")
      .split("\n\n")
      .find((block) => block.startsWith(`worktree ${slot}\n`));
    return stanza?.split("\n") ?? [];
  }

  function assertRefusedThrough(
    run: NonNullable<ReturnType<typeof orchestrator.getRun>>,
    watched: ReturnType<typeof watchGit>["state"],
    slot: string,
    branch: string,
  ): Plant {
    assert.ok(watched.planted, "the link was never planted, so the window was not exercised");
    const { plant, before } = watched.planted;
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.deepEqual(watched.through, [], "git ran through the link after it was planted");
    assert.ok(fs.existsSync(plant.target), "the checkout the link points at was removed");
    assert.ok(fs.existsSync(plant.aside), "the checkout moved aside was removed");
    assert.deepEqual(tree(plant.target), before, "something was written in the link's target");
    assert.equal(run.status, "failed");
    const refusal =
      `Refusing to finish the checkout at ${slot}: the checkout at ${slot} is no longer a directory in its ` +
      "checkout store";
    assert.ok(run.stop_reason?.startsWith(refusal), `stop reason: ${run.stop_reason}`);
    assert.ok(run.stop_reason?.includes('locked "initializing"'), `stop reason: ${run.stop_reason}`);
    assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
    // What the sentence says it left, and what `finishCutOffCheckout` reads.
    const registered = registration(run.repo_root!, slot);
    assert.ok(registered.includes(`branch refs/heads/${branch}`), registered.join("\n"));
    assert.ok(registered.includes("locked initializing"), registered.join("\n"));
    return plant;
  }

  for (const step of ["worktree add", "its checkout"] as const) {
    it(`runs no git through a link planted as ${step} exits, and leaves the checkout locked`, async () => {
      const folder = step === "worktree add" ? "add-link" : "reset-link";
      makeRepo(path.join(tmp, "workspace", folder));
      saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: false });
      const agentsBefore = spawned.filter((child) => child.who === "claude").length;
      let slot = "";
      const watch = watchGit((args, cwd) =>
        step === "worktree add"
          ? slot !== "" && args.includes("worktree") && args.includes("add") && args.includes(slot)
            ? slot
            : null
          : slot !== "" && cwd === slot && args.includes("reset") && args.includes("--hard")
            ? slot
            : null,
      );
      try {
        const id = orchestrator.createRun({
          folder,
          mountId: null,
          prompt: "write a note",
          budget: { maxIterations: 1 },
          origin: "form",
          isolate: true,
        }).id;
        slot = orchestrator.getRun(id)!.worktree_path!;
        assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);
        const run = await settled(id);

        const plant = assertRefusedThrough(run, watch.state, slot, run.worktree_branch!);
        if (step === "worktree add") {
          assert.deepEqual(fs.readdirSync(plant.target), [".git"], "files were checked out through the link");
        }
        assert.equal(
          spawned.filter((child) => child.who === "claude").length,
          agentsBefore,
          "a work cycle was spawned",
        );
      } finally {
        watch.restore();
      }
    });
  }

  /**
   * A fresh run whose `worktree add` was refused through a link planted as the
   * add exited: registered, locked "initializing", on the branch the add made,
   * with the link still at the slot and the checkout moved aside.
   */
  async function refusedMidAdd(folder: string): Promise<{ id: string; slot: string; plant: Plant }> {
    makeRepo(path.join(tmp, "workspace", folder));
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: false });
    let slot = "";
    const watch = watchGit((args) =>
      slot !== "" && args.includes("worktree") && args.includes("add") && args.includes(slot) ? slot : null,
    );
    try {
      const id = orchestrator.createRun({
        folder,
        mountId: null,
        prompt: "write a note",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      slot = orchestrator.getRun(id)!.worktree_path!;
      const run = await settled(id);
      const plant = assertRefusedThrough(run, watch.state, slot, run.worktree_branch!);
      return { id, slot, plant };
    } finally {
      watch.restore();
    }
  }

  /**
   * The checkout put back where the run recorded it, as the refusal asks:
   * what the next start hands to `finishCutOffCheckout` to finish.
   */
  async function refusedAndPutBack(folder: string): Promise<{ id: string; slot: string }> {
    const { id, slot, plant } = await refusedMidAdd(folder);
    fs.unlinkSync(slot);
    fs.renameSync(plant.aside, slot);
    fs.rmSync(plant.target, { recursive: true });
    return { id, slot };
  }

  /** The link taken away and nothing put back: git's record outlives the directory. */
  async function refusedAndGone(folder: string): Promise<{ id: string; slot: string; repo: string; branch: string }> {
    const { id, slot, plant } = await refusedMidAdd(folder);
    fs.unlinkSync(slot);
    fs.rmSync(plant.aside, { recursive: true });
    fs.rmSync(plant.target, { recursive: true });
    const run = orchestrator.getRun(id)!;
    return { id, slot, repo: run.repo_root!, branch: run.worktree_branch! };
  }

  for (const step of ["its rev-parse", "its reset"] as const) {
    it(`runs no git through a link planted as the next start's finish of the checkout reaches ${step}`, async () => {
      const { id, slot } = await refusedAndPutBack(step === "its rev-parse" ? "restart-rev-parse" : "restart-reset");
      const agentsBefore = spawned.filter((child) => child.who === "claude").length;
      // `ensureWorktree`'s `rev-parse --abbrev-ref HEAD` in the slot is what
      // decides the slot is on the run's branch and hands it on, so as that
      // exits is the last moment before `finishCutOffCheckout`'s reset; as the
      // reset exits is the one before its unlock.
      const watch = watchGit((args, cwd) =>
        cwd !== slot
          ? null
          : step === "its rev-parse"
            ? args.includes("rev-parse") && args.includes("--abbrev-ref")
              ? slot
              : null
            : args.includes("reset") && args.includes("--hard")
              ? slot
              : null,
      );
      try {
        const reopened = orchestrator.reopenRun(id, { maxIterations: 1 });
        assert.ok(reopened.ok, reopened.ok ? "" : reopened.reason);
        const run = await settled(id);

        const plant = assertRefusedThrough(run, watch.state, slot, run.worktree_branch!);
        if (step === "its rev-parse") {
          assert.deepEqual(fs.readdirSync(plant.target), [".git"], "files were checked out through the link");
        }
        assert.equal(
          spawned.filter((child) => child.who === "claude").length,
          agentsBefore,
          "a work cycle was spawned",
        );
      } finally {
        watch.restore();
      }
    });
  }

  it("starts a run again whose refused checkout's directory is gone, on the branch its add made", async () => {
    const { id, slot, repo, branch } = await refusedAndGone("restart-gone");
    // The refusal says what to do if the directory does not come back.
    const firstRefusal = orchestrator.getRun(id)!.stop_reason ?? "";
    assert.ok(firstRefusal.includes(`\`git worktree unlock ${slot}\``), firstRefusal);
    assert.ok(firstRefusal.includes(`\`git worktree prune\` in ${repo}`), firstRefusal);
    const base = orchestrator.getRun(id)!.worktree_base!;
    assert.equal(sh(repo, "rev-parse", `refs/heads/${branch}`), base, "the refused add should have made the branch");
    assert.ok(registration(repo, slot).includes("locked initializing"), "git's record should outlive the directory");
    const agentsBefore = spawned.filter((child) => child.who === "claude").length;

    // While git's lock stands, the start says how to clear it, and runs no
    // git in a directory that is not there.
    const first = orchestrator.reopenRun(id, { maxIterations: 1 });
    assert.ok(first.ok, first.ok ? "" : first.reason);
    const refused = await settled(id);
    assert.equal(refused.status, "failed");
    assert.ok(
      refused.stop_reason?.includes(`\`git worktree unlock ${slot}\``) &&
        refused.stop_reason.includes("`git worktree prune`"),
      `stop reason: ${refused.stop_reason}`,
    );
    assert.equal(spawned.filter((child) => child.who === "claude").length, agentsBefore, "a work cycle was spawned");

    // What that sentence names, by hand; then the start after it checks the
    // branch out again rather than failing to make it a second time.
    sh(repo, "worktree", "unlock", slot);
    sh(repo, "worktree", "prune");
    const second = orchestrator.reopenRun(id, { maxIterations: 1 });
    assert.ok(second.ok, second.ok ? "" : second.reason);
    const run = await settled(id);
    assert.equal(run.status, "completed", run.stop_reason ?? "");
    assert.equal(run.worktree_branch, branch);
    assert.equal(sh(slot, "rev-parse", "--abbrev-ref", "HEAD"), branch);
    assert.equal(fs.readFileSync(path.join(slot, "seed.txt"), "utf8"), "seed\n", "the checkout was not written");
    assert.equal(fs.readFileSync(path.join(slot, "note.md"), "utf8"), "the run's work\n");
    assert.equal(registration(repo, slot).some((line) => line.startsWith("locked")), false);
    const agents = spawned.filter((child) => child.who === "claude");
    assert.equal(agents.length, agentsBefore + 1);
    assert.equal(agents.at(-1)!.cwd, slot);
  });

  it("refuses a fresh start onto a branch that has gained a commit, naming `git branch -D`, and leaves it", async () => {
    const { id, slot, repo, branch } = await refusedAndGone("restart-gone-commit");
    sh(repo, "worktree", "unlock", slot);
    sh(repo, "worktree", "prune");
    const base = orchestrator.getRun(id)!.worktree_base!;
    const tip = sh(repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "not this run's");
    sh(repo, "update-ref", `refs/heads/${branch}`, tip);
    const agentsBefore = spawned.filter((child) => child.who === "claude").length;

    const reopened = orchestrator.reopenRun(id, { maxIterations: 1 });
    assert.ok(reopened.ok, reopened.ok ? "" : reopened.reason);
    const run = await settled(id);

    assert.equal(run.status, "failed");
    assert.ok(run.stop_reason?.includes(`\`git branch -D ${branch}\``), `stop reason: ${run.stop_reason}`);
    assert.ok(run.stop_reason?.includes("1 commit"), `stop reason: ${run.stop_reason}`);
    assert.equal(sh(repo, "rev-parse", `refs/heads/${branch}`), tip, "the branch was moved");
    assert.equal(fs.existsSync(slot), false, "a checkout was made on it");
    assert.deepEqual(registration(repo, slot), []);
    assert.equal(spawned.filter((child) => child.who === "claude").length, agentsBefore, "a work cycle was spawned");
  });

  it("runs no git through a link planted as a continuing run's worktree add exits", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "continue-link"));
    saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: false });
    const predecessor = orchestrator.createRun({
      folder: "continue-link",
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const done = await settled(predecessor);
    assert.equal(done.status, "completed", done.stop_reason ?? "");
    // Its checkout removed, so the continuation adds one on the branch rather
    // than taking this one over.
    sh(repo, "worktree", "remove", "--force", done.worktree_path!);

    let slot = "";
    const watch = watchGit((args) =>
      slot !== "" && args.includes("worktree") && args.includes("add") && args.includes(slot) ? slot : null,
    );
    try {
      const id = orchestrator.createRun({
        folder: "continue-link",
        mountId: null,
        prompt: "carry on",
        budget: { maxIterations: 1 },
        origin: "form",
        dependsOn: [{ runId: predecessor, edge: "on-success", continueBranch: true }],
      }).id;
      const created = orchestrator.getRun(id)!;
      slot = created.worktree_path!;
      assert.equal(created.continues_run, predecessor);
      assert.equal(created.worktree_branch, done.worktree_branch);
      const run = await settled(id);

      const plant = assertRefusedThrough(run, watch.state, slot, done.worktree_branch!);
      assert.deepEqual(fs.readdirSync(plant.target), [".git"], "files were checked out through the link");
    } finally {
      watch.restore();
    }
  });

  /**
   * A run that completed in its slot and left it clean for the next one, as
   * `allocateSlotPath` admits it: waited past its handoff, whose own `status`
   * in the slot would otherwise meet the planter, and with the stub agent's
   * note taken back out.
   */
  async function completedAndFreed(folder: string): Promise<NonNullable<ReturnType<typeof orchestrator.getRun>>> {
    const id = orchestrator.createRun({
      folder,
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const done = await settled(id);
    assert.equal(done.status, "completed", done.stop_reason ?? "");
    const handoff = dbMod.db().prepare("SELECT 1 FROM run_events WHERE run_id = ? AND kind = 'handoff'");
    await until(`run ${id}'s handoff`, () => handoff.get(id) !== undefined);
    fs.rmSync(path.join(done.worktree_path!, "note.md"));
    return done;
  }

  for (const kind of ["fresh", "continuing"] as const) {
    it(`runs no git through a link planted as a reused checkout's status exits, for a ${kind} run`, async () => {
      const folder = `reuse-${kind}-link`;
      const repo = makeRepo(path.join(tmp, "workspace", folder));
      saveSettings({ maxConcurrentRuns: 4, tokenEconomizer: false });
      const first = await completedAndFreed(folder);
      // A continuation inherits its predecessor's slot, so a fresh run is put
      // through it first: the slot is then on that run's branch, not the
      // chain's, which is what sends the continuation down the reuse arm.
      const before = kind === "fresh" ? first : await completedAndFreed(folder);
      assert.equal(before.worktree_path, first.worktree_path, "the second run should take the first one's slot");
      const agentsBefore = spawned.filter((child) => child.who === "claude").length;

      let slot = "";
      const watch = watchGit((args, cwd) =>
        slot !== "" && cwd === slot && args.includes("status") && args.includes("--porcelain") ? slot : null,
      );
      try {
        const id = orchestrator.createRun({
          folder,
          mountId: null,
          prompt: kind === "fresh" ? "write a note" : "carry on",
          budget: { maxIterations: 1 },
          origin: "form",
          isolate: true,
          ...(kind === "continuing"
            ? { dependsOn: [{ runId: first.id, edge: "on-success" as const, continueBranch: true }] }
            : {}),
        }).id;
        const created = orchestrator.getRun(id)!;
        slot = created.worktree_path!;
        assert.equal(slot, first.worktree_path, "the run should be admitted to the freed slot");
        const branch = created.worktree_branch!;
        assert.notEqual(branch, before.worktree_branch);
        const run = await settled(id);

        assert.ok(watch.state.planted, "the link was never planted, so the window was not exercised");
        const { plant, before: files } = watch.state.planted;
        assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
        assert.deepEqual(watch.state.through, [], "git ran through the link after it was planted");
        assert.deepEqual(tree(plant.target), files, "something was written in the link's target");
        assert.equal(run.status, "failed");
        const refusal =
          `Refusing to reuse the checkout at ${slot} for branch ${branch}: the checkout at ${slot} is no ` +
          "longer a directory in its checkout store";
        assert.ok(run.stop_reason?.startsWith(refusal), `stop reason: ${run.stop_reason}`);
        assert.equal(run.iterations, 0, "a cycle that was never spawned was charged");
        assert.equal(spawned.filter((child) => child.who === "claude").length, agentsBefore, "a work cycle was spawned");
        // The checkout the link names is still on the branch the slot was on.
        assert.equal(sh(plant.target, "rev-parse", "--abbrev-ref", "HEAD"), before.worktree_branch);
        assert.ok(registration(repo, slot).includes(`branch refs/heads/${before.worktree_branch}`));
        if (kind === "fresh") {
          assert.throws(() => sh(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`), "the branch was made");
        }
      } finally {
        watch.restore();
      }
    });
  }
});
