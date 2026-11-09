import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * A link planted at a run's slot while a cycle runs is not followed by what the
 * run loop does in that slot around the cycle.
 *
 * The run loop proves the slot once per cycle, before the spawn, and the cycle
 * is exactly the stretch in which whatever can write `.uf-worktrees` — a chat
 * turn, a run with isolation off on the mount root — can put a link there.
 * Through one, the trailer stamp rewrote the branch of whichever checkout it
 * pointed at when that checkout had the run's branch name out, the sandbox
 * sweep unlinked from it, the mount points were made and re-owned in it, and
 * the handoff card described it. Every one of those is silent: the run ends as
 * it would have, and the damage is in a repository this app was never handed.
 *
 * `runTrailersCycle.test.ts`' harness, for its reasons: `config.ts` fixes
 * `DATA_DIR` at load and `spawn` is replaced for the life of the process.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-slot-link-after-cycle-")));
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
process.env.WORKSPACE_ROOT = path.join(tmp, "workspace");
delete process.env.WORKSPACE_ROOTS;
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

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

/** Run inside the next spawn, in its working directory, as the agent would. */
let during: ((cwd: string) => void) | null = null;

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => unknown;

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  if (command !== config.CLAUDE_BIN) return realSpawn(command, ...rest);
  const cwd = (rest[1] as { cwd: string }).cwd;
  during?.(cwd);
  during = null;

  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    pid: undefined as number | undefined,
    kill: () => true,
  });
  setImmediate(() => {
    stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-slot-link" })}\n`);
    stdout.write(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE", total_cost_usd: 0, session_id: "sess-slot-link" })}\n`,
    );
    stdout.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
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
  fs.mkdirSync(at, { recursive: true });
  sh(at, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(at, "seed.txt"), "seed\n");
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "seed");
  return at;
}

/**
 * An empty `0444` file at one of the names the sandbox sweep removes: the shape
 * `isAbandonedMountPoint` takes for the sandbox's own, so a sweep that follows
 * the link deletes it.
 */
function plantPlaceholder(dir: string): string {
  const file = path.join(dir, ".bashrc");
  fs.writeFileSync(file, "");
  fs.chmodSync(file, 0o444);
  return file;
}

/**
 * `slotLinkedOut` (`deleteBranch.test.ts`), planted from inside a cycle: the
 * slot replaced by a link to a checkout outside the mount of **another**
 * repository, with the run's own branch name out and a commit of its own on it.
 * That is the case the stamp's branch-name compare passes, and the far
 * repository's history is what is at stake.
 */
function linkSlotToAnotherCheckout(slot: string, far: string): string {
  const branch = sh(slot, "rev-parse", "--abbrev-ref", "HEAD");
  makeRepo(far);
  sh(far, "checkout", "-q", "-b", branch);
  fs.writeFileSync(path.join(far, "theirs.txt"), "not this app's\n");
  sh(far, "add", "-A");
  sh(far, "commit", "-q", "-m", "their own work");
  plantPlaceholder(far);
  fs.rmSync(slot, { recursive: true });
  fs.symlinkSync(far, slot);
  return sh(far, "rev-parse", branch);
}

/**
 * Every git child spawned while `body` ran in `link` or `target`, or handed
 * either by name, **at a moment `link` was a symbolic link** —
 * `deleteBranch.test.ts`' wrapper, for its reasons: at `spawn` because `git()`
 * spawns some calls in its cwd's realpath, so one made through the link can be
 * spawned in `target`. The moment matters here and not there: `link` is the
 * slot the run set up and worked in as a directory before its cycle planted
 * the link, and those calls are not through anything.
 */
async function gitSpawnedThrough(
  link: string,
  target: string,
  body: () => Promise<unknown>,
): Promise<string[]> {
  const real = { spawn: childProcess.spawn, spawnSync: childProcess.spawnSync } as Record<
    "spawn" | "spawnSync",
    (...args: unknown[]) => unknown
  >;
  const through: string[] = [];
  for (const name of ["spawn", "spawnSync"] as const) {
    childProcess[name] = (command: unknown, ...rest: unknown[]) => {
      const args = rest[0] as string[];
      const cwd = (rest[1] as { cwd?: string } | undefined)?.cwd ?? "";
      if (
        command === config.GIT_BIN &&
        fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
        (cwd === link ||
          cwd === target ||
          cwd.startsWith(`${target}${path.sep}`) ||
          args.includes(link) ||
          args.includes(target))
      ) {
        through.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
      }
      return real[name](command, ...rest);
    };
  }
  try {
    await body();
  } finally {
    Object.assign(childProcess, real);
  }
  return through;
}

function logLines(id: string): string[] {
  const rows = dbMod
    .db()
    .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log' ORDER BY id")
    .all(id) as Array<{ payload: string }>;
  return rows.map((row) => String((JSON.parse(row.payload) as { message?: unknown }).message));
}

function handoffCards(id: string): number {
  const row = dbMod
    .db()
    .prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ? AND kind = 'handoff'")
    .get(id) as { n: number };
  return row.n;
}

async function settled(id: string): Promise<NonNullable<ReturnType<typeof orchestrator.getRun>>> {
  for (let i = 0; i < 1_000; i++) {
    const row = orchestrator.getRun(id)!;
    if (row.status !== "queued" && row.status !== "running") return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} never left running`);
}

/**
 * Until the handoff has decided, one way or the other: it is not awaited by the
 * run loop, so the run reads settled before it has run.
 */
async function handoffDecided(id: string): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (handoffCards(id) > 0 || logLines(id).some((line) => line.startsWith("No handoff card"))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} never wrote a handoff card or said why not`);
}

describe("a link planted at a run's slot during its cycle", () => {
  it("is not followed by the trailer stamp, the sandbox sweep or the handoff", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "linked"));
    const far = path.join(tmp, "elsewhere");
    saveSettings({ maxConcurrentRuns: 4 });
    // Read as the link is planted, because the stamp runs before the run settles.
    let farTip = "";
    during = (cwd) => {
      fs.writeFileSync(path.join(cwd, "note.md"), "the run's work\n");
      sh(cwd, "add", "-A");
      sh(cwd, "commit", "-q", "-m", "write note.md");
      farTip = linkSlotToAnotherCheckout(cwd, far);
    };
    const id = orchestrator.createRun({
      folder: "linked",
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const slot = orchestrator.getRun(id)!.worktree_path!;
    assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);

    const through = await gitSpawnedThrough(slot, far, async () => {
      await settled(id);
      await handoffDecided(id);
    });
    const run = orchestrator.getRun(id)!;
    const branch = run.worktree_branch!;

    assert.equal(run.isolation, "worktree");
    assert.notEqual(farTip, "", "the cycle never planted the link");
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.deepEqual(
      through.filter((call) => call.includes(" update-ref ")),
      [],
      "the stamp moved a branch in the repository the link points at",
    );
    assert.equal(sh(far, "rev-parse", branch), farTip, "the far repository's branch moved");
    assert.doesNotMatch(sh(far, "log", "--format=%B", branch), /UF-Run/);
    assert.ok(fs.existsSync(path.join(far, ".bashrc")), "the sweep deleted a file through the link");
    assert.equal(handoffCards(id), 0, "a handoff card was written off the far checkout");
    assert.deepEqual(through, [], "git was run through the link after the cycle");

    const lines = logLines(id);
    for (const lead of [
      `Run trailers were not added to ${branch}: the checkout at ${slot} is no longer a directory`,
      `The files the sandbox left behind were not cleared: the checkout at ${slot}`,
      `No handoff card was written: the checkout at ${slot}`,
    ]) {
      assert.ok(
        lines.some((line) => line.startsWith(lead)),
        `no log line starting "${lead}" in:\n${lines.join("\n")}`,
      );
    }
    // The operator's own repository is untouched as well.
    assert.equal(sh(repo, "rev-list", "--count", "main"), "1");
  });
});

describe("a link at a run's slot when its cycle's sandbox is prepared", () => {
  it("gets no mount points made or re-owned through it, and no sweep after", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "prepared"));
    const slot = path.join(
      orchestrator.worktreeStore(repo)!,
      `${orchestrator.repoSlug(repo)}-1`,
    );
    sh(repo, "worktree", "add", "-q", "-b", "uf/prepared", slot);
    const far = path.join(tmp, "elsewhere-prepared");
    fs.mkdirSync(far);
    const placeholder = plantPlaceholder(far);
    fs.rmSync(slot, { recursive: true });
    fs.symlinkSync(far, slot);

    const id = "slot-link-prepared";
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations,
                           iterations, created_at)
         VALUES (?, ?, 'prepare', 'running', '{"maxIterations":1}', 1, 0, ?)`,
      )
      .run(id, repo, Date.now());

    const adapter = orchestrator.selectCycleAdapter(null);
    await orchestrator.runIteration(
      id,
      slot,
      [],
      adapter,
      config.spawnCommand(adapter.bin, []),
      false,
      60_000,
      () => {},
      true,
    );

    assert.equal(fs.existsSync(path.join(far, ".claude")), false, "a .claude/ was made through the link");
    assert.ok(fs.existsSync(placeholder), "the sweep deleted a file through the link");
    const lines = logLines(id);
    for (const lead of [
      `Sandbox mount points were not created in this cycle's checkout: the checkout at ${slot}`,
      `The files the sandbox left behind were not cleared: the checkout at ${slot}`,
    ]) {
      assert.ok(
        lines.some((line) => line.startsWith(lead)),
        `no log line starting "${lead}" in:\n${lines.join("\n")}`,
      );
    }
  });
});

/**
 * Runs `body` with `plant` called on the slot the next `worktree add` names, as
 * that checkout's last child — `worktree unlock` — exits: the end of
 * `addWorktree`, after git's own writes into the slot and before anything that
 * follows them. Keyed on the `worktree add` argv because that is what names the
 * slot. Not at that child's own spawn: a link planted then has git write the
 * checkout through it as well, and one planted before the `reset --hard` fails
 * the setup on main before anything is seeded, so neither isolates the seed's
 * own writes. Returns whether it planted.
 */
async function plantedAfterAdd(plant: (tree: string) => void, body: () => Promise<unknown>): Promise<boolean> {
  const real = childProcess.spawn as (...args: unknown[]) => unknown;
  let tree: string | null = null;
  let planted = false;
  childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
    const args = rest[0] as string[];
    const at = command === config.GIT_BIN ? args.indexOf("worktree") : -1;
    if (at >= 0 && args[at + 1] === "add" && tree === null) tree = args[args.length - 2];
    const child = real(command, ...rest) as EventEmitter;
    const added = tree;
    if (at >= 0 && args[at + 1] === "unlock" && added !== null && args.includes(added) && !planted) {
      planted = true;
      child.once("exit", () => plant(added));
    }
    return child;
  };
  try {
    await body();
  } finally {
    childProcess.spawn = real;
  }
  return planted;
}

describe("a checkout's seed files", () => {
  it("are not copied through a link planted at the slot while `worktree add` made it", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-race"));
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "ignore .env");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=operator\n");
    // Any directory root can write, outside every mount.
    const far = path.join(tmp, "elsewhere-seed-race");
    fs.mkdirSync(far);
    const moved = path.join(tmp, "moved-seed-race");

    let id = "";
    const plant = (slot: string) => {
      fs.renameSync(slot, moved);
      fs.symlinkSync(far, slot);
    };
    const planted = await plantedAfterAdd(plant, async () => {
      id = orchestrator.createRun({
        folder: "seed-race",
        mountId: null,
        prompt: "seed",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      await settled(id);
    });
    const run = orchestrator.getRun(id)!;

    assert.equal(run.isolation, "worktree");
    assert.ok(planted, "no `worktree unlock` of the slot was spawned to plant the link at");
    assert.ok(fs.existsSync(path.join(moved, "seed.txt")), "git's checkout is not where the link was planted from");
    assert.deepEqual(fs.readdirSync(far), [], "something was written into the link's target");
    assert.equal(run.status, "failed");
    assert.match(run.stop_reason ?? "", /^Refusing to seed the checkout at /);
    assert.ok((run.stop_reason ?? "").includes(run.worktree_path!), run.stop_reason ?? "");
  });

  it("are not copied through a link the checked-out branch tracks, at a directory or at the file", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-tracked"));
    const far = path.join(tmp, "elsewhere-seed-tracked");
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(repo, ".gitignore"), "config/.env\n");
    fs.symlinkSync(far, path.join(repo, "config"));
    // Dangling, which `existsSync` reads as nothing there.
    fs.symlinkSync(path.join(far, "leaf.env"), path.join(repo, ".env"));
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "config and .env are links");
    // The commit the run starts from tracks both as links, as an agent's commit
    // on a continued branch would; the operator's tree holds the directory and
    // the file their seed files are.
    fs.rmSync(path.join(repo, "config"));
    fs.mkdirSync(path.join(repo, "config"));
    fs.writeFileSync(path.join(repo, "config", ".env"), "SECRET=operator\n");
    fs.rmSync(path.join(repo, ".env"));
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=operator\n");
    saveSettings({ isolationCopyGlobsByRepo: { [repo]: [".env", "config/.env"] } });

    const id = orchestrator.createRun({
      folder: "seed-tracked",
      mountId: null,
      prompt: "seed",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    await settled(id);
    const run = orchestrator.getRun(id)!;
    const slot = run.worktree_path!;

    assert.equal(run.isolation, "worktree");
    assert.ok(fs.lstatSync(path.join(slot, "config")).isSymbolicLink(), "the branch's link was not checked out");
    assert.ok(fs.lstatSync(path.join(slot, ".env")).isSymbolicLink(), "the branch's link was not checked out");
    assert.deepEqual(fs.readdirSync(far), [], "a seed file was written through a tracked link");
    const lines = logLines(id);
    assert.ok(
      lines.some((line) =>
        line.startsWith("Not seeded, because a symbolic link stands at or above it in the checkout: .env, config/.env."),
      ),
      `no line naming the files the links kept out, in:\n${lines.join("\n")}`,
    );
  });

  it("are not copied from the repository a link at the root names once `worktree add` made the checkout", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-root"));
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "ignore .env");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=operator\n");
    // Another repository outside every mount, with an ignored file of its own.
    const clone = path.join(tmp, "elsewhere-seed-root");
    execFileSync("git", ["clone", "-q", repo, clone], { env: AGENT_ENV });
    fs.writeFileSync(path.join(clone, ".env"), "SECRET=someone else\n");
    const moved = path.join(tmp, "moved-seed-root");

    let id = "";
    const plant = () => {
      fs.renameSync(repo, moved);
      fs.symlinkSync(clone, repo);
    };
    const planted = await plantedAfterAdd(plant, async () => {
      id = orchestrator.createRun({
        folder: "seed-root",
        mountId: null,
        prompt: "seed",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      await settled(id);
    });
    const run = orchestrator.getRun(id)!;

    assert.equal(run.isolation, "worktree");
    assert.ok(planted, "no `worktree unlock` of the slot was spawned to plant the link at");
    assert.ok(fs.existsSync(path.join(run.worktree_path!, "seed.txt")), "the run's checkout was not made");
    assert.equal(
      fs.existsSync(path.join(run.worktree_path!, ".env")),
      false,
      "a seed file was copied from the repository the link names",
    );
    assert.equal(run.status, "failed");
    assert.equal(run.stop_reason, `Repository root changed underneath the run: ${repo}`);
  });
});
